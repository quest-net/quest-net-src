// services/StateSync.ts

import { Campaign } from "../domains/Campaign/Campaign";
import { type Room, type ActionSend, ignoreGonePeer } from "../domains/Room/Room";
import { applyPatch } from "fast-json-patch";
import type { Operation } from "fast-json-patch";
import { sanitizeCampaignForPlayers } from "./StateSyncSanitize";
import type { CampaignMutationRecorder } from "./CampaignMutationRecorder";
import {
	compressStateUpdateForTransport,
	decompressStateUpdateIfNeeded,
} from "../utils/StateUpdateCompression";

export interface StateUpdate {
	type: "full" | "delta";
	timestamp: number;
	data?: Campaign; // For 'full' updates
	patches?: Operation[]; // For 'delta' updates
	version?: number; // Current version carried by full updates
	baseVersion?: number; // Version number for patch tracking
	// Per player (User.Id): the highest action-request seq the DM had handled
	// when it built this update. Lets a player drop optimistic moves the update
	// already includes and keep the ones it doesn't (see ActionService).
	acks?: Record<string, number>;
}

export type StateUpdateCallback = (
	campaign: Campaign,
	acks: Record<string, number> | undefined,
	isFull: boolean
) => void;

export class StateSync {
	private room: Room;
	private sendState!: ActionSend;
	private onUpdateCallback?: StateUpdateCallback;
	private actionExecute: (actionKey: string, params: any) => void;
	private sendQueue: Promise<void> = Promise.resolve();
	// Players unpack incoming updates one at a time, in arrival order (see receive).
	private receiveQueue: Promise<void> = Promise.resolve();
	// DM only: highest handled request seq per player, stamped on every update.
	private acks: Record<string, number> = {};

	// Operation-based deltas (DM only): the recorder buffers Valtio mutation ops
	// and translates them to JSON Patch at broadcast time, so we never diff two
	// full campaign clones. Undefined on players (who only receive).
	private recorder?: CampaignMutationRecorder;

	// State tracking. `hasBaseline` is true once players have received at least
	// one full state to apply deltas onto. `currentState` is the receiver-side
	// baseline (players only). Version counters gate delta ordering.
	private hasBaseline = false;
	private currentState: Campaign | null = null;
	private version = 0;

	constructor(
		room: Room,
		actionExecute: (actionKey: string, params: any) => void = () => { },
		recorder?: CampaignMutationRecorder
	) {
		this.room = room;
		this.actionExecute = actionExecute;
		this.recorder = recorder;
		this.setupChannel();
	}

	/**
	 * Sets up the Trystero channel for state updates.
	 * Note: Trystero allows up to 32 bytes for action names.
	 */
	private setupChannel() {
		const stateSync = this.room.makeAction<any>("stateSync");

		this.sendState = stateSync.send;

		// The DM is the authority and only ever SENDS state — it has no baseline
		// to patch and nothing upstream to trust. Receiving is also actively
		// harmful here: handleDeltaUpdate compares the incoming baseVersion
		// against the DM's own *send* counter (always ahead by one), and the
		// mismatch branch calls triggerFullSyncRequest() -> log:create -> the
		// DM's own executeDM -> another broadcast. One stray state message from
		// a duplicate or stale room turns into a self-sustaining delta storm
		// that hammers every player with full campaign updates. `recorder` is
		// constructed for the DM only (see the field docs above).
		if (this.recorder) return;

		// Listen for incoming state updates. We only need the data and the
		// transport metadata (compression flags) from the message context.
		stateSync.onMessage((data, { metadata }) => this.receive(data, metadata));
	}

	/**
	 * Queues an incoming update. Full updates are always gzip'd and small deltas
	 * aren't, so unpacking them in parallel let a delta overtake the full sent
	 * just before it -- the older full then overwrote the delta's change, and the
	 * versions happened to line up, so nothing noticed.
	 */
	private receive(data: unknown, metadata?: unknown): void {
		this.receiveQueue = this.receiveQueue.then(() =>
			this.handleIncomingStateTransport(data, metadata)
		);
	}

	/** DM: records that `playerId`'s request `seq` has been handled. */
	ackRequest(playerId: string, seq: number): void {
		if (seq > (this.acks[playerId] ?? 0)) this.acks[playerId] = seq;
	}

	private triggerFullSyncRequest(): void {
		this.actionExecute("log:create", {
			action: "/REQUEST_FULL_SYNC",
			category: "system",
			level: "verbose",
			visibility: ["dm"], // Ensure only the DM sees this command log
		});
	}

	/**
	 * Broadcasts the campaign state to all peers (DM only).
	 * @param force - If true, ensures a broadcast is sent even with no changes
	 *   (sends a full sync to reset an optimistic player).
	 */
	broadcast(campaign: Campaign, force = false): void {
		// Without a baseline the receiver has nothing to patch, so the first
		// broadcast is always a full send. Only full sends sanitize the whole
		// campaign; deltas are built from recorded ops, not a sanitized clone.
		// (Desync recovery is the version-mismatch -> /REQUEST_FULL_SYNC path.)
		if (!this.hasBaseline) {
			this.sendFull(sanitizeCampaignForPlayers(campaign));
		} else {
			this.broadcastDelta(campaign, force);
		}
	}

	/**
	 * Broadcasts a full state update. Sanitizes the campaign before sending.
	 * Called externally by ActionService (new peer joins, force syncs).
	 */
	broadcastFull(campaign: Campaign): void {
		this.sendFull(sanitizeCampaignForPlayers(campaign));
	}

	/** Sends a full snapshot only to the newly connected peer. */
	sendFullToPeer(campaign: Campaign, peerId: string): void {
		this.sendFull(sanitizeCampaignForPlayers(campaign), peerId);
	}

	/**
	 * Internal: queues a full-state send for an already-sanitized campaign.
	 * Keeps broadcast() and broadcastFull() from each sanitizing independently.
	 */
	private sendFull(sanitized: Campaign, targetPeerId?: string): void {
		const update: StateUpdate = {
			type: "full",
			timestamp: Date.now(),
			data: sanitized,
			version: targetPeerId ? this.version : 0,
			acks: { ...this.acks },
		};

		this.queueStateSend(update, targetPeerId);

		if (targetPeerId) {
			// The first peer establishes the shared baseline. Later targeted snapshots
			// join that baseline without resetting versions or pending mutations for
			// players who are already connected.
			if (!this.hasBaseline) {
				this.recorder?.discard();
				this.hasBaseline = true;
				this.version = 0;
			}
			return;
		}

		// The full snapshot carries every buffered mutation, so drop the recorder
		// buffer -- replaying those ops as a delta on top would double-apply.
		this.recorder?.discard();

		// Players now have a baseline to apply deltas onto. Reset the version.
		this.hasBaseline = true;
		this.version = 0;
	}

	/**
	 * Broadcasts a differential update built from recorded mutation ops. Only
	 * reached with a baseline already established (broadcast() gates on that).
	 */
	private broadcastDelta(campaign: Campaign, force = false): void {
		// `null` means the ops can't be expressed as a delta (campaign root
		// replaced wholesale, or no recorder on this instance) -- full-send.
		const patches = this.recorder?.flush(campaign) ?? null;
		if (patches === null) {
			this.sendFull(sanitizeCampaignForPlayers(campaign));
			return;
		}

		if (patches.length === 0) {
			if (force) {
				// Forced with no changes: full sync resets an optimistic player.
				this.sendFull(sanitizeCampaignForPlayers(campaign));
			}
			return;
		}

		const update: StateUpdate = {
			type: "delta",
			timestamp: Date.now(),
			patches,
			baseVersion: this.version,
			acks: { ...this.acks },
		};

		this.queueStateSend(update);
		this.version++;
	}

	private queueStateSend(update: StateUpdate, targetPeerId?: string): void {
		this.sendQueue = this.sendQueue
			.catch((error) => {
				console.error("[StateSync] State send queue error:", error);
			})
			.then(async () => {
				const transportUpdate = await compressStateUpdateForTransport(update);
				this.sendState(transportUpdate.data, {
					metadata: transportUpdate.metadata,
					...(targetPeerId ? { target: targetPeerId } : {}),
				}).catch(ignoreGonePeer);
			});
	}

	/**
	 * Registers a callback to be called when state updates are received
	 */
	onUpdate(callback: StateUpdateCallback): void {
		this.onUpdateCallback = callback;
	}

	/**
	 * Handles incoming state updates from DM
	 */
	private async handleIncomingStateTransport(
		data: unknown,
		metadata?: unknown
	): Promise<void> {
		try {
			const update = await decompressStateUpdateIfNeeded<StateUpdate>(
				data as StateUpdate | ArrayBuffer,
				metadata
			);
			this.handleIncomingState(update);
		} catch (error) {
			console.error("[StateSync] Error reading state update:", error);
			// On error, we'll wait for the next full state broadcast
		}
	}

	private handleIncomingState(update: StateUpdate): void {
		try {
			switch (update.type) {
				case "full":
					this.handleFullUpdate(update);
					break;

				case "delta":
					this.handleDeltaUpdate(update);
					break;

				default:
					console.warn("Unknown update type:", (update as any).type);
			}
		} catch (error) {
			console.error("[StateSync] Error applying update:", error);
			// On error, we'll wait for the next full state broadcast
		}
	}

	/**
	 * Handles full state updates
	 */
	private handleFullUpdate(update: StateUpdate): void {
		if (!update.data) {
			console.warn("[StateSync] Full update missing data");
			return;
		}

		this.currentState = update.data;
		this.version = update.version ?? 0;
		if (this.onUpdateCallback) {
			this.onUpdateCallback(update.data, update.acks, true);
		}
	}

	/**
	 * Handles differential updates
	 */
	private handleDeltaUpdate(update: StateUpdate): void {
		if (!update.patches || update.patches.length === 0) {
			console.warn("[StateSync] Delta update missing patches");
			return;
		}

		if (!this.currentState) {
			console.warn(
				"[StateSync] No current state to apply patches to, waiting for full state"
			);
			return;
		}

		if (update.baseVersion !== this.version) {
			console.warn(
				`[StateSync] Version mismatch. Expected ${this.version}, got ${update.baseVersion}.`
			);
			this.triggerFullSyncRequest();
			return;
		}

		// Apply patches to current state. mutateDocument=true lets fast-json-patch
		// mutate the private baseline in place (no internal deep clone): we own
		// `currentState` exclusively and applyPlayerStateUpdate structuredClones
		// the result before it reaches the proxy, so the baseline never aliases
		// the UI. Tradeoff: a mid-patch validation failure can leave the baseline
		// half-applied -- the version-mismatch -> full-sync path heals that.
		const result = applyPatch(this.currentState, update.patches, true, true);

		if (result.newDocument) {
			this.currentState = result.newDocument;
			this.version = (update.baseVersion ?? 0) + 1;

			if (this.onUpdateCallback) {
				this.onUpdateCallback(result.newDocument, update.acks, false);
			}
		} else {
			console.error("[StateSync] Failed to apply patches");
		}
	}
}
