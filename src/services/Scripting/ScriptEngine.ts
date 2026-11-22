/**
 * Script engine (v2 â€” action-driven ECA rules).
 *
 * Replaces the v1 QuickJS sandbox + snapshot-diffing dispatcher with a tiny,
 * self-contained reactor over LIVE objects:
 *
 *   ActionService runs a domain action â†’ calls ScriptEngine.onAction(...) â†’
 *   the engine finds every enabled script whose Trigger glob matches the action
 *   key, binds `this` / `game` / `event`, and runs each script body. A script
 *   changes the world by awaiting game.action(key, params), which runs the same
 *   handler and recurses the engine, so reactions cascade and the whole chain
 *   resolves inside the single triggering mutation (one broadcast).
 *
 * Authority: the engine is only ever invoked on the DM's authoritative path
 * (ActionService.executeDM), so scripts never run during a player's optimistic
 * pass. There is no sandbox: `this`, `game`, `event`, and everything reachable
 * from them are the real campaign objects, which is what makes reading any field
 * (including ones added to the model later) free, with zero engine changes.
 */
import type { Campaign } from "../../domains/Campaign/Campaign";
import type { Context } from "../../domains/Context/Context";
import type { Actor } from "../../domains/Actor/Actor";
import type { Script, ScriptParam, ScriptValue, ScriptVars } from "../../domains/Script/Script";
import {
	ACTION_REGISTRY,
	isScriptableAction,
	normalizeActionParams,
} from "../Actions/ActionRegistry";
import { CampaignUtils } from "../../domains/Campaign/CampaignUtils";
import { ActorUtils } from "../../domains/Actor/ActorUtils";
import { LogActions } from "../../domains/Log/LogActions";
import { globMatches } from "../../utils/resolveByNameOrId";
import { validateScriptSource } from "./scriptValidation";
import { SCRIPT_BUDGETS, SCRIPTING_DISABLED_SETTING } from "./scriptConstants";
import { makeGameApi } from "./api/gameApi";
import { wrapActor } from "./api/actorApi";
import type { ScriptApiContext } from "./api/apiContext";

type AsyncFunctionConstructor = new (
	...args: string[]
) => (...args: any[]) => Promise<unknown>;

const AsyncFunction = (async function () {}).constructor as AsyncFunctionConstructor;

// ---- Campaign reads ---------------------------------------------------------

/** Every active actor (characters + entities) â€” scripts and triggers see these. */
function isActorActive(campaign: Campaign, actor: Actor): boolean {
	return ActorUtils.getActiveActors(campaign).some((a) => a.Id === actor.Id);
}

function scriptsDisabled(context: Context): boolean {
	return context.AppSettings?.[SCRIPTING_DISABLED_SETTING] === "true";
}

// ---- `this` / vars / params facades -----------------------------------------

/** A live, lazily-created scratch object: writes land on owner.ScriptVars. */
function makeVarsProxy(owner: { ScriptVars?: ScriptVars }): ScriptVars {
	return new Proxy({} as ScriptVars, {
		get: (_t, k) => owner.ScriptVars?.[k as string],
		set: (_t, k, v) => {
			(owner.ScriptVars ??= {})[k as string] = v as ScriptValue;
			return true;
		},
		has: (_t, k) => !!owner.ScriptVars && (k as string) in owner.ScriptVars,
		deleteProperty: (_t, k) => {
			if (owner.ScriptVars) delete owner.ScriptVars[k as string];
			return true;
		},
		ownKeys: () => Reflect.ownKeys(owner.ScriptVars ?? {}),
		getOwnPropertyDescriptor: (_t, k) =>
			owner.ScriptVars && (k as string) in owner.ScriptVars
				? { enumerable: true, configurable: true, value: owner.ScriptVars[k as string] }
				: undefined,
	});
}

/** Resolve declared Parameters to their defaults: { Key: Default }. Read-only. */
function resolveParams(holder: { Parameters?: ScriptParam[] }): Record<string, ScriptValue> {
	const out: Record<string, ScriptValue> = {};
	for (const p of holder.Parameters ?? []) out[p.Key] = p.Default;
	return Object.freeze(out);
}

interface HostBinding {
	/** The object whose fields `this` reads (campaign, actor, or template). */
	raw: object;
	/** The bearer/holder actor, or undefined for campaign hosts. */
	actor?: Actor;
	/** Where declared Parameters live. */
	paramsHolder: { Parameters?: ScriptParam[] };
	/** Where `this.vars` reads/writes (actor, slot, or campaign). */
	varsOwner: { ScriptVars?: ScriptVars };
	/** Template hosts only: the params key naming a template of this host's kind. */
	templateKey?: "itemId" | "statusId" | "skillId";
}

type SlotCollection = "Statuses" | "Inventory" | "Equipment" | "Skills";

const SLOT_TEMPLATE_KEY: Record<SlotCollection, NonNullable<HostBinding["templateKey"]>> = {
	Statuses: "statusId",
	Inventory: "itemId",
	Equipment: "itemId",
	Skills: "skillId",
};

/** Ids an event names under `key` and its plural `${key}s` (e.g. statusId + statusIds). */
function namedIds(params: any, ...keys: string[]): string[] {
	const out: string[] = [];
	for (const k of keys) {
		const one = params?.[k];
		const many = params?.[`${k}s`];
		if (typeof one === "string") out.push(one);
		if (Array.isArray(many)) out.push(...many.filter((v) => typeof v === "string"));
	}
	return out;
}

const ACTOR_PARAM_KEYS = ["actorId", "entityId", "characterId"];

/**
 * Default "self" scope: an event that names actors must name the bearer, and on
 * a template host an event that names templates of its kind must name this one.
 * An event naming nothing (a round tick) reaches every bearer.
 */
function isInScope(binding: HostBinding, scope: Script["Scope"], params: any): boolean {
	if (scope === "any" || !binding.actor) return true;
	const actors = namedIds(params, ...ACTOR_PARAM_KEYS);
	if (actors.length && !actors.includes(binding.actor.Id)) return false;
	if (!binding.templateKey) return true;
	const templates = namedIds(params, binding.templateKey);
	return !templates.length || templates.includes((binding.raw as { Id: string }).Id);
}

/** The event's actor: the bearer when the event names it (so a multi-actor status:give binds each bearer), else the first named. */
function eventActorId(params: any, bearerId: string | undefined): string | undefined {
	const ids = namedIds(params, ...ACTOR_PARAM_KEYS);
	return bearerId && ids.includes(bearerId) ? bearerId : ids[0];
}

/**
 * Build the `this` a script runs with: a Proxy over the host's real object that
 * also exposes `vars` (mutable scratch), `params` (frozen config), and `actor`
 * (the bearer, wrapped as an ActorFacade so `this.actor.changeStat(...)` works).
 * All other reads pass through to the live object, so the model can grow without
 * touching this code. The actor facade is wrapped via the run's shared
 * `facadeCache`, so `this.actor === game.find(sameActor) === event.actor`.
 */
function makeThis(binding: HostBinding, api: ScriptApiContext): any {
	const params = resolveParams(binding.paramsHolder);
	const vars = makeVarsProxy(binding.varsOwner);
	const actor = binding.actor ? wrapActor(binding.actor, api) : undefined;
	return new Proxy(binding.raw, {
		get(target, key) {
			if (key === "vars") return vars;
			if (key === "params") return params;
			if (key === "actor") return actor;
			return Reflect.get(target, key);
		},
	});
}

// ---- `game` / `event` -------------------------------------------------------

function makeEvent(
	key: string,
	params: any,
	result: unknown,
	campaign: Campaign,
	api: ScriptApiContext,
	bearerId?: string
): any {
	const actor = wrapEventActor(params, campaign, api, bearerId);
	return Object.freeze({ key, params: params ?? {}, result, actor });
}

function wrapEventActor(
	params: any,
	campaign: Campaign,
	api: ScriptApiContext,
	bearerId: string | undefined
) {
	const actorId = eventActorId(params, bearerId);
	const raw = actorId
		? ActorUtils.getActiveActors(campaign).find((a) => a.Id === actorId)
		: undefined;
	return raw ? wrapActor(raw, api) : undefined;
}

/** Mutation flag a before-script flips by calling `event.cancel()`. */
interface BeforeControl {
	cancelled: boolean;
}

/**
 * The `event` a BEFORE-phase script runs with. Unlike the frozen reaction event,
 * `params` is a live mutable working copy the script may rewrite in place
 * (`event.params.amount *= 2`), and `event.cancel()` vetoes the action entirely.
 * `actor` is bound from the params at action-start; rewriting `params.actorId`
 * later does not rebind it.
 */
function makeBeforeEvent(
	key: string,
	params: any,
	campaign: Campaign,
	control: BeforeControl,
	api: ScriptApiContext,
	bearerId?: string
): any {
	const actor = wrapEventActor(params, campaign, api, bearerId);
	return {
		key,
		params,
		result: undefined,
		actor,
		cancel() {
			control.cancelled = true;
		},
	};
}

interface ScriptRunState {
	cascadeDepth: number;
	actionCount: number;
}

function createRunState(): ScriptRunState {
	return { cascadeDepth: 0, actionCount: 0 };
}

/**
 * Per-script action sink. Every `game.action`/`game.log` a single script body
 * starts is funneled through here. It does two jobs that together keep the
 * "await is optional but recommended" contract honest:
 *
 *  - SEQUENCING: actions are chained so they run in call order even when the
 *    author forgets to `await`. Without this, two un-awaited async actions race
 *    and can read-modify-write the same state out of order (lost updates).
 *  - DRAINING: every action promise is collected so `runOneScript` can await the
 *    whole batch before the mutation commits, and surface any failure the script
 *    did not await itself (instead of swallowing it). A failed action does not
 *    break the chain â€” later actions still run.
 *
 * The sink is created fresh per script body, so a nested cascade script gets its
 * own sink: it never chains onto (and so never deadlocks awaiting) the parent
 * action that is still running while the cascade executes.
 */
interface ScriptActionSink {
	run(start: () => Promise<void>): Promise<void>;
	/** Await every started action; throw the first rejection (or resolve clean). */
	drain(): Promise<void>;
}

function createActionSink(): ScriptActionSink {
	const all: Promise<void>[] = [];
	let tail: Promise<void> = Promise.resolve();
	return {
		run(start) {
			const promise = tail.then(start);
			tail = promise.catch(() => {});
			all.push(promise);
			return promise;
		},
		async drain() {
			const settled = await Promise.allSettled(all);
			const failed = settled.find((s) => s.status === "rejected");
			if (failed) throw (failed as PromiseRejectedResult).reason;
		},
	};
}

/**
 * Build the per-run ScriptApiContext the curated facade layer (`makeGameApi`,
 * `wrapActor`) closes over. `action` routes through the run's sink so an
 * un-awaited facade mutation is still sequenced and drained before commit; the
 * `facadeCache` is fresh per run, so wrapped-actor identities hold within the run
 * (`this.actor === game.find(...) === event.actor`) and never leak across runs.
 */
function makeApiContext(
	context: Context,
	state: ScriptRunState,
	sink: ScriptActionSink
): ScriptApiContext {
	return {
		action: (key, params) => sink.run(() => dispatch(key, params ?? {}, context, state)),
		campaign: () => CampaignUtils.getActiveCampaign(context),
		context,
		facadeCache: new WeakMap(),
	};
}

// ---- Cascade state ----------------------------------------------------------
/**
 * Hosts that matched the top-level action's trigger BEFORE it ran. ActionService
 * passes this snapshot back to onAction so a script on a thing the action then
 * removed (e.g. a status's onRemove cleanup) still has a host to bind.
 */
type ScriptActionSnapshot = ScriptMatch[];

/** The mutation channel exposed to scripts as game.action -- awaits + cascades. */
async function dispatch(
	key: string,
	params: any,
	context: Context,
	state: ScriptRunState
): Promise<void> {
	const action = ACTION_REGISTRY[key];
	if (!action || !isScriptableAction(key)) {
		throw new Error(`Action "${key}" is not allowed in scripts.`);
	}
	if (state.actionCount >= SCRIPT_BUDGETS.MAX_TOTAL_ACTIONS) {
		throw new Error(
			`Script action budget exceeded (${SCRIPT_BUDGETS.MAX_TOTAL_ACTIONS}); cascade halted.`
		);
	}
	state.actionCount++;
	// Capture hosts before the action so a removal still has a host to react with.
	const pre = collectMatches(CampaignUtils.getActiveCampaign(context), key);
	// Run the SAME handler the app uses against the live campaign. Normalize
	// params first so a script passing a slice of the live proxy can't alias it
	// into the store (same guarantee the app dispatch path gets).
	await action.handler(normalizeActionParams(params), context);
	// React to what this action just did (the cascade).
	await runReactions(key, params, undefined, context, pre, state);
}

// ---- Host enumeration -------------------------------------------------------

interface ScriptMatch extends HostBinding {
	script: Script;
	/**
	 * Stable LOGICAL identity of the host (not object identity). Used to dedupe
	 * pre- and post-action hosts: an action that rebuilds a slot object (e.g.
	 * combat:incrementRound remaps Statuses to decrement durations) keeps the same
	 * hostKey, so the script still runs exactly once. A truly removed host's
	 * hostKey is absent post-action, so its onRemove script runs once.
	 */
	hostKey: string;
}

/** Which dispatch phase a collection is gathering scripts for. */
type ScriptPhase = "before" | "after";

function pushMatches(
	out: ScriptMatch[],
	scripts: Script[] | undefined,
	key: string,
	binding: HostBinding,
	hostKey: string,
	phase: ScriptPhase
): void {
	if (!scripts) return;
	for (const script of scripts) {
		if (script.Enabled === false) continue;
		// Absent When === "after" (a reaction); keep the two phases strictly disjoint
		// so a "before" interceptor never also fires as an "after" reaction.
		if ((script.When ?? "after") !== phase) continue;
		if (!globMatches(script.Trigger, key)) continue;
		out.push({ ...binding, script, hostKey });
	}
}

function collectSlotMatches(
	out: ScriptMatch[],
	key: string,
	actor: Actor,
	collection: SlotCollection,
	slots: Array<{ Id: string; ScriptVars?: ScriptVars }> | undefined,
	templates: Array<{ Id: string; Scripts?: Script[]; Parameters?: ScriptParam[] }>,
	phase: ScriptPhase
): void {
	if (!slots) return;
	// Occurrence index per templateId, so two slots sharing a template get
	// distinct, stable host keys regardless of object identity.
	const occurrence = new Map<string, number>();
	for (const slot of slots) {
		const n = occurrence.get(slot.Id) ?? 0;
		occurrence.set(slot.Id, n + 1);
		const template = templates.find((t) => t.Id === slot.Id);
		if (!template?.Scripts?.length) continue;
		pushMatches(
			out,
			template.Scripts,
			key,
			{
				raw: template,
				actor,
				paramsHolder: template,
				varsOwner: slot,
				templateKey: SLOT_TEMPLATE_KEY[collection],
			},
			// InstanceId (3.3.0+) survives earlier copies being removed; the
			// occurrence index is the fallback for slots without one.
			`slot:${actor.Id}:${collection}:${slot.Id}:${
				(slot as { InstanceId?: string }).InstanceId ?? n
			}`,
			phase
		);
	}
}

/**
 * Every (script, host) whose Trigger matches `key` for the given phase, in
 * deterministic order. Defaults to the "after" phase (reactions), so the
 * pre-existing callers (beginAction / runReactions / dispatch) are unchanged.
 */
function collectMatches(
	campaign: Campaign,
	key: string,
	phase: ScriptPhase = "after"
): ScriptMatch[] {
	const out: ScriptMatch[] = [];
	// Campaign-level world rules.
	pushMatches(
		out,
		campaign.Scripts,
		key,
		{ raw: campaign, paramsHolder: campaign, varsOwner: campaign },
		"campaign",
		phase
	);
	// Actors and their template-backed slots.
	for (const actor of ActorUtils.getActiveActors(campaign)) {
		pushMatches(
			out,
			actor.Scripts,
			key,
			{ raw: actor, actor, paramsHolder: actor, varsOwner: actor },
			`actor:${actor.Id}`,
			phase
		);
		collectSlotMatches(out, key, actor, "Statuses", actor.Statuses, campaign.StatusTemplates, phase);
		collectSlotMatches(out, key, actor, "Inventory", actor.Inventory, campaign.ItemTemplates, phase);
		collectSlotMatches(out, key, actor, "Equipment", actor.Equipment, campaign.ItemTemplates, phase);
		collectSlotMatches(out, key, actor, "Skills", actor.Skills, campaign.SkillTemplates, phase);
	}
	return out;
}

// ---- Running ----------------------------------------------------------------

function logScriptError(context: Context, script: Script, err: unknown): void {
	const label = script.Name ? ` "${script.Name}"` : "";
	// Logged directly (NOT via game.action) so an error never cascades.
	try {
		LogActions.create(
			{
				action: `Script error${label} (trigger ${script.Trigger})`,
				details: String((err as any)?.message ?? err),
				category: "system",
				level: "important",
				visibility: ["dm"],
			},
			context
		);
	} catch {
		/* logging must never throw out of the engine */
	}
	console.error("[Scripting] script failed:", script.Name ?? script.Trigger, err);
}

/**
 * The data each script body's `event` is built from. For the after-phase that is
 * `{ key, params, result }`; for the before-phase `control` is present (the shared
 * veto flag) and `params` is the mutable working copy shared across before-scripts.
 * The event object itself is built per-script inside runOneScript so `event.actor`
 * is wrapped with that run's api (and thus equals `this.actor` / `game.find(...)`).
 */
interface ScriptEventInfo {
	key: string;
	params: any;
	result?: unknown;
	control?: BeforeControl;
}

async function runOneScript(
	match: ScriptMatch,
	eventInfo: ScriptEventInfo,
	context: Context,
	campaign: Campaign,
	state: ScriptRunState
): Promise<void> {
	const { script } = match;
	// A host removed by an earlier script in this same pass: skip it.
	if (match.actor && !isActorActive(campaign, match.actor)) return;
	if (!isInScope(match, script.Scope, eventInfo.params)) return;
	const validation = validateScriptSource(script.Code);
	if (!validation.ok) {
		logScriptError(context, script, validation.error);
		return;
	}
	const sink = createActionSink();
	const api = makeApiContext(context, state, sink);
	const game = makeGameApi(api);
	// Build the event with this run's api so event.actor is the SAME facade as
	// this.actor / game.find(...). For the before-phase the mutable params + veto
	// control are shared across scripts (carried in eventInfo); only the actor
	// wrapping is per-run.
	const bearerId = match.actor?.Id;
	const event = eventInfo.control
		? makeBeforeEvent(eventInfo.key, eventInfo.params, campaign, eventInfo.control, api, bearerId)
		: makeEvent(eventInfo.key, eventInfo.params, eventInfo.result, campaign, api, bearerId);
	try {
		const thisHost = makeThis(match, api);
		// eslint-disable-next-line no-new-func
		const fn = new AsyncFunction("game", "event", '"use strict";\n' + script.Code);
		await fn.call(thisHost, game, event);
		// Finish (and surface failures from) any actions the script started but
		// did not await, before this mutation commits/broadcasts.
		await sink.drain();
	} catch (err) {
		logScriptError(context, script, err);
	}
}

async function runReactions(
	key: string,
	params: any,
	result: unknown,
	context: Context,
	pre: ScriptMatch[],
	state: ScriptRunState
): Promise<void> {
	if (state.cascadeDepth >= SCRIPT_BUDGETS.MAX_CASCADE_DEPTH) {
		console.warn(
			`[Scripting] cascade depth cap (${SCRIPT_BUDGETS.MAX_CASCADE_DEPTH}) reached; not reacting to "${key}".`
		);
		return;
	}
	state.cascadeDepth++;
	try {
		const campaign = CampaignUtils.getActiveCampaign(context);
		// Current hosts run once each (keyed by logical identity, so a slot the
		// action rebuilt is NOT double-counted). Then add only pre-action hosts the
		// action genuinely removed, so onRemove cleanup still fires exactly once.
		const post = collectMatches(campaign, key);
		let matches = post;
		if (pre.length) {
			const postKeys = new Set(post.map((m) => m.hostKey));
			const removed = pre.filter((m) => !postKeys.has(m.hostKey));
			if (removed.length) matches = [...post, ...removed];
		}
		if (matches.length === 0) return;
		const eventInfo: ScriptEventInfo = { key, params, result };
		for (const match of matches) {
			await runOneScript(match, eventInfo, context, campaign, state);
		}
	} finally {
		state.cascadeDepth--;
	}
}

// ---- Test harness support ---------------------------------------------------

/** Identifies which host a test script runs as (`this`). */
export type ScriptHostSelection =
	| { kind: "campaign" }
	| { kind: "actor"; actorId: string }
	| {
			kind: "slot";
			actorId: string;
			collection: SlotCollection;
			index: number;
	  };

function templatesForCollection(
	campaign: Campaign,
	collection: SlotCollection
): Array<{ Id: string; Scripts?: Script[]; Parameters?: ScriptParam[] }> {
	if (collection === "Statuses") return campaign.StatusTemplates;
	if (collection === "Skills") return campaign.SkillTemplates;
	return campaign.ItemTemplates; // Inventory + Equipment
}

function bindingForSelection(
	campaign: Campaign,
	sel: ScriptHostSelection
): HostBinding | null {
	if (sel.kind === "campaign") {
		return { raw: campaign, paramsHolder: campaign, varsOwner: campaign };
	}
	const actor = ActorUtils.getActiveActors(campaign).find((a) => a.Id === sel.actorId);
	if (!actor) return null;
	if (sel.kind === "actor") {
		return { raw: actor, actor, paramsHolder: actor, varsOwner: actor };
	}
	const slots = (actor as any)[sel.collection] as
		| Array<{ Id: string; ScriptVars?: ScriptVars }>
		| undefined;
	const slot = slots?.[sel.index];
	if (!slot) return null;
	const template = templatesForCollection(campaign, sel.collection).find(
		(t) => t.Id === slot.Id
	);
	if (!template) return null;
	return {
		raw: template,
		actor,
		paramsHolder: template,
		varsOwner: slot,
		templateKey: SLOT_TEMPLATE_KEY[sel.collection],
	};
}

// ---- Public API -------------------------------------------------------------

export const ScriptEngine = {
	/**
	 * Called by ActionService BEFORE a domain action runs, to snapshot the hosts
	 * that match its trigger, so a script on something the action then removes
	 * (a status's onRemove cleanup) still has a host. Pass the returned snapshot
	 * to onAction after the domain action completes.
	 */
	beginAction(key: string, context: Context): ScriptActionSnapshot {
		return scriptsDisabled(context)
			? []
			: collectMatches(CampaignUtils.getActiveCampaign(context), key);
	},

	/**
	 * Called by ActionService BEFORE a domain action runs, on the DM's authoritative
	 * path. Runs every "before"-phase script reacting to `key` so each may rewrite the
	 * action's params (mutating `event.params`) or veto it (`event.cancel()`), then
	 * returns the resolved params and whether the action was cancelled.
	 *
	 * Returns the caller's params untouched when scripting is disabled or nothing
	 * matches (no clone on the hot path). When something matches, scripts operate on a
	 * deep-cloned working copy (via normalizeActionParams) so they can never alias the
	 * live store. Matching is snapshotted once at action-start; a before-script's own
	 * game.action() calls cascade with the normal (after-only) dispatch behavior and do
	 * not re-trigger this before-phase.
	 */
	async beforeAction(
		key: string,
		params: any,
		context: Context
	): Promise<{ cancelled: boolean; params: any }> {
		if (scriptsDisabled(context)) return { cancelled: false, params };
		const campaign = CampaignUtils.getActiveCampaign(context);
		const matches = collectMatches(campaign, key, "before");
		if (matches.length === 0) return { cancelled: false, params };
		const working = normalizeActionParams(params ?? {});
		const control: BeforeControl = { cancelled: false };
		const eventInfo: ScriptEventInfo = { key, params: working, control };
		const state = createRunState();
		for (const match of matches) {
			// Once a script vetoes, the action will not run â€” stop, so later
			// before-scripts don't mutate params that get discarded.
			if (control.cancelled) break;
			await runOneScript(match, eventInfo, context, campaign, state);
		}
		return { cancelled: control.cancelled, params: working };
	},

	/**
	 * Called by ActionService on the DM's authoritative path, after a domain action
	 * has mutated the campaign and before it is committed/broadcast. Runs every
	 * script reacting to `key` and the entire cascade it triggers, inside the
	 * current mutation. No-op when scripting is globally disabled.
	 */
	async onAction(
		key: string,
		params: any,
		result: unknown,
		context: Context,
		pre: ScriptActionSnapshot
	): Promise<void> {
		if (scriptsDisabled(context)) return;
		await runReactions(key, params, result, context, pre, createRunState());
	},

	/**
	 * Test-harness entry: run ONE pasted script as the chosen host against the
	 * campaign in `context` (the harness passes a throwaway context whose
	 * ActiveCampaign is a clone, so the live game is untouched). The script's
	 * game.action(...) calls still cascade through scripts saved on the clone.
	 *
	 * `phase` mirrors a script's `When`: "after" (default) runs with the frozen
	 * reaction event; "before" runs with the mutable interceptor event, so the code
	 * may rewrite `event.params` or call `event.cancel()`. For "before", the returned
	 * `cancelled`/`params` report the outcome (param edits don't show in a state diff).
	 * `scope` mirrors a script's `Scope`; an out-of-scope event returns `skipped`.
	 */
	async runForTest(opts: {
		context: Context;
		host: ScriptHostSelection;
		code: string;
		triggerKey: string;
		params?: any;
		phase?: "before" | "after";
		scope?: Script["Scope"];
	}): Promise<{
		ok: boolean;
		error?: string;
		cancelled?: boolean;
		params?: any;
		skipped?: boolean;
	}> {
		const { context, host, code, triggerKey, params, phase = "after", scope } = opts;
		const campaign = CampaignUtils.getActiveCampaign(context);
		const binding = bindingForSelection(campaign, host);
		if (!binding) return { ok: false, error: "Selected host not found in campaign." };
		const validation = validateScriptSource(code);
		if (!validation.ok) return { ok: false, error: validation.error };
		if (!isInScope(binding, scope, params)) return { ok: true, skipped: true };
		const state = createRunState();
		const sink = createActionSink();
		const api = makeApiContext(context, state, sink);
		const game = makeGameApi(api);
		const control: BeforeControl = { cancelled: false };
		const working = phase === "before" ? normalizeActionParams(params ?? {}) : params ?? {};
		const event =
			phase === "before"
				? makeBeforeEvent(triggerKey, working, campaign, control, api, binding.actor?.Id)
				: makeEvent(triggerKey, working, undefined, campaign, api, binding.actor?.Id);
		try {
			const thisHost = makeThis(binding, api);
			// eslint-disable-next-line no-new-func
			const fn = new AsyncFunction("game", "event", '"use strict";\n' + code);
			await fn.call(thisHost, game, event);
			// Finish (and surface failures from) any actions the script did not await.
			await sink.drain();
			return phase === "before"
				? { ok: true, cancelled: control.cancelled, params: working }
				: { ok: true };
		} catch (err) {
			return { ok: false, error: String((err as any)?.message ?? err) };
		}
	},
};
