// services/Actions/ActionService.ts

import { Context } from "../../domains/Context/Context";
import { canPerformAction, ACTION_REGISTRY, normalizeActionParams } from "./ActionRegistry";
import type { Campaign } from "../../domains/Campaign/Campaign";
import { CampaignUtils } from "../../domains/Campaign/CampaignUtils";
import { ActorUtils, getAllActors } from "../../domains/Actor/ActorUtils";
import { toPlain } from "../../utils/toPlain";
import { StateSync } from "../StateSync";
import { CampaignMutationRecorder } from "../CampaignMutationRecorder";
import { ImageService } from "../ImageService";
import { type Room, type ActionSend } from "../../domains/Room/Room";
import type { UserState } from "trystero";
import { bumpPresence, markCampaignUpdated, stateResyncStore } from "../../domains/Context/contextStore";
import { snapshot } from "valtio";
import { applyPatch, compare } from "fast-json-patch";
import { RoomService } from "../../domains/Room/RoomService";
import { LogUtils } from "../../domains/Log/LogUtils";
import { User } from "../../domains/User/User";
import type { Position } from "../../domains/Actor/Actor";
import { roundVoxelPosition } from "../../domains/VoxelTerrain/VoxelTerrainQueries";
import { CampaignLoadingService } from "../CampaignLoadingService";
import { TerrainStorageService } from "../TerrainStorageService";
import { TerrainTransferService } from "../TerrainTransferService";
import { ActorPoseService } from "../ActorPoseService";
import { ScriptEngine } from "../Scripting/ScriptEngine";

const PING_INTERVAL_MS = 3000;
// Only bounds the promise so it can't hang forever (room.ping() never settles
// on its own). A timeout means "no RTT sample", nothing more. Generous because
// ping shares one ordered data channel with bulk terrain/image transfers.
const PING_TIMEOUT_MS = 15000;
const PEER_RECONCILE_INTERVAL_MS = 2000;
const PENDING_WRITE_TTL_MS = 5000;

interface PendingActorWrite {
	seq: number;
	actorId: string;
	field: string;
	/** Plain and private to this map; cloned on every reapply. */
	value: unknown;
	sentAt: number;
}

export class ActionService {
	private context: Context;
	private room: Room;
	private stateSync: StateSync;
	// DM-only: records campaign mutation ops for operation-based deltas.
	private mutationRecorder?: CampaignMutationRecorder;
	public imageService: ImageService;
	public actorPoseService: ActorPoseService;
	public terrainTransferService: TerrainTransferService;

	private onFirstUpdateCallback?: () => void;

	// Trystero channel send functions. Target a specific peer via the
	// `{ target }` option; omit it to broadcast to every peer.
	private sendActionRequest!: ActionSend;
	// Every peer's User, synced by Trystero: signed per userId, delivered to
	// late joiners, cleared when a user leaves (see setupChannels).
	private userState!: UserState<User | null>;

	// Peer state is split into transport presence and app-level metadata.
	// `connectedPeerIds` mirrors Trystero's active peer map; each peer's User
	// (optional display metadata) comes from `getPeerUser`.
	public connectedPeerIds: Set<string> = new Set();
	public peerPings: Map<string, number> = new Map();
	private pingIntervals: Map<string, ReturnType<typeof setInterval>> = new Map();
	private peerReconcileInterval?: ReturnType<typeof setInterval>;
	private lastBroadcastUserJson = "";

	// Serializes campaign mutations so async action handlers cannot interleave
	// campaign writes while awaiting terrain/IDB work. Always resolved (never
	// rejects) so a failed action can't wedge the queue.
	private mutationChain: Promise<unknown> = Promise.resolve();
	// Player only: incoming DM states land one at a time, in order.
	private playerApplyChain: Promise<void> = Promise.resolve();
	// Player only: actor fields written optimistically (actor:move's Position,
	// actor:edit's updates) that no DM update has acknowledged yet, keyed
	// "actorId:field". A DM broadcast built before the DM handled the request
	// would otherwise put the old value back until the echo arrived -- the
	// "snap back, then forward" teleport for moves, and a typed field resetting
	// under the player's cursor for edits. Worse with more players in the room.
	private pendingWrites = new Map<string, PendingActorWrite>();
	// Request numbers; time-based so they keep rising across reconnects.
	private lastRequestSeq = 0;

	constructor(context: Context, room: Room) {
		this.context = context;
		this.room = room;
		// The DM authors deltas, so only the DM records mutation ops. `context` is
		// the live contextStore proxy, so the recorder sees every campaign write.
		this.mutationRecorder =
			context.User.Role === "dm"
				? new CampaignMutationRecorder(context)
				: undefined;
		this.stateSync = new StateSync(
			room,
			this.execute.bind(this),
			this.mutationRecorder
		);
		this.imageService = new ImageService(
			room,
			context.User.Role === "dm",
			() => this.getDmPeerId(),
			this.execute.bind(this)
		);
		this.actorPoseService = new ActorPoseService(context);
		this.terrainTransferService = new TerrainTransferService(
			room,
			context.User.Role === "dm",
			() => this.getDmPeerId(),
			() => this.context.ActiveCampaign
		);
		this.setupChannels();
		this.setupStateSync();
		this.setupPeerHandlers();
	}

	/**
	 * Registers a callback that will be executed only once,
	 * upon receiving the first state update.
	 */
	onFirstUpdate(callback: () => void) {
		this.onFirstUpdateCallback = callback;
	}

	/**
	 * Drops all local state for a peer that is no longer transport-active.
	 * Returns true when something was actually dropped, so a caller batching
	 * several removals can bump presence once. (Its User slot is cleared by
	 * Trystero when the user leaves.)
	 */
	private forgetPeer(peerId: string): boolean {
		const hadConnection = this.connectedPeerIds.delete(peerId);
		this.stopPinging(peerId);
		this.actorPoseService.clearForPeer(peerId);
		return hadConnection;
	}

	/** A connected peer's User, or undefined until its user state has synced. */
	getPeerUser(peerId: string): User | undefined {
		return this.userState.get(peerId) ?? undefined;
	}

	/**
	 * Publishes the local User if it has changed since the last publish. Safe
	 * to call from multiple components — only actual changes are sent.
	 */
	broadcastSelf(): void {
		const json = JSON.stringify(this.context.User);
		if (json === this.lastBroadcastUserJson) return;
		this.lastBroadcastUserJson = json;
		this.userState.set(JSON.parse(json)).catch((error) => {
			console.warn("[ActionService] Could not publish user:", error);
		});
	}

	/**
	 * Resolves the connected DM's peerId by scanning connected peers' Users.
	 * Players target on-demand image and terrain requests at the DM (the sole
	 * authority that serves them). Returns undefined until the DM's User has
	 * synced.
	 */
	getDmPeerId(): string | undefined {
		for (const peerId of Object.keys(this.room.getPeers())) {
			if (this.getPeerUser(peerId)?.Role === "dm") return peerId;
		}
		return undefined;
	}

	private setupChannels() {
		// Channel for action requests: Player → DM
		// Note: Trystero allows up to 32 bytes per action name.
		const actionReq = this.room.makeAction<any>("actionReq");
		this.sendActionRequest = actionReq.send;

		if (this.context.User.Role === "dm") {
			// DM listens for action requests from players
			actionReq.onMessage((data, { peerId }) =>
				this.handlePlayerRequest(data, peerId)
			);
		}

		// Each peer's User lives in a Trystero user-state slot: our own is
		// published here and on every change (broadcastSelf), Trystero hands
		// every slot to late joiners and clears a user's slot when they leave.
		this.userState = this.room.makeUserState("user") as unknown as UserState<User | null>;
		this.userState.onChange(() => {
			this.syncClaimedCharacters();
			// Presence-only re-render (transient, separate non-persisted store).
			bumpPresence();
		});
		this.broadcastSelf();
	}

	private setupStateSync() {
		if (this.context.User.Role === "player") {
			// Players listen for state updates and apply them to context.
			// State arrives sanitized by the DM, so campaign.Id has been
			// replaced with the public RoomCode — that's the key we use to
			// match against the player's CampaignInfo entries.
			// Chained: applying awaits terrain prep, which takes longer for some
			// updates than others, so parallel applies could land out of order.
			// ISOLATION: cloned now, not when its turn comes -- StateSync patches
			// `campaign` in place, so a later clone would pair newer state with
			// this update's acks. The clone also keeps UI optimistic writes out of
			// StateSync's baseline.
			this.stateSync.onUpdate((campaign, acks, isFull) => {
				const isolatedCampaign = structuredClone(campaign);
				this.playerApplyChain = this.playerApplyChain
					.then(() => this.applyPlayerStateUpdate(isolatedCampaign, acks, isFull))
					.catch((error) => {
						console.error("[ActionService] Error applying player state:", error);
					});
			});
		}
	}

	/** `isolatedCampaign` is a private plain clone (see setupStateSync). */
	private async applyPlayerStateUpdate(
		isolatedCampaign: Campaign,
		acks: Record<string, number> | undefined,
		isFull: boolean
	): Promise<void> {
		// Prepare the plain clone before it lands on the proxy so terrain
		// hydration doesn't pay the proxy-tracking cost.
		this.reapplyPendingWrites(isolatedCampaign, acks?.[this.context.User.Id] ?? 0);
		await TerrainStorageService.prepareCampaignAfterLoad(isolatedCampaign);
		const refreshedInfo =
			CampaignLoadingService.buildPlayerInfo(isolatedCampaign);

		// Land the new authoritative campaign on the proxy store. Same campaign:
		// write only what differs, so untouched subtrees keep their proxies and
		// snapshots (replacing the whole tree re-proxied every object, re-rendered
		// every reader and left a campaign's worth of garbage per update -- the
		// source of multi-hundred-ms GC pauses on players). The diff is against
		// the store's actual values, so optimistic edits are overwritten the same
		// way a wholesale replace would. `isolatedCampaign` is a private clone that
		// is dropped after this, so nothing in the store aliases StateSync's
		// baseline (which it patches in place, invisibly to Valtio).
		const current = this.context.ActiveCampaign;
		if (isFull) stateResyncStore.fullApplies++;
		if (current?.Id === isolatedCampaign.Id) {
			applyPatch(current, compare(current, isolatedCampaign), false, true);
		} else {
			this.context.ActiveCampaign = isolatedCampaign;
		}

		const idx = this.context.Campaigns.findIndex(
			(c) => c.Id === refreshedInfo.Id
		);
		if (idx !== -1) {
			this.context.Campaigns[idx] = refreshedInfo;
		} else {
			this.context.Campaigns.push(refreshedInfo);
		}

		// Live actor poses are deliberately NOT cleared here. Poses self-expire
		// (ACTOR_POSE_TIMEOUT_MS) and are pruned on peer loss; wiping them all on
		// every incoming broadcast made walking tokens lurch back toward their
		// last committed tile whenever ANY action landed.

		// Promote CampaignView to "ready" on the first state we receive.
		if (this.onFirstUpdateCallback) {
			this.onFirstUpdateCallback();
			this.onFirstUpdateCallback = undefined;
		}
	}

	private setupPeerHandlers() {
		this.room.onPeerJoin(({ peerId }) => {
			const didChangeConnection = this.addConnectedPeer(peerId);

			if (this.context.User.Role === "dm") {
				void this.sendFullToPeerAfterPendingMutations(peerId).catch((error) => {
					console.error("[ActionService] Error sending full state to peer:", error);
				});
			}

			if (didChangeConnection) {
				// Presence-only re-render (transient, separate non-persisted store).
				bumpPresence();
			}
		});

		this.room.onPeerLeave(({ peerId }) => {
			if (this.forgetPeer(peerId)) {
				// Presence-only re-render (transient, separate non-persisted store).
				bumpPresence();
			}
		});

		this.peerReconcileInterval = setInterval(
			() => this.reconcilePeerConnections(),
			PEER_RECONCILE_INTERVAL_MS
		);
		this.reconcilePeerConnections();
	}

	/**
	 * DM only. The DM is the one peer guaranteed to be connected to everyone, so
	 * it republishes the claimed set on its own User; CharacterSelect reads it
	 * off the DM peer to grey out taken characters.
	 */
	private syncClaimedCharacters(): void {
		if (this.context.User.Role !== "dm") return;
		const roomCode = this.context.ActiveCampaign?.RoomCode;
		if (!roomCode) return;

		// Includes the DM's own User, which never selects a character here.
		this.context.User.ClaimedCharacters = Object.values(this.userState.getAll())
			.map((user) => user?.SelectedCharacters?.[roomCode])
			.filter((characterId): characterId is string => !!characterId);
		// Deduped against the last broadcast, so an unchanged set costs nothing.
		this.broadcastSelf();
	}

	private addConnectedPeer(peerId: string): boolean {
		const wasConnected = this.connectedPeerIds.has(peerId);
		this.connectedPeerIds.add(peerId);

		if (!this.pingIntervals.has(peerId)) {
			this.startPinging(peerId);
		}

		return !wasConnected;
	}

	private reconcilePeerConnections() {
		const activePeerIds = new Set(Object.keys(this.room.getPeers()));
		let didChange = false;

		for (const peerId of activePeerIds) {
			didChange = this.addConnectedPeer(peerId) || didChange;
		}

		for (const peerId of Array.from(this.connectedPeerIds)) {
			if (!activePeerIds.has(peerId)) {
				didChange = this.forgetPeer(peerId) || didChange;
			}
		}

		if (didChange) {
			// Presence-only re-render (transient, separate non-persisted store).
			bumpPresence();
		}
	}

	/**
	 * Samples round-trip time for the presence UI. Purely informational — a
	 * missed pong does nothing. Peer liveness is Trystero's job (`onPeerLeave` /
	 * `getPeers()`); see DEVELOPMENT_NOTES for why ping-based eviction was
	 * removed.
	 */
	private startPinging(peerId: string) {
		this.stopPinging(peerId);
		let pinging = false;
		const tick = async () => {
			// Never stack pings: on a busy channel the previous may still be queued.
			if (pinging) return;
			pinging = true;
			try {
				const ms = await this.pingWithTimeout(peerId);
				this.peerPings.set(peerId, ms);
				bumpPresence();
			} catch {
				// No sample this tick; the UI keeps the last known value.
			} finally {
				pinging = false;
			}
		};
		tick();
		this.pingIntervals.set(peerId, setInterval(tick, PING_INTERVAL_MS));
	}

	private async pingWithTimeout(peerId: string): Promise<number> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<number>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("ping timeout")),
				PING_TIMEOUT_MS
			);
		});
		try {
			return await Promise.race([this.room.ping(peerId), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private stopPinging(peerId: string) {
		const interval = this.pingIntervals.get(peerId);
		if (interval) {
			clearInterval(interval);
			this.pingIntervals.delete(peerId);
		}
		this.peerPings.delete(peerId);
	}

	/**
	 * Main entry point for executing actions. Fire-and-forget; await
	 * `executeAndWait` when the caller needs the mutation to have landed.
	 */
	execute(actionKey: string, params: any): void {
		void this.executeAndWait(actionKey, params).catch((error) => {
			console.error(`[ActionService] Error executing ${actionKey}:`, error);
		});
	}

	async executeAndWait(actionKey: string, params: any): Promise<void> {
		// Permission check
		if (!canPerformAction(this.context.User, actionKey)) {
			console.warn(
				`User ${this.context.User.Id} cannot perform action: ${actionKey}`
			);
			return;
		}

		// Route based on role
		if (this.context.User.Role === "dm") {
			await this.executeDM(actionKey, params);
		} else {
			await this.executePlayer(actionKey, params);
		}
	}

	/**
	 * Runs a campaign action under the mutation queue, then publishes fresh
	 * references for memoized UI paths and packs inactive terrain payloads. This
	 * intentionally uses the real campaign object, not an Immer draft: several
	 * action handlers await terrain hydration / IndexedDB work, and drafts are
	 * revoked after finalization, making them unsafe to expose through context.
	 */
	private mutateCampaign(
		producer: () => Promise<void> | void
	): Promise<Campaign> {
		const run = this.mutationChain.then(() => this.runMutateCampaign(producer));
		this.mutationChain = run.then(
			() => undefined,
			() => undefined
		);
		return run;
	}

	private async runMutateCampaign(
		producer: () => Promise<void> | void
	): Promise<Campaign> {
		await producer();
		const campaign = CampaignUtils.getActiveCampaign(this.context);
		await TerrainStorageService.packInactiveTerrains(campaign);
		// Domain actions mutate the campaign in place (Valtio already tracks
		// that); this also covers the rare action that REPLACES ActiveCampaign
		// wholesale. Persistence is ContextProvider's subscription, not ours.
		this.context.ActiveCampaign = campaign;
		// Stamp this campaign's local last-updated time so cloud backup and the
		// campaign list reflect the edit, even when it writes no log entry.
		markCampaignUpdated(campaign.Id);
		return campaign;
	}

	private async sendFullToPeerAfterPendingMutations(peerId: string): Promise<void> {
		await this.mutationChain;
		const campaign = CampaignUtils.getActiveCampaign(this.context);
		const isSecret = this.context.SecretModes?.[campaign.Id];
		if (isSecret) return;
		// Pack inactive terrains on the live proxy first, then send a plain
		// snapshot so no proxy leaks into StateSync's diffing/transport.
		await TerrainStorageService.packInactiveTerrains(campaign);
		this.stateSync.sendFullToPeer(this.snapshotActiveCampaign(), peerId);
	}

	/**
	 * A plain, deeply-immutable copy of the active campaign for StateSync /
	 * network use. Snapshotting at this boundary guarantees no live Valtio proxy
	 * leaks into JSON-patch diffing, compression, or the wire.
	 */
	private snapshotActiveCampaign(): Campaign {
		const active = this.context.ActiveCampaign;
		if (!active) {
			throw new Error("[ActionService] No active campaign to broadcast");
		}
		return snapshot(active) as unknown as Campaign;
	}

	/**
	 * DM executes action directly and broadcasts result
	 */
	private async executeDM(actionKey: string, params: any): Promise<void> {
		const campaign = await this.mutateCampaign(async () => {
			// Before-phase: let "before" scripts rewrite params or veto the action. On
			// veto we skip the handler and reactions; the unchanged campaign is still
			// broadcast below, which reverts any player optimistic update.
			const before = await ScriptEngine.beforeAction(actionKey, params, this.context);
			if (before.cancelled) return;
			params = before.params;
			// Snapshot script hosts before the action (so onRemove cleanup still binds).
			const scriptSnapshot = ScriptEngine.beginAction(actionKey, this.context);
			await this.runDomainAction(actionKey, params);
			// Authoritative reactions: run scripts triggered by this action (and the
			// whole cascade) inside the same mutation, so it commits/broadcasts once.
			await ScriptEngine.onAction(
				actionKey,
				params,
				undefined,
				this.context,
				scriptSnapshot
			);
		});

		const isSecret = this.context.SecretModes?.[campaign.Id];
		if (!isSecret) {
			this.stateSync.broadcast(this.snapshotActiveCampaign());
		}

		this.actorPoseService.clearForAuthoritativeAction(actionKey, params);
	}

	/**
	 * Player sends action request to DM
	 */
	private async executePlayer(actionKey: string, params: any): Promise<void> {

		// Check for connection before allowing any action
		if (!RoomService.hasConnectedPeers(this.room)) {
			console.warn("[ActionService] No peers connected. Action blocked.");
			return;
		}

		// OPTIMISTIC UPDATE: Run locally first
		try {
			this.context.IsOptimistic = true;
			await this.mutateCampaign(async () => {
				await this.runDomainAction(actionKey, params);
			});
		} catch (error) {
			console.warn("[ActionService] Optimistic update failed (ignoring):", error);
			// Ignore error, let the server handle it
		} finally {
			this.context.IsOptimistic = false;
		}

		const seq = (this.lastRequestSeq = Math.max(this.lastRequestSeq + 1, Date.now()));
		if (actionKey === "actor:move") this.trackPendingMove(params, seq);
		if (actionKey === "actor:edit") this.trackPendingEdit(params, seq);

		// Send request to DM (fire and forget)
		this.sendActionRequest({
			actionKey,
			params,
			playerId: this.context.User.Id,
			seq,
		});
	}

	/**
	 * Remembers a move sent to the DM, normalized the way ActorUtils.moveActor
	 * applies it. Built from the params, not read back from the campaign: a DM
	 * update can replace the campaign while the local apply awaits storage.
	 */
	private trackPendingMove(
		params: { actorId?: unknown; position?: Position } | undefined,
		seq: number
	): void {
		const actorId = params?.actorId;
		const position = params?.position;
		if (typeof actorId !== "string" || !position) return;
		if (!ActorUtils.isValidPosition(position)) return;
		const gameState = this.context.ActiveCampaign?.GameState;
		const actor =
			gameState?.Characters.find((a) => a.Id === actorId) ??
			gameState?.Entities.find((a) => a.Id === actorId);
		if (!actor) return;
		this.trackPendingWrite(actorId, "Position", roundVoxelPosition({
			...position,
			terrainId: position.terrainId ?? actor.Position.terrainId,
		}), seq);
	}

	/** Remembers each field of an actor:edit sent to the DM (see pendingWrites). */
	private trackPendingEdit(
		params: { actorId?: unknown; updates?: Record<string, unknown> } | undefined,
		seq: number
	): void {
		const actorId = params?.actorId;
		if (typeof actorId !== "string" || !params?.updates) return;
		for (const [field, value] of Object.entries(params.updates)) {
			this.trackPendingWrite(actorId, field, value, seq);
		}
	}

	private trackPendingWrite(actorId: string, field: string, value: unknown, seq: number): void {
		this.pendingWrites.set(`${actorId}:${field}`, {
			seq,
			actorId,
			field,
			value: structuredClone(toPlain(value)),
			sentAt: Date.now(),
		});
	}

	/**
	 * Keeps still-unacknowledged actor writes on an incoming DM state. `acked` is
	 * the highest request of ours the DM had handled when it built that state;
	 * writes up to it are already in (or were rejected by) the state and are
	 * dropped. Only the field is restored, not the action's side effects (e.g. a
	 * move's log line): those arrive with the echo.
	 */
	private reapplyPendingWrites(campaign: Campaign, acked: number): void {
		const now = Date.now();
		for (const [key, write] of this.pendingWrites) {
			// The timeout only guards a request the DM never answered (e.g. lost
			// while reconnecting); normally the ack arrives within one round trip.
			if (write.seq <= acked || now - write.sentAt > PENDING_WRITE_TTL_MS) {
				this.pendingWrites.delete(key);
				continue;
			}
			const actor = getAllActors(campaign).find((a) => a.Id === write.actorId);
			// Cloned per state: the campaign lands on the Valtio store, which adopts
			// the objects it is given.
			if (!actor) continue;
			const fields = actor as unknown as Record<string, unknown>;
			// An edit to undefined clears the field, as editActor's JSON echo will.
			if (write.value === undefined) delete fields[write.field];
			else fields[write.field] = structuredClone(write.value);
		}
	}

	/**
	 * DM receives and processes player action requests
	 */
	private handlePlayerRequest(data: any, peerId?: string) {
		void this.handlePlayerRequestAsync(data, peerId);
	}

	private async handlePlayerRequestAsync(data: any, peerId?: string): Promise<void> {
		// Every exit marks the request handled, so the next broadcast tells the
		// player to stop re-applying its optimistic move (applied or refused).
		const ack = () => {
			if (typeof data?.playerId === "string" && typeof data?.seq === "number") {
				this.stateSync.ackRequest(data.playerId, data.seq);
			}
		};

		// While the DM is in secret mode, drop player requests on the floor.
		// Applying them would corrupt the prep state (e.g. a move request
		// scoped to the player's stale terrain). The full sync that fires when
		// secret mode is turned off reconciles the player's optimistic state.
		const activeCampaign = CampaignUtils.getActiveCampaign(this.context);
		if (this.context.SecretModes?.[activeCampaign.Id]) {
			ack();
			return;
		}

		const requestingUser = this.getRequestingPlayer(peerId, data?.playerId);
		if (!canPerformAction(requestingUser, data?.actionKey)) {
			console.warn(
				`Player ${requestingUser.Id} cannot perform action: ${data?.actionKey}`
			);
			ack();
			return;
		}

		// Authoritative ownership re-check. The DM already holds each player's
		// selected characters (user state, via requestingUser), so it validates the
		// request against its own records here rather than running the action under
		// the player's identity. The action itself then runs as the DM — we never
		// write the player's identity onto the reactive store (doing so across the
		// action's awaits would leak into the DM's UI and kick it out of
		// first-person / hijack its map selection).
		if (
			!ActorUtils.playerMayTarget(
				requestingUser,
				data?.actionKey,
				data?.params ?? {},
				this.context
			)
		) {
			console.warn(
				`Player ${requestingUser.Id} cannot target ${data?.params?.actorId} with ${data?.actionKey}`
			);
			ack();
			return;
		}

		try {
			await this.mutateCampaign(async () => {
				// Acked inside the mutation (not after it) so no broadcast can carry
				// this request's effects without its ack. Mutations are serialized.
				try {
					// Before-phase: "before" scripts may rewrite the request's params or
					// veto it. On veto we skip the handler/reactions; the broadcast below
					// still fires and resets the player's optimistic update.
					const before = await ScriptEngine.beforeAction(
						data.actionKey,
						data.params,
						this.context
					);
					if (before.cancelled) return;
					data.params = before.params;
					// Snapshot script hosts before the action (so onRemove cleanup still binds).
					const scriptSnapshot = ScriptEngine.beginAction(data.actionKey, this.context);
					await this.runDomainAction(data.actionKey, data.params);
					// Reactions run as the DM (authoritative), atomic with the request.
					await ScriptEngine.onAction(
						data.actionKey,
						data.params,
						undefined,
						this.context,
						scriptSnapshot
					);
				} finally {
					ack();
				}
			});
		} catch (error) {
			console.error("[ActionService] Error executing player request:", error);
			// We continue to broadcast below to force a reset if needed
		}

		// Broadcast updated campaign to all players. Snapshot the current proxy
		// state (post-attempt) — if the mutateCampaign above threw, this is the
		// pre-mutation state, which is exactly what resets the player's
		// optimistic update.
		const campaign = this.snapshotActiveCampaign();

		if (LogUtils.isCommand(data.params, "/REQUEST_FULL_SYNC")) {
			this.stateSync.broadcastFull(campaign);
		} else {
			// FORCE SYNC: Always broadcast, even if no changes (reverts optimistic state)
			this.stateSync.broadcast(campaign, true);
		}
		this.actorPoseService.clearForAuthoritativeAction(
			data?.actionKey,
			data?.params
		);
	}

	private getRequestingPlayer(peerId?: string, playerId?: string): User {
		// Trystero signs each user-state record with the writer's userId, so this
		// is the User that peer itself published, not one another peer forged.
		const peerUser = peerId ? this.getPeerUser(peerId) : undefined;
		return {
			Id: peerUser?.Id ?? playerId ?? "unknown-player",
			Name: peerUser?.Name ?? "Player",
			Role: "player",
			SelectedCharacters: peerUser?.SelectedCharacters ?? {},
		};
	}

	/**
	 * Executes a domain action by looking up its handler in the registry
	 */
	private async runDomainAction(actionKey: string, params: any): Promise<void> {
		const action = ACTION_REGISTRY[actionKey];

		if (!action) {
			console.warn(`[ActionService] No action found: ${actionKey}`);
			return;
		}

		try {
			// Hand the handler a fresh, mutable, plain copy of params so a frozen
			// snapshot slice (DM-local dispatch) can't leak into the store proxy.
			await action.handler(normalizeActionParams(params), this.context);
		} catch (error) {
			console.error(`[ActionService] Error executing ${actionKey}:`, error);
			throw error;
		}
	}

	/**
	 * Forces a full sync broadcast to all players (used when turning off secret mode)
	 */
	public forceSync(): void {
		void this.forceSyncAsync();
	}

	private async forceSyncAsync(): Promise<void> {
		if (this.context.User.Role === "dm") {
			// Empty producer: mutateCampaign still serializes against in-flight
			// actions and packs inactive terrains before we broadcast.
			await this.mutateCampaign(async () => {});
			this.stateSync.broadcastFull(this.snapshotActiveCampaign());
		}
	}

	cleanup(): void {
		if (this.peerReconcileInterval) {
			clearInterval(this.peerReconcileInterval);
			this.peerReconcileInterval = undefined;
		}
		this.mutationRecorder?.dispose();
		this.actorPoseService.cleanup();
		this.terrainTransferService.cleanup();
		this.pingIntervals.forEach(clearInterval);
		this.pingIntervals.clear();
		this.peerPings.clear();
		this.connectedPeerIds.clear();
		if (this.room) {
			RoomService.leave(this.room);
		}
	}

}
