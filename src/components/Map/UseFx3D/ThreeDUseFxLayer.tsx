// Map effect for an item/skill use: a ring at the user in its token colour, a
// faint dotted arc with a travelling dot to the target (actor or tile), a brief
// flash and pale ring at the target, and the roll total rising and fading.
// Driven by useActiveUseEffects (the use's log entry); purely visual, nothing synced.
import { useEffect, useMemo } from "react";
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { Character } from "../../../domains/Character/Character";
import type { Entity } from "../../../domains/Entity/Entity";
import type { Position } from "../../../domains/Actor/Actor";
import type { VoxelTerrain } from "../../../domains/VoxelTerrain/VoxelTerrain";
import type { ActiveUseEffect } from "../hooks/useActiveUseEffects";
import type { ThreeDSceneResources } from "../Actors3D/actorTokenTypes";
import { getActorGroundPosition } from "../Actors3D/actorTokenPlacement";
import { disposeObject3D } from "../mapSceneUtils";
import { THREE_D_USE_FX as FX } from "../threeDMapConstants";

interface ThreeDUseFxLayerProps {
	resources: ThreeDSceneResources;
	terrain: VoxelTerrain;
	/** Actors this user may see on this terrain; an end not in here is skipped. */
	characters: Character[];
	entities: Entity[];
	effects: ActiveUseEffect[];
}

interface UseFxVisual {
	startedAt: number;
	/** Delay before the target-side parts start (0 for a self use). */
	impactAt: number;
	sourceRing?: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
	arc?: Line2;
	dot?: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
	curve?: THREE.QuadraticBezierCurve3;
	flash?: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
	targetRing?: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
	number?: THREE.Sprite;
	numberBaseY: number;
	/** The actor whose token the roll floats over (none for a tile target). */
	numberActorId?: string;
	group: THREE.Group;
}

function actorColor(actor: Character | Entity): THREE.Color {
	try {
		return new THREE.Color(actor.Color);
	} catch {
		return new THREE.Color(0xffffff);
	}
}

function groundOf(position: Position, terrain: VoxelTerrain): THREE.Vector3 {
	const p = getActorGroundPosition({ position }, terrain);
	p.y += FX.TILE_Y_OFFSET;
	return p;
}

function basicMaterial(color: THREE.Color, opacity: number): THREE.MeshBasicMaterial {
	return new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity,
		depthWrite: false,
		side: THREE.DoubleSide,
	});
}

function createRing(color: THREE.Color, opacity: number, at: THREE.Vector3) {
	const geometry = new THREE.RingGeometry(1 - FX.RING_WIDTH / FX.RING_END_RADIUS, 1, 40);
	geometry.rotateX(-Math.PI / 2);
	const ring = new THREE.Mesh(geometry, basicMaterial(color, opacity));
	ring.position.copy(at);
	ring.renderOrder = FX.RENDER_ORDER;
	return ring;
}

/** "d20 glyph + total", white bold with a dark outline. */
function createNumberSprite(total: number): THREE.Sprite {
	const h = FX.NUMBER_TEXTURE_HEIGHT;
	const text = String(total);
	const canvas = document.createElement("canvas");
	const measure = canvas.getContext("2d")!;
	measure.font = FX.NUMBER_FONT;
	const glyph = h * 0.62;
	const pad = FX.NUMBER_LINE_WIDTH;
	canvas.width = Math.ceil(pad + glyph + h * 0.12 + measure.measureText(text).width + pad);
	canvas.height = h;
	const ctx = canvas.getContext("2d")!;
	ctx.lineJoin = "round";
	ctx.strokeStyle = FX.NUMBER_STROKE;
	ctx.fillStyle = FX.NUMBER_FILL;

	// d20: hexagon outline with the inner triangle.
	const cx = pad + glyph / 2;
	const cy = h / 2;
	const r = glyph / 2;
	const hex = new Path2D();
	for (let i = 0; i < 6; i++) {
		const a = Math.PI / 2 + (i * Math.PI) / 3;
		const x = cx + r * Math.cos(a);
		const y = cy - r * Math.sin(a);
		if (i === 0) hex.moveTo(x, y);
		else hex.lineTo(x, y);
	}
	hex.closePath();
	const tri = new Path2D();
	tri.moveTo(cx, cy - r * 0.5);
	tri.lineTo(cx + r * 0.62, cy + r * 0.45);
	tri.lineTo(cx - r * 0.62, cy + r * 0.45);
	tri.closePath();
	for (const [width, style] of [
		[FX.NUMBER_LINE_WIDTH, FX.NUMBER_STROKE],
		[4, FX.NUMBER_FILL],
	] as const) {
		ctx.lineWidth = width;
		ctx.strokeStyle = style;
		ctx.stroke(hex);
		ctx.stroke(tri);
	}

	ctx.font = FX.NUMBER_FONT;
	ctx.textAlign = "left";
	ctx.textBaseline = "middle";
	ctx.lineWidth = FX.NUMBER_LINE_WIDTH;
	ctx.strokeStyle = FX.NUMBER_STROKE;
	const tx = pad + glyph + h * 0.12;
	ctx.strokeText(text, tx, cy + 3);
	ctx.fillText(text, tx, cy + 3);

	const texture = new THREE.CanvasTexture(canvas);
	texture.colorSpace = THREE.SRGBColorSpace;
	texture.userData.total = total;
	const sprite = new THREE.Sprite(
		new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false })
	);
	sprite.scale.set((FX.NUMBER_WORLD_HEIGHT * canvas.width) / h, FX.NUMBER_WORLD_HEIGHT, 1);
	sprite.renderOrder = FX.RENDER_ORDER + 2;
	return sprite;
}

function createUseFxVisual(
	effect: ActiveUseEffect,
	terrain: VoxelTerrain,
	actorsById: Map<string, Character | Entity>
): UseFxVisual | null {
	const source = effect.sourceActorId ? actorsById.get(effect.sourceActorId) : undefined;
	const targetActor = effect.targetActorId ? actorsById.get(effect.targetActorId) : undefined;
	const tile =
		effect.targetPosition?.terrainId === terrain.Id ? effect.targetPosition : undefined;
	const hasTarget = !!effect.targetActorId || !!effect.targetPosition;
	// An end we can't show (hidden, out of sight, other terrain) is skipped.
	const targetPos = targetActor
		? groundOf(targetActor.Position, terrain)
		: tile
			? groundOf(tile, terrain)
			: undefined;
	const sourcePos = source ? groundOf(source.Position, terrain) : undefined;
	if (!sourcePos && !targetPos) return null;

	const color =
		effect.kind === "skill" && source ? actorColor(source) : new THREE.Color(FX.ITEM_COLOR);
	const group = new THREE.Group();
	const visual: UseFxVisual = {
		startedAt: effect.startedAt,
		impactAt: hasTarget ? FX.TRAVEL_MS : 0,
		numberBaseY: 0,
		group,
	};

	if (sourcePos) {
		visual.sourceRing = createRing(color, FX.RING_OPACITY, sourcePos);
		group.add(visual.sourceRing);
	}

	if (sourcePos && targetPos) {
		const start = sourcePos.clone().setY(sourcePos.y + FX.ARC_START_Y);
		const end = targetPos.clone().setY(targetPos.y + FX.ARC_END_Y);
		const apex = start.clone().lerp(end, 0.5);
		apex.y = Math.max(start.y, end.y) + FX.ARC_APEX_BASE + start.distanceTo(end) * FX.ARC_APEX_PER_TILE;
		const curve = new THREE.QuadraticBezierCurve3(start, apex, end);
		// Line2 (like the movement route) so the arc has a real pixel width;
		// a plain THREE.Line is always 1px and vanished into the terrain.
		const geometry = new LineGeometry();
		geometry.setPositions(curve.getPoints(FX.ARC_SEGMENTS).flatMap((p) => p.toArray()));
		const arc = new Line2(
			geometry,
			new LineMaterial({
				color,
				linewidth: FX.ARC_WIDTH_PX,
				transparent: true,
				opacity: FX.ARC_OPACITY,
				dashed: true,
				dashSize: FX.ARC_DASH_SIZE,
				gapSize: FX.ARC_GAP_SIZE,
				depthWrite: false,
			})
		);
		arc.computeLineDistances();
		arc.renderOrder = FX.RENDER_ORDER;
		const dot = new THREE.Mesh(new THREE.SphereGeometry(FX.DOT_RADIUS, 12, 8), basicMaterial(color, 1));
		dot.renderOrder = FX.RENDER_ORDER + 1;
		visual.arc = arc;
		visual.dot = dot;
		visual.curve = curve;
		group.add(arc, dot);
	}

	if (targetPos) {
		const flashGeometry = new THREE.CircleGeometry(FX.FLASH_RADIUS, 32);
		flashGeometry.rotateX(-Math.PI / 2);
		const flashMaterial = basicMaterial(color.clone().lerp(new THREE.Color(0xffffff), 0.5), 0);
		flashMaterial.blending = THREE.AdditiveBlending;
		const flash = new THREE.Mesh(flashGeometry, flashMaterial);
		flash.position.copy(targetPos);
		flash.renderOrder = FX.RENDER_ORDER;
		visual.flash = flash;
		visual.targetRing = createRing(
			color.clone().lerp(new THREE.Color(0xffffff), FX.TARGET_RING_PALE),
			0,
			targetPos
		);
		group.add(flash, visual.targetRing);
	}

	// The roll goes above the target, or above the user on a self use.
	const numberAt = hasTarget ? targetPos : sourcePos;
	if (effect.total !== undefined && numberAt) {
		visual.number = createNumberSprite(effect.total);
		// A tile has no token standing on it, so the number sits lower.
		visual.numberBaseY = numberAt.y + (targetActor || !hasTarget ? FX.NUMBER_BASE_Y : FX.NUMBER_BASE_Y * 0.5);
		visual.number.position.set(numberAt.x, visual.numberBaseY, numberAt.z);
		visual.number.visible = false;
		visual.numberActorId = targetActor?.Id ?? (hasTarget ? undefined : source?.Id);
		group.add(visual.number);
	}
	return visual;
}

function setRing(ring: UseFxVisual["sourceRing"], t: number, maxOpacity: number): void {
	if (!ring) return;
	const p = THREE.MathUtils.clamp(t / FX.RING_MS, 0, 1);
	ring.visible = t >= 0 && p < 1;
	const ease = 1 - (1 - p) * (1 - p);
	ring.scale.setScalar(THREE.MathUtils.lerp(FX.RING_START_RADIUS, FX.RING_END_RADIUS, ease));
	ring.material.opacity = maxOpacity * (1 - p);
}

function tickVisual(v: UseFxVisual, now: number): void {
	const t = now - v.startedAt;
	setRing(v.sourceRing, t, FX.RING_OPACITY);

	if (v.arc && v.dot && v.curve) {
		const p = THREE.MathUtils.clamp(t / FX.ARC_MS, 0, 1);
		v.arc.visible = p < 1;
		v.arc.material.opacity = FX.ARC_OPACITY * (1 - p);
		const travel = t / FX.TRAVEL_MS;
		v.dot.visible = travel < 1;
		if (travel < 1) v.curve.getPoint(Math.max(0, travel), v.dot.position);
	}

	const ti = t - v.impactAt;
	if (v.flash) {
		const p = ti / FX.FLASH_MS;
		v.flash.visible = p >= 0 && p < 1;
		v.flash.material.opacity = FX.FLASH_OPACITY * Math.sin(Math.PI * THREE.MathUtils.clamp(p, 0, 1));
	}
	setRing(v.targetRing, ti, FX.TARGET_RING_OPACITY);

	if (v.number) {
		const p = ti / FX.NUMBER_MS;
		v.number.visible = p >= 0 && p < 1;
		const cp = THREE.MathUtils.clamp(p, 0, 1);
		v.number.position.y = v.numberBaseY + FX.NUMBER_RISE * (1 - (1 - cp) * (1 - cp));
		const hold = FX.NUMBER_FADE_HOLD_PROGRESS;
		(v.number.material as THREE.SpriteMaterial).opacity =
			cp < hold ? Math.min(1, cp / 0.1) : 1 - (cp - hold) / (1 - hold);
	}
}

function disposeVisual(v: UseFxVisual): void {
	disposeObject3D(v.group);
	if (v.number) {
		const material = v.number.material as THREE.SpriteMaterial;
		material.map?.dispose();
		material.dispose();
	}
}

/**
 * Roll numbers currently over a token, by actor id. The stat floater layer
 * reads it to stack "-21 Health" above the roll instead of on top of it.
 */
export const rollNumbersByActor = new Map<string, THREE.Sprite>();

/** What each effect drew, by log entry id, for test-kit/scenarios/use-fx.mjs. */
function recordForTestKit(id: string, v: UseFxVisual): void {
	const log = ((window as any).__qnUseFx ??= {});
	((window as any).__qnUseFxGroups ??= {})[id] = v.group; // to frame screenshots
	log[id] ??= {
		sourceRing: !!v.sourceRing,
		arc: !!v.arc,
		target: !!v.targetRing,
		number: v.number ? Number((v.number.material as THREE.SpriteMaterial).map?.userData.total) : null,
		color: v.sourceRing
			? `#${(v.sourceRing.material as THREE.MeshBasicMaterial).color.getHexString()}`
			: null,
	};
}

export function ThreeDUseFxLayer({
	resources,
	terrain,
	characters,
	entities,
	effects,
}: ThreeDUseFxLayerProps) {
	const signature = effects.map((e) => e.id).join("|");
	const entries = useMemo(
		() => effects.slice(),
		// Rebuild only when the set of effects changes, not on expiry ticks.
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[signature]
	);

	useEffect(() => {
		if (entries.length === 0) return;
		const actorsById = new Map<string, Character | Entity>();
		for (const a of characters) actorsById.set(a.Id, a);
		for (const a of entities) actorsById.set(a.Id, a);

		const root = new THREE.Group();
		const visuals: UseFxVisual[] = [];
		for (const effect of entries) {
			const visual = createUseFxVisual(effect, terrain, actorsById);
			if (!visual) continue;
			visuals.push(visual);
			root.add(visual.group);
			if (visual.number && visual.numberActorId) rollNumbersByActor.set(visual.numberActorId, visual.number);
			if (import.meta.env.DEV) recordForTestKit(effect.id, visual);
		}
		if (visuals.length === 0) return;
		resources.scene.add(root);

		const tick = () => {
			const now = Date.now();
			for (const v of visuals) tickVisual(v, now);
		};
		tick();
		resources.animationCallbacks.add(tick);
		return () => {
			resources.animationCallbacks.delete(tick);
			resources.scene.remove(root);
			for (const v of visuals) {
				if (v.numberActorId && rollNumbersByActor.get(v.numberActorId) === v.number) {
					rollNumbersByActor.delete(v.numberActorId);
				}
				disposeVisual(v);
			}
		};
	}, [resources, terrain, entries, characters, entities]);

	return null;
}
