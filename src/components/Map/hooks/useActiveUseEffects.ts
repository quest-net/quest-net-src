// useActiveUseEffects.ts
// Map hook that turns fresh item/skill use log entries (LogEntry.Use) into
// short-lived map effects, the way useActivePings does for pings. The log syncs
// to every peer, so every peer plays the effect with no extra channel.

import { useEffect, useMemo, useRef, useState } from "react";
import { CampaignUtils } from "../../../domains/Campaign/CampaignUtils";
import { useQuestContext } from "../../../domains/Context/ContextProvider";
import { LogUtils } from "../../../domains/Log/LogUtils";
import type { Position } from "../../../domains/Actor/Actor";
import { THREE_D_USE_FX } from "../threeDMapConstants";

export interface ActiveUseEffect {
	id: string;
	/** Local time this peer first saw the entry; the animation clock. */
	startedAt: number;
	/** Skills take the user's token colour; items stay neutral. */
	kind: "item" | "skill";
	sourceActorId?: string;
	targetActorId?: string;
	targetPosition?: Position;
	/** Only set when this user may see the entry (LogUtils.canUserSeeEntry). */
	total?: number;
}

const EXPIRATION_TICK_MS = 250;

export function useActiveUseEffects(): ActiveUseEffect[] {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const role = context.User.Role;
	const selectedCharacterId = context.User.SelectedCharacters?.[campaign.RoomCode];
	const [now, setNow] = useState(() => Date.now());
	// entry id -> local start time. Entries can arrive late or out of order, so
	// the animation runs on local time from first sight, not the DM's timestamp.
	const startedRef = useRef<Map<string, number>>(new Map());

	const effects = useMemo(() => {
		const out: ActiveUseEffect[] = [];
		const started = startedRef.current;
		const wallNow = Date.now();
		const logs = LogUtils.getChronologicalLog(campaign);

		for (let i = logs.length - 1; i >= 0; i--) {
			const entry = logs[i];
			if (wallNow - entry.Timestamp > THREE_D_USE_FX.FRESH_WINDOW_MS + THREE_D_USE_FX.DURATION_MS) break;
			if (!entry.Use) continue;

			let startedAt = started.get(entry.Id);
			if (startedAt === undefined) {
				if (wallNow - entry.Timestamp > THREE_D_USE_FX.FRESH_WINDOW_MS) continue;
				startedAt = wallNow;
				started.set(entry.Id, startedAt);
			}
			if (wallNow - startedAt > THREE_D_USE_FX.DURATION_MS) continue;

			const target = entry.TargetId === entry.ActorId ? undefined : entry.TargetId;
			out.push({
				id: entry.Id,
				startedAt,
				kind: entry.Use.kind,
				sourceActorId: entry.ActorId,
				targetActorId: target,
				targetPosition: target ? undefined : entry.Use.targetPosition,
				total: LogUtils.canUserSeeEntry(entry, role, selectedCharacterId)
					? entry.Use.total
					: undefined,
			});
		}

		// Forget ids that can no longer be fresh.
		if (started.size > 100) {
			for (const [id, t] of started) {
				if (wallNow - t > THREE_D_USE_FX.FRESH_WINDOW_MS + THREE_D_USE_FX.DURATION_MS) started.delete(id);
			}
		}
		return out;
		// `now` only re-runs the scan so finished effects drop out.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [campaign.Log, campaign.LogHead, role, selectedCharacterId, now]);

	const hasEffects = effects.length > 0;
	useEffect(() => {
		if (!hasEffects) return;
		const handle = window.setInterval(() => setNow(Date.now()), EXPIRATION_TICK_MS);
		return () => window.clearInterval(handle);
	}, [hasEffects]);

	return effects;
}
