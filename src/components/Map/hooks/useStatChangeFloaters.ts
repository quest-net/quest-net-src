// useStatChangeFloaters.ts
// Floating "-28 Health" numbers for actors whose stats change. No sync of its
// own: each peer diffs the actor stats it already holds against the values it
// saw last, so DM edits, scripts, rests and player actions all show alike.
// Visibility is the layer's job: it only draws over tokens that are rendered.

import { useEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";
import type { Actor } from "../../../domains/Actor/Actor";
import { CampaignUtils } from "../../../domains/Campaign/CampaignUtils";
import { useQuestContext } from "../../../domains/Context/ContextProvider";
import { stateResyncStore } from "../../../domains/Context/contextStore";
import { THREE_D_STAT_FLOATER } from "../threeDMapConstants";

export interface StatFloater {
	key: string;
	actorId: string;
	statId: string;
	label: string;
	delta: number;
	/** performance.now() of the latest change merged into this floater. */
	startedAt: number;
}

type StatValues = Map<string, Map<string, number>>;

function readStats(actors: readonly Actor[]): StatValues {
	const out: StatValues = new Map();
	for (const actor of actors) {
		const stats = new Map<string, number>();
		for (const stat of actor.Stats ?? []) {
			if (typeof stat.Current === "number") stats.set(stat.Id, stat.Current);
		}
		out.set(actor.Id, stats);
	}
	return out;
}

let nextKey = 0;

export function useStatChangeFloaters(): StatFloater[] {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const { fullApplies } = useSnapshot(stateResyncStore);
	const { Characters, Entities } = campaign.GameState;
	const statDefinitions = campaign.Settings.StatDefinitions;
	const [floaters, setFloaters] = useState<StatFloater[]>([]);
	const seenRef = useRef<{
		campaignId: string;
		fullApplies: number;
		stats: StatValues;
	} | null>(null);

	useEffect(() => {
		const stats = readStats([...Characters, ...Entities]);
		const previous = seenRef.current;
		seenRef.current = { campaignId: campaign.Id, fullApplies, stats };
		// First sight, a campaign switch or a full-state resync only sets the baseline.
		if (
			!previous ||
			previous.campaignId !== campaign.Id ||
			previous.fullApplies !== fullApplies
		) {
			return;
		}

		const changes: Array<{ actorId: string; statId: string; delta: number }> = [];
		for (const [actorId, actorStats] of stats) {
			// An actor not seen last time is (re)spawning, not changing.
			const before = previous.stats.get(actorId);
			if (!before) continue;
			for (const [statId, value] of actorStats) {
				const old = before.get(statId);
				if (old !== undefined && old !== value) {
					changes.push({ actorId, statId, delta: value - old });
				}
			}
		}
		if (changes.length === 0) return;

		const now = performance.now();
		setFloaters((current) => {
			const next = current.filter(
				(f) => now - f.startedAt < THREE_D_STAT_FLOATER.DURATION_MS
			);
			for (const change of changes) {
				// A stat that changes again mid-float adds into the same number.
				const index = next.findIndex(
					(f) => f.actorId === change.actorId && f.statId === change.statId
				);
				if (index >= 0) {
					const delta = next[index].delta + change.delta;
					if (delta === 0) next.splice(index, 1);
					else next[index] = { ...next[index], delta, startedAt: now };
					continue;
				}
				next.push({
					key: `stat-floater-${nextKey++}`,
					...change,
					label:
						statDefinitions.find((s) => s.Id === change.statId)?.Name ?? "",
					startedAt: now,
				});
			}
			return next;
		});
		// statDefinitions is read for labels only; a rename shouldn't re-diff.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [Characters, Entities, campaign.Id, fullApplies]);

	// Drop expired floaters so the list (and its DOM) empties between changes.
	useEffect(() => {
		if (floaters.length === 0) return;
		const oldest = Math.min(...floaters.map((f) => f.startedAt));
		const handle = window.setTimeout(() => {
			const now = performance.now();
			setFloaters((current) =>
				current.filter((f) => now - f.startedAt < THREE_D_STAT_FLOATER.DURATION_MS)
			);
		}, Math.max(0, oldest + THREE_D_STAT_FLOATER.DURATION_MS - performance.now()));
		return () => window.clearTimeout(handle);
	}, [floaters]);

	return floaters;
}
