import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { ThreeDSceneResources } from "../Actors3D/actorTokenTypes";
import type { StatFloater } from "../hooks/useStatChangeFloaters";
import { THREE_D_STAT_FLOATER as FLOATER } from "../threeDMapConstants";
import { rollNumbersByActor } from "../UseFx3D/ThreeDUseFxLayer";

interface ThreeDStatFloaterLayerProps {
	resources: ThreeDSceneResources;
	floaters: StatFloater[];
}

function formatDelta(delta: number): string {
	const value = Number(Math.abs(delta).toFixed(2));
	return `${delta > 0 ? "+" : "−"}${value}`;
}

/**
 * DOM labels projected over the rendered token each frame (like the movement
 * cost label), so they stay crisp and follow tweens and live poses. Tokens the
 * viewer can't see aren't rendered, so their floaters never show.
 */
export function ThreeDStatFloaterLayer({ resources, floaters }: ThreeDStatFloaterLayerProps) {
	const elements = useRef(new Map<string, HTMLDivElement>());
	const floatersRef = useRef(floaters);
	floatersRef.current = floaters;

	useEffect(() => {
		const box = new THREE.Box3();
		const anchor = new THREE.Vector3();
		const rollTop = new THREE.Vector3();
		// Px each floater is lifted to clear a roll number on the same token. Only
		// ever grows, so the floater doesn't drop back when the roll fades out.
		const lifts = new Map<string, number>();
		const tick = (now: number) => {
			const rowsByActor = new Map<string, number>();
			const { clientWidth, clientHeight } = resources.domElement;
			// Newest first: it sits just above the token, older ones stack above it.
			for (let i = floatersRef.current.length - 1; i >= 0; i--) {
				const floater = floatersRef.current[i];
				const element = elements.current.get(floater.key);
				if (!element) continue;
				const row = rowsByActor.get(floater.actorId) ?? 0;
				rowsByActor.set(floater.actorId, row + 1);

				const progress = (now - floater.startedAt) / FLOATER.DURATION_MS;
				const pick = resources.actorPickTargets.find(
					(target) => target.userData.actorId === floater.actorId
				);
				if (!pick || progress >= 1) {
					element.hidden = true;
					lifts.delete(floater.key);
					continue;
				}
				box.setFromObject(pick);
				box.getCenter(anchor);
				anchor.y = box.max.y;
				anchor.project(resources.camera);
				if (Math.abs(anchor.x) > 1 || Math.abs(anchor.y) > 1 || Math.abs(anchor.z) > 1) {
					element.hidden = true;
					continue;
				}

				const t = Math.max(0, progress);
				const rise = FLOATER.RISE_PX * (1 - (1 - t) * (1 - t));
				const x = (anchor.x + 1) * clientWidth / 2;
				const tokenTop = (1 - anchor.y) * clientHeight / 2;
				// A roll number over this token (UseFx3D): stack above it, not on it.
				let lift = lifts.get(floater.key) ?? 0;
				const roll = rollNumbersByActor.get(floater.actorId);
				if (roll) {
					rollTop.copy(roll.position);
					rollTop.y += roll.scale.y / 2;
					rollTop.project(resources.camera);
					lift = Math.max(lift, tokenTop - (1 - rollTop.y) * clientHeight / 2);
					lifts.set(floater.key, lift);
				}
				const y = tokenTop - lift -
					FLOATER.BASE_GAP_PX - row * FLOATER.LINE_HEIGHT_PX - rise;
				element.hidden = false;
				element.style.opacity = String(
					t < FLOATER.FADE_HOLD_PROGRESS
						? 1
						: 1 - (t - FLOATER.FADE_HOLD_PROGRESS) / (1 - FLOATER.FADE_HOLD_PROGRESS)
				);
				element.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
			}
		};
		resources.animationCallbacks.add(tick);
		return () => {
			resources.animationCallbacks.delete(tick);
		};
	}, [resources]);

	return (
		<>
			{floaters.map((floater) => (
				<div
					key={floater.key}
					ref={(element) => {
						if (element) elements.current.set(floater.key, element);
						else elements.current.delete(floater.key);
					}}
					hidden
					data-stat-floater={floater.actorId}
					className="pointer-events-none absolute left-0 top-0 z-20 whitespace-nowrap text-sm font-bold leading-4 text-white tabular-nums"
					style={{ textShadow: FLOATER.TEXT_SHADOW }}
				>
					<span style={{ color: floater.delta > 0 ? FLOATER.GAIN_COLOR : FLOATER.LOSS_COLOR }}>
						{formatDelta(floater.delta)}
					</span>{" "}
					{floater.label}
				</div>
			))}
		</>
	);
}
