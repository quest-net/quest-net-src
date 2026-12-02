import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { Position } from "../../../domains/Actor/Actor";
import type { Character } from "../../../domains/Character/Character";
import type { Entity } from "../../../domains/Entity/Entity";
import type { VoxelTerrain } from "../../../domains/VoxelTerrain/VoxelTerrain";
import { useActionService } from "../../../services/Actions/ActionServiceProvider";
import type { ImageService } from "../../../services/ImageService";
import { easeInOutCubic } from "../../../utils/math";
import { tileKey, type VoxelTerrainIndex } from "../../../utils/terrain/data/VoxelTerrainIndex";
import {
	canStandVoxel,
	getMaxActorHeight,
} from "../../../domains/VoxelTerrain/VoxelMovementUtilities";
import type { MapInteractionMode } from "../../../utils/camera/CameraModes";
import type { SelectedActor } from "../MapStateProvider";
import type {
	ActorTokenDescriptor,
	ThreeDSceneResources,
	TrackedActorVisual,
} from "./actorTokenTypes";
import {
	ACTOR_TOKEN_BASE,
	ACTOR_TOKEN_COLORS,
	ACTOR_TOKEN_DRAG,
	ACTOR_TOKEN_HALO,
	ACTOR_TOKEN_HEIGHT_DRAG,
	ACTOR_TOKEN_MOVEMENT_ANIMATION,
	ACTOR_TOKEN_OCCLUSION,
	ACTOR_TOKEN_PICK,
	ACTOR_TOKEN_PLACEMENT,
	ACTOR_TOKEN_RENDER_ORDER,
	ACTOR_TOKEN_SHADOW,
	ACTOR_TOKEN_STANDEE_ALPHA_TEST,
	ACTOR_TOKEN_HIDDEN_OPACITY,
} from "./actorTokenConstants";
import { buildActorTokenDescriptors } from "./actorTokenDescriptors";
import {
	createActorTokenTexture,
	getActorTokenWorldSize,
	type ActorTokenPickBounds,
} from "./actorTokenTexture";
import {
	getActorBaseHeight,
	getActorGroundPosition,
	getActorSupportHeight,
	getStandeeBottomOffset,
	isActorAirborne,
} from "./actorTokenPlacement";
import {
	makeHeroOcclusionVoxelSkip,
	raycastTerrainDDA,
} from "../Movement3D/movement3DHelpers";
import { disposeObject3D, setRaycasterFromPointer } from "../mapSceneUtils";
import { targetingStore } from "../Targeting/targetingStore";
import { VOXEL_LIGHT_SAMPLING } from "../Terrain/shaders/voxelLightSampling";
import { movementWaypoints } from "../Movement3D/movementPath";
import { calculateVoxelMovementRange, getVoxelMovementPath } from "../../../domains/VoxelTerrain/VoxelMovementUtilities";
import type { MovementSettings } from "../../../domains/CampaignSetting/CampaignSetting";

// Live-pose tokens chase their latest target with exponential smoothing in the
// rAF tick instead of restarting a fixed-duration ease per packet. The pose
// stream shares a reliable ORDERED data channel with other Trystero traffic, so
// packet loss / large sends deliver poses in bursts -- a continuous chase
// absorbs bursts where per-packet ease restarts stuttered. 14/s gives a ~70ms
// time constant, comfortably responsive against the ~80ms send interval.
const ACTOR_LIVE_POSE_SMOOTHING = 14;
const ACTOR_LIVE_POSE_SNAP_DISTANCE_SQ = 0.000001;
// Clamp follower dt so a long-throttled tab doesn't teleport tokens on resume.
const ACTOR_LIVE_POSE_MAX_DT_S = 0.1;
// When a walker's poses stop with its committed tile unchanged and more than
// this far behind the token, the sender's link stalled mid-walk: hold the token
// instead of sliding it back to a tile it already left (it chased forward again
// when poses resumed). Within this distance it is an ordinary settle.
const ACTOR_LIVE_POSE_HOLD_DISTANCE = 1;
// How long a held token waits for poses or a commit before it gives up and
// returns to its committed tile (e.g. the sender really left).
const ACTOR_LIVE_POSE_HOLD_MS = 4000;

interface ThreeDActorLayerProps {
	resources: ThreeDSceneResources;
	characters: Character[];
	entities: Entity[];
	cutoutImageIds: ReadonlySet<string>;
	selectedActor: SelectedActor | null;
	terrain: VoxelTerrain;
	terrainIndex: VoxelTerrainIndex;
	isDM: boolean;
	// Gates token texture resolution: when true all tokens use BASE_SIZE; when
	// false they rasterize at HIGH_RES_SIZE for crisper close-ups. See
	// resolveActorTokenResolution.
	performanceMode: boolean;
	xRayActors?: boolean;
	imageService?: ImageService | null;
	onActorClick: (actor: SelectedActor) => void;
	onActorSelect: (actor: SelectedActor) => void;
	/** Selection and height dragging are cursor gestures, so they are inert
	 *  under "actor-look". Rendering is unaffected. */
	interactionMode: MapInteractionMode;
	/**
	 * Returns true when the user is allowed to height-drag this actor.
	 * Non-controllable actors still toggle selection on tap.
	 */
	canControlActor?: (actor: SelectedActor) => boolean;
	/**
	 * Called when a height drag commits a new h for the actor's current tile.
	 */
	onActorDragEnd?: (actor: SelectedActor, position: Position) => void;
	/** Actor whose exact rendered transform should be exposed to Follow. */
	trackedActor?: Pick<SelectedActor, "id" | "kind"> | null;
	onTrackedActorVisualChange?: (visual: TrackedActorVisual | null) => void;
	/**
	 * When set, the selected actor's height drag (the flying "ladder") is
	 * clamped to this reachable rules-height span at its current column instead
	 * of the full terrain bounds. MapScene supplies it for restricted players
	 * (combat / restrict-movement setting) so vertical flight honors the same
	 * budget as lateral movement. null/undefined leaves the drag bounded only by
	 * the terrain (DMs, or restriction off).
	 */
	draggableHeightRange?: { min: number; max: number } | null;
	/** Prices the route a moved token walks; must match what the mover's preview used. */
	movementSettings: Pick<MovementSettings, "heightCostLookup" | "flyingIgnoresHeight">;
}

interface ColorHandle {
	material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
	defaultHex: number;
}

interface OpacityHandle {
	material: THREE.MeshBasicMaterial;
	defaultOpacity: number;
	selectedOpacity: number;
}

interface SelectionHandles {
	// Tokens render frameless, so there is no selection overlay; selection is
	// signalled purely via base/halo color flips.
	colors: ColorHandle[];
	haloOpacities: OpacityHandle[];
}

interface ActorMoveAnimation {
	group: THREE.Group;
	from: THREE.Vector3;
	to: THREE.Vector3;
	startedAt: number;
	durationMs: number;
	route?: {
		points: THREE.Vector3[];
		distances: number[];
		length: number;
		next: number;
	};
}

interface ActorVisualHandles {
	group: THREE.Group;
	shadow: THREE.Mesh;
	supportGroup: THREE.Group;
	standee: THREE.Mesh;
	pickMesh: THREE.Mesh;
	supportMode: "grounded" | "airborne";
	actor: ActorTokenDescriptor;
	actorTexture: THREE.Texture;
	visualSignature: string;
}

interface ActorDragState {
	pointerId: number;
	actor: SelectedActor;
	actorKey: string;
	descriptor: ActorTokenDescriptor;
	// Pointerdown screen position. Used to detect when the gesture
	// crosses the drag-vs-click threshold.
	startClientX: number;
	startClientY: number;
	// Original logical position at drag start. Restored on cancel and
	// used as the stable baseline for height dragging.
	startPosition: Position;
	// Current candidate position the visual is animating toward. Only h
	// changes during actor drag; x/y stay at the start position.
	candidatePosition: Position;
	// True once movement has crossed START_THRESHOLD_PX. Below it, a
	// pointerup is treated as a click that toggles selection.
	hasDragged: boolean;
	// True only for the currently-selected, controllable flying actor.
	// Other actor drags are treated as clicks and never change x/y/h.
	canDragHeight: boolean;
	pixelsPerHeight: number;
	projectedUpX: number;
	projectedUpY: number;
}

function getActorKey(kind: "character" | "entity", id: string): string {
	return `${kind}:${id}`;
}

function getMovementAnimationDuration(from: THREE.Vector3, to: THREE.Vector3): number {
	const distance = from.distanceTo(to);
	return THREE.MathUtils.clamp(
		distance * ACTOR_TOKEN_MOVEMENT_ANIMATION.MS_PER_WORLD_UNIT,
		ACTOR_TOKEN_MOVEMENT_ANIMATION.MIN_DURATION_MS,
		ACTOR_TOKEN_MOVEMENT_ANIMATION.MAX_DURATION_MS
	);
}

function clampHeight(height: number, minHeight: number, maxHeight: number): number {
	return Math.max(minHeight, Math.min(maxHeight, height));
}

function getProjectedHeightDragMetrics(
	resources: ThreeDSceneResources,
	worldPosition: THREE.Vector3
): { pixelsPerHeight: number; projectedUpX: number; projectedUpY: number } {
	const rect = resources.domElement.getBoundingClientRect();
	const start = worldPosition.clone().project(resources.camera);
	const end = worldPosition
		.clone()
		.add(new THREE.Vector3(0, 1, 0))
		.project(resources.camera);
	const projectedUpX = ((end.x - start.x) * rect.width) / 2;
	const projectedUpY = (-(end.y - start.y) * rect.height) / 2;
	const pixelsPerHeight = Math.hypot(projectedUpX, projectedUpY);

	if (!Number.isFinite(pixelsPerHeight) || pixelsPerHeight <= 0) {
		return {
			pixelsPerHeight: ACTOR_TOKEN_HEIGHT_DRAG.FALLBACK_PIXELS_PER_HEIGHT,
			projectedUpX: 0,
			projectedUpY: -1,
		};
	}

	return { pixelsPerHeight, projectedUpX, projectedUpY };
}

function createDescriptorMap(
	characters: Character[],
	entities: Entity[],
	cutoutImageIds: ReadonlySet<string>
): Map<string, ActorTokenDescriptor> {
	const descriptors = buildActorTokenDescriptors(
		characters,
		entities,
		cutoutImageIds
	);
	const map = new Map<string, ActorTokenDescriptor>();
	for (const descriptor of descriptors) {
		map.set(getActorKey(descriptor.kind, descriptor.id), descriptor);
	}
	return map;
}

function createActorVisualSignature(
	actor: ActorTokenDescriptor,
	isDM: boolean,
	performanceMode: boolean
): string {
	return [
		actor.kind,
		actor.name,
		actor.color,
		actor.imageId ?? "",
		actor.cutout ? "cutout" : "opaque",
		actor.size,
		actor.hidden ? "hidden" : "shown",
		isDM ? "dm" : "player",
		performanceMode ? "perf" : "hi-res",
	].join("|");
}

function setActorUserData(
	object: THREE.Object3D,
	actor: ActorTokenDescriptor
): void {
	object.userData = {
		actorId: actor.id,
		kind: actor.kind,
		moveSpeed: actor.moveSpeed,
	};
}

function getActorSupportMode(
	actor: ActorTokenDescriptor,
	terrain: VoxelTerrain
): "grounded" | "airborne" {
	return isActorAirborne(actor, terrain) ? "airborne" : "grounded";
}

function getActorAccentHex(actor: ActorTokenDescriptor): number {
	try {
		return new THREE.Color(actor.color).getHex();
	} catch {
		return actor.kind === "character"
			? ACTOR_TOKEN_COLORS.CHARACTER_BASE
			: ACTOR_TOKEN_COLORS.ENTITY_BASE;
	}
}

function applySelection(handles: SelectionHandles, selected: boolean) {
	for (const color of handles.colors) {
		color.material.color.setHex(selected ? ACTOR_TOKEN_COLORS.SELECTED_RING : color.defaultHex);
	}
	for (const halo of handles.haloOpacities) {
		halo.material.opacity = selected ? halo.selectedOpacity : halo.defaultOpacity;
	}
}

function applySelectionToAll(
	handlesByKey: Map<string, SelectionHandles>,
	selectedActor: SelectedActor | null
) {
	const selectedKey = selectedActor
		? getActorKey(selectedActor.kind, selectedActor.id)
		: null;
	for (const [key, handles] of handlesByKey) {
		applySelection(handles, key === selectedKey);
	}
}

function forEachObjectMaterial(
	object: THREE.Object3D | undefined,
	callback: (material: THREE.Material) => void
): void {
	if (!object) return;
	object.traverse((child) => {
		if (!(child instanceof THREE.Mesh)) return;
		if (Array.isArray(child.material)) {
			child.material.forEach(callback);
		} else {
			callback(child.material);
		}
	});
}

function applyXRayToObject(object: THREE.Object3D | undefined, enabled: boolean): void {
	if (!object) return;
	object.traverse((child) => {
		if (!(child instanceof THREE.Mesh)) return;

		if (child.userData.actorXRayRenderOrder === undefined) {
			child.userData.actorXRayRenderOrder = child.renderOrder;
		}
		child.renderOrder = enabled
			? ACTOR_TOKEN_RENDER_ORDER.X_RAY
			: child.userData.actorXRayRenderOrder;

		forEachObjectMaterial(child, (material) => {
			const fogDepthOverride = material.userData[
				FOG_DEPTH_OVERRIDE_KEY
			] as { value: number } | undefined;
			if (fogDepthOverride) {
				if (material.userData.actorXRayDepthFunc === undefined) {
					material.userData.actorXRayDepthFunc = material.depthFunc;
				}
				// Token materials (standee + base/ring) must draw on top of
				// everything during x-ray AND keep writing depth, so the volumetric
				// fog pass (which reads the depth buffer) skips the token. Crucial GL
				// rule: when the depth test is DISABLED, no depth is written at all --
				// depthWrite/gl_FragDepth are ignored. So we can't just turn the test
				// off here. Instead keep it enabled but always-passing (AlwaysDepth):
				// the token still renders over walls, and the override shader's
				// near-plane gl_FragDepth now actually lands in the buffer, collapsing
				// the fog march to ~0 over the token. depthTest/depthWrite are left at
				// their creation defaults (both on) -- only the compare func and the
				// override uniform need to flip.
				material.depthFunc = enabled
					? THREE.AlwaysDepth
					: material.userData.actorXRayDepthFunc;
				fogDepthOverride.value = enabled ? 1 : 0;
			} else {
				if (material.userData.actorXRayDepthTest === undefined) {
					material.userData.actorXRayDepthTest = material.depthTest;
				}
				if (material.userData.actorXRayDepthWrite === undefined) {
					material.userData.actorXRayDepthWrite = material.depthWrite;
				}
				material.depthTest = enabled
					? false
					: material.userData.actorXRayDepthTest;
				material.depthWrite = enabled
					? false
					: material.userData.actorXRayDepthWrite;
			}
			// No material.needsUpdate here: depthTest/depthWrite/depthFunc and the
			// override uniform are all applied by the renderer per-draw, not compiled
			// into the program. Forcing an update would needlessly re-run the
			// onBeforeCompile shader surgery on every x-ray toggle.
		});
	});
}

function applyActorXRay(visual: ActorVisualHandles, enabled: boolean): void {
	applyXRayToObject(visual.supportGroup, enabled);
	applyXRayToObject(visual.standee, enabled);
}

function calculateShadowParams(heightDelta: number): {
	scale: number;
	opacity: number;
} {
	const delta = Math.max(0, heightDelta);
	const scale = Math.max(
		ACTOR_TOKEN_SHADOW.GROUNDED_MIN_SCALE,
		1 / (1 + ACTOR_TOKEN_SHADOW.GROUNDED_FALLOFF * delta)
	);
	const opacity = Math.max(
		ACTOR_TOKEN_SHADOW.MIN_OPACITY,
		ACTOR_TOKEN_SHADOW.BASE_OPACITY * scale
	);
	return { scale, opacity };
}

function calculateAirborneShadowParams(heightDelta: number): {
	scale: number;
	opacity: number;
} {
	const delta = Math.max(0, heightDelta);
	const scale = Math.max(
		ACTOR_TOKEN_SHADOW.AIRBORNE_MIN_SCALE,
		1 / (1 + ACTOR_TOKEN_SHADOW.AIRBORNE_FALLOFF * delta)
	);
	const opacity = Math.max(
		ACTOR_TOKEN_SHADOW.AIRBORNE_MIN_OPACITY,
		ACTOR_TOKEN_SHADOW.AIRBORNE_BASE_OPACITY * scale
	);
	return { scale, opacity };
}

function createShadowTexture(): THREE.Texture {
	const canvas = document.createElement("canvas");
	canvas.width = ACTOR_TOKEN_SHADOW.TEXTURE_SIZE;
	canvas.height = ACTOR_TOKEN_SHADOW.TEXTURE_SIZE;

	const ctx = canvas.getContext("2d");
	if (!ctx) {
		throw new Error("Unable to create actor shadow canvas");
	}

	const center = ACTOR_TOKEN_SHADOW.TEXTURE_SIZE / 2;
	const gradient = ctx.createRadialGradient(
		center,
		center,
		ACTOR_TOKEN_SHADOW.GRADIENT_INNER_RADIUS,
		center,
		center,
		ACTOR_TOKEN_SHADOW.GRADIENT_OUTER_RADIUS
	);
	gradient.addColorStop(0, ACTOR_TOKEN_SHADOW.GRADIENT_INNER_COLOR);
	gradient.addColorStop(
		ACTOR_TOKEN_SHADOW.GRADIENT_MID_STOP,
		ACTOR_TOKEN_SHADOW.GRADIENT_MID_COLOR
	);
	gradient.addColorStop(1, ACTOR_TOKEN_SHADOW.GRADIENT_OUTER_COLOR);
	ctx.fillStyle = gradient;
	ctx.fillRect(0, 0, ACTOR_TOKEN_SHADOW.TEXTURE_SIZE, ACTOR_TOKEN_SHADOW.TEXTURE_SIZE);

	const texture = new THREE.CanvasTexture(canvas);
	texture.colorSpace = THREE.SRGBColorSpace;
	return texture;
}

function faceCameraAroundY(
	object: THREE.Object3D,
	camera: THREE.Camera,
	origin: THREE.Object3D
) {
	const cameraPosition = new THREE.Vector3();
	const originPosition = new THREE.Vector3();
	camera.getWorldPosition(cameraPosition);
	origin.getWorldPosition(originPosition);
	object.rotation.y = Math.atan2(
		cameraPosition.x - originPosition.x,
		cameraPosition.z - originPosition.z
	);
}

// Key under which an actor-token material's fog-depth-override uniform is
// stashed on material.userData, so the x-ray apply pass can find and flip it.
const FOG_DEPTH_OVERRIDE_KEY = "fogDepthOverride";

// Shared, module-level override uniform driven by the (global) x-ray toggle.
// Every actor-token material that opts in binds THIS object in onBeforeCompile.
// A single shared uniform is correct because x-ray is one global mode, not
// per-actor, and it neatly sidesteps a three.js gotcha: materials with identical
// params share one cached program, so onBeforeCompile runs once and a
// per-material uniform object would end up shared anyway. Making the sharing
// explicit avoids the surprise.
const sharedFogDepthOverride = { value: 0 };

/**
 * Compiles a depth-write override into an actor-token material (the billboard
 * standee and the base/ring geometry under it).
 *
 * Normally (uniform = 0) the fragment writes its true depth, so the volumetric
 * fog pass -- which clamps its screen-space march to the scene depth buffer --
 * correctly occludes against the token.
 *
 * During x-ray (uniform = 1) the fragment instead writes gl_FragDepth = 0 (the
 * camera near plane). The fog march length at those pixels collapses to ~0, so
 * fog skips the token entirely and the DM can see every actor even inside a fog
 * bank. The x-ray apply pass pairs this with depthFunc = AlwaysDepth (NOT
 * depthTest:false, which would suppress the depth write outright) so the token
 * still draws over walls AND this near-plane depth actually lands in the buffer.
 *
 * The shader source is static -- only the uniform value changes at runtime -- so
 * this adds no per-toggle recompile cost. Any alpha-test discard runs earlier in
 * the shader, so transparent margins never reach this write.
 *
 * Works for both MeshBasicMaterial and MeshStandardMaterial -- their fragment
 * shaders both end with the <dithering_fragment> chunk used as the anchor.
 */
function attachFogDepthOverride(material: THREE.Material): void {
	material.userData[FOG_DEPTH_OVERRIDE_KEY] = sharedFogDepthOverride;
	material.onBeforeCompile = (shader) => {
		shader.uniforms.uFogDepthOverride = sharedFogDepthOverride;
		shader.fragmentShader =
			"uniform float uFogDepthOverride;\n" +
			shader.fragmentShader.replace(
				"#include <dithering_fragment>",
				"#include <dithering_fragment>\n\tgl_FragDepth = uFogDepthOverride > 0.5 ? 0.0 : gl_FragCoord.z;"
			);
	};
}

function createStandeeMesh(
	texture: THREE.Texture,
	actor: ActorTokenDescriptor,
	resources: ThreeDSceneResources,
	actorGroup: THREE.Group,
	bottomOffset: number
): THREE.Mesh {
	const { width, height } = getActorTokenWorldSize(actor.size, actor.cutout);
	const geometry = new THREE.PlaneGeometry(width, height);
	const opacity = actor.hidden ? ACTOR_TOKEN_HIDDEN_OPACITY : 1;
	const material = new THREE.MeshBasicMaterial({
		map: texture,
		transparent: true,
		opacity,
		depthTest: true,
		// Write depth (gated by the alpha test) so screen-space depth effects --
		// chiefly the volumetric fog pass -- occlude against the figure's
		// silhouette instead of marching past it to the terrain behind. The alpha
		// test discards the transparent margins so the depth write doesn't punch a
		// full square hole. See ACTOR_TOKEN_STANDEE_ALPHA_TEST.
		depthWrite: true,
		// Opacity multiplies alpha before the test, so scale the cutoff with it.
		alphaTest: ACTOR_TOKEN_STANDEE_ALPHA_TEST * opacity,
		side: THREE.DoubleSide,
	});
	attachFogDepthOverride(material);
	if (texture.userData.hasActorArtwork) {
		const patchDepth = material.onBeforeCompile;
		material.onBeforeCompile = (shader, renderer) => {
			patchDepth.call(material, shader, renderer);
			Object.assign(shader.uniforms, resources.tokenLighting);
			shader.vertexShader = VOXEL_LIGHT_SAMPLING + `
				uniform vec3 tokenSkyLight;
				varying vec3 vTokenLight;
			` + shader.vertexShader.replace("#include <begin_vertex>", `
				#include <begin_vertex>
				// Sample along the standee's vertical centerline, slightly in from
				// its ends. Turning the billboard cannot move it across the field.
				vec3 p = (modelMatrix * vec4(0.0, position.y * 0.75, 0.0, 1.0)).xyz;
				vec4 localLight = sampleVoxelLightVolumes(p);
				vTokenLight = vec3(0.5) + 0.5 * tokenSkyLight * localLight.a + 1.1 * localLight.rgb;
			`);
			shader.fragmentShader = "varying vec3 vTokenLight;\n" + shader.fragmentShader.replace(
				"#include <map_fragment>", "#include <map_fragment>\n diffuseColor.rgb *= vTokenLight;"
			);
		};
	}
	const mesh = new THREE.Mesh(geometry, material);
	mesh.position.y = bottomOffset + height / 2;
	mesh.renderOrder = ACTOR_TOKEN_RENDER_ORDER.NORMAL;
	setActorUserData(mesh, actor);
	mesh.onBeforeRender = () => faceCameraAroundY(mesh, resources.camera, actorGroup);
	return mesh;
}

function texturePickBoundsToMeshBounds(
	bounds: ActorTokenPickBounds
): ActorTokenPickBounds {
	const scale = ACTOR_TOKEN_PICK.SCALE_MULTIPLIER;
	const inset = (scale - 1) / (2 * scale);
	const textureSpan = 1 / scale;
	return {
		minU: inset + bounds.minU * textureSpan,
		maxU: inset + bounds.maxU * textureSpan,
		minV: inset + bounds.minV * textureSpan,
		maxV: inset + bounds.maxV * textureSpan,
	};
}

function isCutoutPickHitVisible(
	hit: THREE.Intersection<THREE.Object3D>,
	bounds: ActorTokenPickBounds
): boolean {
	if (!hit.uv) return false;
	const { x: u, y: v } = hit.uv;
	if (
		u >= bounds.minU &&
		u <= bounds.maxU &&
		v >= bounds.minV &&
		v <= bounds.maxV
	) {
		return true;
	}

	return (
		u >= ACTOR_TOKEN_PICK.SUPPORT_U_MIN &&
		u <= ACTOR_TOKEN_PICK.SUPPORT_U_MAX &&
		v <= ACTOR_TOKEN_PICK.SUPPORT_BAND_MAX_V
	);
}

function applyCutoutPickFilter(
	mesh: THREE.Mesh,
	texture: THREE.Texture,
	actor: ActorTokenDescriptor
): void {
	const textureBounds = texture.userData.actorPickBounds as
		| ActorTokenPickBounds
		| null
		| undefined;
	if (!actor.cutout || !textureBounds) return;

	const pickBounds = texturePickBoundsToMeshBounds(textureBounds);
	const baseRaycast = mesh.raycast.bind(mesh);
	mesh.raycast = (raycaster, intersects) => {
		const firstNewHit = intersects.length;
		baseRaycast(raycaster, intersects);
		for (let i = intersects.length - 1; i >= firstNewHit; i--) {
			if (!isCutoutPickHitVisible(intersects[i], pickBounds)) {
				intersects.splice(i, 1);
			}
		}
	};
}

function createPickMesh(
	actor: ActorTokenDescriptor,
	texture: THREE.Texture,
	resources: ThreeDSceneResources,
	actorGroup: THREE.Group,
	bottomOffset: number
): THREE.Mesh {
	const { width, height } = getActorTokenWorldSize(actor.size, actor.cutout);
	const geometry = new THREE.PlaneGeometry(
		width * ACTOR_TOKEN_PICK.SCALE_MULTIPLIER,
		height * ACTOR_TOKEN_PICK.SCALE_MULTIPLIER
	);
	const material = new THREE.MeshBasicMaterial({
		transparent: true,
		opacity: 0,
		depthTest: false,
		depthWrite: false,
		side: THREE.DoubleSide,
	});
	const mesh = new THREE.Mesh(geometry, material);
	mesh.position.y = bottomOffset + height / 2;
	mesh.renderOrder = ACTOR_TOKEN_RENDER_ORDER.PICK;
	setActorUserData(mesh, actor);
	applyCutoutPickFilter(mesh, texture, actor);
	mesh.onBeforeRender = () => faceCameraAroundY(mesh, resources.camera, actorGroup);
	return mesh;
}

interface BaseMeshResult {
	group: THREE.Group;
	baseMaterial: THREE.MeshStandardMaterial;
	accentMaterial: THREE.MeshBasicMaterial;
	accentDefaultHex: number;
}

function createBaseMesh(actor: ActorTokenDescriptor): BaseMeshResult {
	const group = new THREE.Group();
	const { width } = getActorTokenWorldSize(actor.size);
	const radius = width * ACTOR_TOKEN_BASE.RADIUS_SCALE;
	const accentColor = getActorAccentHex(actor);
	const geometry = new THREE.CylinderGeometry(
		radius,
		radius,
		ACTOR_TOKEN_BASE.HEIGHT,
		ACTOR_TOKEN_BASE.RADIAL_SEGMENTS
	);
	const baseMaterial = new THREE.MeshStandardMaterial({
		color: ACTOR_TOKEN_COLORS.BASE,
		roughness: ACTOR_TOKEN_BASE.ROUGHNESS,
		metalness: ACTOR_TOKEN_BASE.METALNESS,
	});
	// Same fog-depth treatment as the standee: during x-ray the base/ring must
	// punch through fog so the DM sees the whole token, not just the billboard.
	attachFogDepthOverride(baseMaterial);
	const base = new THREE.Mesh(geometry, baseMaterial);
	base.position.y = ACTOR_TOKEN_BASE.HEIGHT / 2;
	base.receiveShadow = true;
	group.add(base);

	const accentGeometry = new THREE.TorusGeometry(
		radius * ACTOR_TOKEN_BASE.ACCENT_RADIUS_SCALE,
		ACTOR_TOKEN_BASE.ACCENT_TUBE_RADIUS,
		ACTOR_TOKEN_BASE.ACCENT_TUBE_SEGMENTS,
		ACTOR_TOKEN_BASE.ACCENT_RADIAL_SEGMENTS
	);
	const accentMaterial = new THREE.MeshBasicMaterial({ color: accentColor });
	attachFogDepthOverride(accentMaterial);
	const accent = new THREE.Mesh(accentGeometry, accentMaterial);
	accent.rotation.x = Math.PI / 2;
	accent.position.y = ACTOR_TOKEN_BASE.HEIGHT + ACTOR_TOKEN_BASE.ACCENT_Y_OFFSET;
	group.add(accent);

	return { group, baseMaterial, accentMaterial, accentDefaultHex: accentColor };
}

interface HaloMeshResult {
	group: THREE.Group;
	outerMaterial: THREE.MeshBasicMaterial;
	innerMaterial: THREE.MeshBasicMaterial;
	defaultHex: number;
}

function createHaloMesh(actor: ActorTokenDescriptor): HaloMeshResult {
	const group = new THREE.Group();
	const { width } = getActorTokenWorldSize(actor.size);
	const radius = width * ACTOR_TOKEN_HALO.RADIUS_SCALE;
	const color = getActorAccentHex(actor);

	const haloGeometry = new THREE.TorusGeometry(
		radius,
		ACTOR_TOKEN_HALO.OUTER_TUBE_RADIUS,
		ACTOR_TOKEN_HALO.TUBE_SEGMENTS,
		ACTOR_TOKEN_HALO.OUTER_RADIAL_SEGMENTS
	);
	const outerMaterial = new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity: ACTOR_TOKEN_HALO.OUTER_DEFAULT_OPACITY,
		depthWrite: true,
	});
	attachFogDepthOverride(outerMaterial);
	const halo = new THREE.Mesh(haloGeometry, outerMaterial);
	halo.rotation.x = Math.PI / 2;
	halo.position.y = ACTOR_TOKEN_PLACEMENT.AIRBORNE_HALO_HEIGHT;
	group.add(halo);

	const innerGeometry = new THREE.TorusGeometry(
		radius * ACTOR_TOKEN_HALO.INNER_RADIUS_SCALE,
		ACTOR_TOKEN_HALO.INNER_TUBE_RADIUS,
		ACTOR_TOKEN_HALO.TUBE_SEGMENTS,
		ACTOR_TOKEN_HALO.INNER_RADIAL_SEGMENTS
	);
	const innerMaterial = new THREE.MeshBasicMaterial({
		color,
		transparent: true,
		opacity: ACTOR_TOKEN_HALO.INNER_DEFAULT_OPACITY,
		depthWrite: true,
	});
	attachFogDepthOverride(innerMaterial);
	const innerHalo = new THREE.Mesh(innerGeometry, innerMaterial);
	innerHalo.rotation.x = Math.PI / 2;
	innerHalo.position.y =
		ACTOR_TOKEN_PLACEMENT.AIRBORNE_HALO_HEIGHT + ACTOR_TOKEN_HALO.INNER_Y_OFFSET;
	group.add(innerHalo);

	return { group, outerMaterial, innerMaterial, defaultHex: color };
}

function createShadowMesh(
	actor: ActorTokenDescriptor,
	terrain: VoxelTerrain,
	texture: THREE.Texture
): THREE.Mesh {
	const { width } = getActorTokenWorldSize(actor.size);
	const surfaceHeight = getActorSupportHeight(actor, terrain);
	const baseHeight = getActorBaseHeight(actor, terrain);
	const heightDelta = baseHeight - surfaceHeight;
	const airborne = heightDelta > ACTOR_TOKEN_PLACEMENT.AIRBORNE_THRESHOLD;
	const { scale, opacity } = airborne
		? calculateAirborneShadowParams(heightDelta)
		: calculateShadowParams(heightDelta);
	const zScale = airborne
		? ACTOR_TOKEN_SHADOW.AIRBORNE_Z_SCALE
		: ACTOR_TOKEN_SHADOW.GROUNDED_Z_SCALE;
	const geometry = new THREE.PlaneGeometry(
		width * ACTOR_TOKEN_SHADOW.WIDTH_SCALE * scale,
		width * zScale * scale
	);
	const material = new THREE.MeshBasicMaterial({
		map: texture,
		transparent: true,
		opacity,
		depthWrite: false,
	});
	const mesh = new THREE.Mesh(geometry, material);
	mesh.rotation.x = -Math.PI / 2;
	mesh.position.y = surfaceHeight - baseHeight + ACTOR_TOKEN_SHADOW.Y_OFFSET;
	mesh.renderOrder = ACTOR_TOKEN_RENDER_ORDER.SHADOW;
	return mesh;
}

function createSupportGroup(
	actor: ActorTokenDescriptor,
	airborne: boolean
): {
	group: THREE.Group;
	colors: ColorHandle[];
	haloOpacities: OpacityHandle[];
} {
	const colors: ColorHandle[] = [];
	const haloOpacities: OpacityHandle[] = [];
	const fade = actor.hidden ? ACTOR_TOKEN_HIDDEN_OPACITY : 1;

	if (airborne) {
		const halo = createHaloMesh(actor);
		colors.push(
			{ material: halo.outerMaterial, defaultHex: halo.defaultHex },
			{ material: halo.innerMaterial, defaultHex: halo.defaultHex }
		);
		haloOpacities.push(
			{
				material: halo.outerMaterial,
				defaultOpacity: ACTOR_TOKEN_HALO.OUTER_DEFAULT_OPACITY * fade,
				selectedOpacity: ACTOR_TOKEN_HALO.OUTER_SELECTED_OPACITY * fade,
			},
			{
				material: halo.innerMaterial,
				defaultOpacity: ACTOR_TOKEN_HALO.INNER_DEFAULT_OPACITY * fade,
				selectedOpacity: ACTOR_TOKEN_HALO.INNER_SELECTED_OPACITY * fade,
			}
		);
		halo.outerMaterial.opacity *= fade;
		halo.innerMaterial.opacity *= fade;
		return { group: halo.group, colors, haloOpacities };
	}

	const base = createBaseMesh(actor);
	if (actor.hidden) {
		for (const material of [base.baseMaterial, base.accentMaterial]) {
			material.transparent = true;
			material.opacity = fade;
		}
	}
	colors.push(
		{ material: base.baseMaterial, defaultHex: ACTOR_TOKEN_COLORS.BASE },
		{ material: base.accentMaterial, defaultHex: base.accentDefaultHex }
	);
	return { group: base.group, colors, haloOpacities };
}

function setPlaneBottomOffset(mesh: THREE.Mesh | undefined, actor: ActorTokenDescriptor, bottomOffset: number): void {
	if (!mesh) return;
	const { height } = getActorTokenWorldSize(actor.size, actor.cutout);
	mesh.position.y = bottomOffset + height / 2;
}

function refreshSupportVisual(
	visual: ActorVisualHandles,
	actor: ActorTokenDescriptor,
	terrain: VoxelTerrain,
	shadowTexture: THREE.Texture,
	selected: boolean
): SelectionHandles | null {
	const supportMode = getActorSupportMode(actor, terrain);
	const airborne = supportMode === "airborne";

	visual.group.remove(visual.shadow);
	disposeObject3D(visual.shadow);
	visual.shadow = createShadowMesh(actor, terrain, shadowTexture);
	visual.group.add(visual.shadow);

	let nextHandles: SelectionHandles | null = null;
	if (visual.supportMode !== supportMode) {
		visual.group.remove(visual.supportGroup);
		disposeObject3D(visual.supportGroup);
		const support = createSupportGroup(actor, airborne);
		visual.supportGroup = support.group;
		visual.supportMode = supportMode;
		visual.group.add(visual.supportGroup);
		nextHandles = {
			colors: support.colors,
			haloOpacities: support.haloOpacities,
		};
	}

	const bottomOffset = getStandeeBottomOffset(actor, airborne);
	setPlaneBottomOffset(visual.standee, actor, bottomOffset);
	setPlaneBottomOffset(visual.pickMesh, actor, bottomOffset);
	setActorUserData(visual.group, actor);
	setActorUserData(visual.standee, actor);
	setActorUserData(visual.pickMesh, actor);
	visual.actor = actor;

	if (nextHandles) applySelection(nextHandles, selected);
	return nextHandles;
}

function getActorHeightRange(
	actor: ActorTokenDescriptor,
	terrain: VoxelTerrain,
	terrainIndex: VoxelTerrainIndex
): {
	min: number;
	max: number;
} {
	const surfaces =
		terrainIndex.allSurfaces.get(tileKey(actor.position.x, actor.position.y)) ??
		[];
	const min = surfaces[0] ?? 0;
	const max = getMaxActorHeight(terrain, terrainIndex);
	return { min, max: Math.max(min, max) };
}

function createFlightGuide(
	actor: ActorTokenDescriptor,
	terrain: VoxelTerrain,
	targetPosition: THREE.Vector3
): THREE.Line {
	const offsetX = (terrain.Width - 1) / 2;
	const offsetZ = (terrain.Length - 1) / 2;
	const surfaceHeight = getActorSupportHeight(actor, terrain);
	const x = actor.position.x - offsetX;
	const z = actor.position.y - offsetZ;
	const y0 =
		surfaceHeight +
		ACTOR_TOKEN_PLACEMENT.TERRAIN_WORLD_Y_OFFSET +
		ACTOR_TOKEN_HEIGHT_DRAG.GUIDE_Y_OFFSET;
	const y1 = targetPosition.y;
	const geometry = new THREE.BufferGeometry().setFromPoints([
		new THREE.Vector3(x, y0, z),
		new THREE.Vector3(x, y1, z),
	]);
	const material = new THREE.LineBasicMaterial({
		color: ACTOR_TOKEN_HEIGHT_DRAG.GUIDE_COLOR,
		transparent: true,
		opacity: ACTOR_TOKEN_HEIGHT_DRAG.GUIDE_OPACITY,
		depthTest: true,
	});
	const line = new THREE.Line(geometry, material);
	line.renderOrder = ACTOR_TOKEN_HEIGHT_DRAG.GUIDE_RENDER_ORDER;
	return line;
}

export function ThreeDActorLayer({
	resources,
	characters,
	entities,
	cutoutImageIds,
	selectedActor,
	terrain,
	terrainIndex,
	isDM,
	performanceMode,
	xRayActors = false,
	imageService,
	onActorClick,
	onActorSelect,
	interactionMode,
	canControlActor,
	onActorDragEnd,
	trackedActor,
	onTrackedActorVisualChange,
	draggableHeightRange,
	movementSettings,
}: ThreeDActorLayerProps) {
	// Stash callable/external dependencies in refs so a fresh ImageService
	// (e.g., after a campaign switch) or a new onActorClick callback
	// reference does NOT trigger a teardown + async texture re-load of every
	// actor token. The build effect reads these via refs at construction time
	// and on each pointer event.
	const imageServiceRef = useRef(imageService);
	const onActorClickRef = useRef(onActorClick);
	const onActorSelectRef = useRef(onActorSelect);
	const interactionModeRef = useRef(interactionMode);
	const canControlActorRef = useRef(canControlActor);
	const onActorDragEndRef = useRef(onActorDragEnd);
	const trackedActorKeyRef = useRef<string | null>(
		trackedActor ? getActorKey(trackedActor.kind, trackedActor.id) : null
	);
	const onTrackedActorVisualChangeRef = useRef(onTrackedActorVisualChange);
	const trackedActorVisualRef = useRef<TrackedActorVisual | null>(null);
	const draggableHeightRangeRef = useRef(draggableHeightRange);
	const selectedActorRef = useRef(selectedActor);
	const xRayActorsRef = useRef(xRayActors);
	const terrainRef = useRef(terrain);
	const terrainIndexRef = useRef(terrainIndex);
	// Live-pose follow targets, keyed by actorKey. Fed imperatively by the
	// ActorPoseService subscription below (NOT React props/state -- a 12.5Hz
	// pose stream per mover must not re-render the map tree) and consumed by
	// the rAF tick, which exponentially chases each target.
	const livePoseTargetsRef = useRef<Map<string, THREE.Vector3>>(new Map());
	const lastFollowTickRef = useRef(0);
	const selectionHandlesRef = useRef<Map<string, SelectionHandles>>(new Map());
	const actorGroupsRef = useRef<Map<string, THREE.Group>>(new Map());
	const targetPositionsRef = useRef<Map<string, THREE.Vector3>>(new Map());
	// Each actor's tile as of the last render, the origin of its next route.
	const lastCellsRef = useRef<Map<string, Position>>(new Map());
	const moveAnimationsRef = useRef<Map<string, ActorMoveAnimation>>(new Map());
	const moveAnimationRafRef = useRef(0);
	const previousVisualPositionsRef = useRef<Map<string, THREE.Vector3>>(new Map());
	const visualHandlesRef = useRef<Map<string, ActorVisualHandles>>(new Map());
	const layerGroupRef = useRef<THREE.Group | null>(null);
	const shadowTextureRef = useRef<THREE.Texture | null>(null);
	const tokenBuildVersionsRef = useRef<Map<string, number>>(new Map());
	const pendingVisualBuildsRef = useRef<Map<string, number>>(new Map());
	const dragStateRef = useRef<ActorDragState | null>(null);
	const flightGuideRef = useRef<THREE.Line | null>(null);
	const descriptorsByKeyRef = useRef<Map<string, ActorTokenDescriptor>>(
		createDescriptorMap(characters, entities, cutoutImageIds)
	);
	const { actionService } = useActionService();
	// Test kit's jump recorder reads where each token is drawn (installRecorder in test-kit/stress.mjs).
	if (import.meta.env.DEV) {
		(window as any).__qnActorLayer = {
			groups: actorGroupsRef.current,
			liveTargets: livePoseTargetsRef.current,
			animations: moveAnimationsRef.current,
			// What a token click calls, for scenarios whose map is covered.
			select: (actor: SelectedActor) => onActorSelectRef.current(actor),
		};
	}

	trackedActorKeyRef.current = trackedActor
		? getActorKey(trackedActor.kind, trackedActor.id)
		: null;
	onTrackedActorVisualChangeRef.current = onTrackedActorVisualChange;

	descriptorsByKeyRef.current = createDescriptorMap(
		characters,
		entities,
		cutoutImageIds
	);

	useEffect(() => {
		imageServiceRef.current = imageService;
	}, [imageService]);

	useEffect(() => {
		onActorClickRef.current = onActorClick;
	}, [onActorClick]);

	useEffect(() => {
		onActorSelectRef.current = onActorSelect;
	}, [onActorSelect]);

	useEffect(() => {
		interactionModeRef.current = interactionMode;
	}, [interactionMode]);

	useEffect(() => {
		canControlActorRef.current = canControlActor;
	}, [canControlActor]);

	useEffect(() => {
		onActorDragEndRef.current = onActorDragEnd;
	}, [onActorDragEnd]);

	useEffect(() => {
		draggableHeightRangeRef.current = draggableHeightRange;
	}, [draggableHeightRange]);

	useEffect(() => {
		selectedActorRef.current = selectedActor;
	}, [selectedActor]);

	useEffect(() => {
		xRayActorsRef.current = xRayActors;
		for (const visual of visualHandlesRef.current.values()) {
			applyActorXRay(visual, xRayActors);
		}
	}, [xRayActors]);

	useEffect(() => {
		terrainRef.current = terrain;
	}, [terrain]);

	useEffect(() => {
		terrainIndexRef.current = terrainIndex;
	}, [terrainIndex]);

	const tickMoveAnimations = (now: number) => {
		moveAnimationRafRef.current = 0;
		for (const [key, animation] of Array.from(moveAnimationsRef.current)) {
			const rawT = (now - animation.startedAt) / animation.durationMs;
			const t = Math.min(1, Math.max(0, rawT));
			const route = animation.route;
			if (route) {
				const distance = t * route.length;
				while (route.next < route.points.length - 1 && distance >= route.distances[route.next]) route.next++;
				const i = route.next;
				const span = route.distances[i] - route.distances[i - 1];
				animation.group.position.lerpVectors(route.points[i - 1], route.points[i],
					span > 0 ? (distance - route.distances[i - 1]) / span : 1);
			} else {
				animation.group.position.lerpVectors(animation.from, animation.to, easeInOutCubic(t));
			}

			if (t >= 1) {
				animation.group.position.copy(animation.to);
				moveAnimationsRef.current.delete(key);
			}
		}

		// Live-pose followers: exponentially chase the latest pose target. The
		// chase keeps running between packets, so bursty delivery degrades into a
		// slightly longer glide instead of a stutter.
		const followers = livePoseTargetsRef.current;
		if (followers.size > 0) {
			const dtSeconds =
				lastFollowTickRef.current > 0
					? Math.min(
							ACTOR_LIVE_POSE_MAX_DT_S,
							(now - lastFollowTickRef.current) / 1000
					  )
					: 0;
			if (dtSeconds > 0) {
				const alpha = 1 - Math.exp(-ACTOR_LIVE_POSE_SMOOTHING * dtSeconds);
				for (const [key, target] of followers) {
					const group = actorGroupsRef.current.get(key);
					if (!group) continue;
					group.position.lerp(target, alpha);
					if (
						group.position.distanceToSquared(target) <
						ACTOR_LIVE_POSE_SNAP_DISTANCE_SQ
					) {
						group.position.copy(target);
					}
				}
			}
		}
		lastFollowTickRef.current = now;

		if (moveAnimationsRef.current.size > 0 || followers.size > 0) {
			moveAnimationRafRef.current = requestAnimationFrame(tickMoveAnimations);
		} else {
			lastFollowTickRef.current = 0;
		}
	};

	const scheduleMoveAnimationTick = () => {
		if (moveAnimationRafRef.current !== 0) return;
		moveAnimationRafRef.current = requestAnimationFrame(tickMoveAnimations);
	};

	const animateActorToPosition = (
		actorKey: string,
		actor: ActorTokenDescriptor,
		position: Position,
		durationMs?: number
	) => {
		const actorGroup = actorGroupsRef.current.get(actorKey);
		if (!actorGroup) return;

		const targetActor: ActorTokenDescriptor = {
			...actor,
			position,
		};
		const targetPosition = getActorGroundPosition(targetActor, terrainRef.current);
		targetPositionsRef.current.set(actorKey, targetPosition.clone());
		moveAnimationsRef.current.set(actorKey, {
			group: actorGroup,
			from: actorGroup.position.clone(),
			to: targetPosition,
			startedAt: performance.now(),
			durationMs:
				durationMs ?? getMovementAnimationDuration(actorGroup.position, targetPosition),
		});
		scheduleMoveAnimationTick();
	};

	const getActorRenderTarget = (
		actorKey: string,
		actor: ActorTokenDescriptor,
		currentTerrain: VoxelTerrain
	): THREE.Vector3 => {
		const liveTarget = livePoseTargetsRef.current.get(actorKey);
		if (liveTarget) return liveTarget.clone();
		return getActorGroundPosition(actor, currentTerrain);
	};

	/** Ease `group` from wherever it currently sits to `target`, or snap when it
	 *  is already effectively there. The single implementation of "a token's
	 *  destination changed"; both the visual rebuild and the tracked-actor
	 *  local-pose release go through it. */
	const animateActorGroupTo = (
		actorKey: string,
		group: THREE.Group,
		from: THREE.Vector3,
		target: THREE.Vector3
	) => {
		if (
			from.distanceToSquared(target) <=
			ACTOR_TOKEN_MOVEMENT_ANIMATION.POSITION_EPSILON
		) {
			group.position.copy(target);
			moveAnimationsRef.current.delete(actorKey);
			return;
		}
		moveAnimationsRef.current.set(actorKey, {
			group,
			from: from.clone(),
			to: target,
			startedAt: performance.now(),
			durationMs: getMovementAnimationDuration(from, target),
		});
		scheduleMoveAnimationTick();
	};

	const publishTrackedActorVisual = (
		actorKey: string,
		group: THREE.Group
	) => {
		if (trackedActorKeyRef.current !== actorKey) return;
		const visual: TrackedActorVisual = {
			object: group,
			setLocalPosition: (position) => {
				// Taking the override: the capsule owns this token's transform, so
				// any in-flight click-to-move animation is abandoned.
				if (position) {
					moveAnimationsRef.current.delete(actorKey);
					group.position.copy(position);
					return;
				}

				// Releasing it: hand the token back to its canonical destination,
				// easing rather than snapping so the handover is not a visible jump.
				const descriptor = descriptorsByKeyRef.current.get(actorKey);
				if (!descriptor) return;
				const target = getActorRenderTarget(
					actorKey,
					descriptor,
					terrainRef.current
				);
				targetPositionsRef.current.set(actorKey, target.clone());
				animateActorGroupTo(actorKey, group, group.position, target);
			},
		};
		trackedActorVisualRef.current = visual;
		onTrackedActorVisualChangeRef.current?.(visual);
	};

	const clearTrackedActorVisual = (group?: THREE.Object3D) => {
		const current = trackedActorVisualRef.current;
		if (!current || (group && current.object !== group)) return;
		current.setLocalPosition(null);
		trackedActorVisualRef.current = null;
		onTrackedActorVisualChangeRef.current?.(null);
	};

	// Imperative live-pose subscription. Each pose packet only retargets the
	// affected follower vector and lets the rAF chase do the motion; when a pose
	// disappears (expiry, peer loss), the token eases back to its authoritative
	// position -- unless the sender stalled mid-walk (see
	// ACTOR_LIVE_POSE_HOLD_DISTANCE), in which case it holds. Reads
	// descriptors/terrain through refs so the subscription never needs to be
	// re-established per render.
	useEffect(() => {
		const service = actionService?.actorPoseService;
		if (!service) return;
		// Committed tile as of each follower's latest pose, by actorKey.
		const tileAtLastPose = new Map<string, string>();
		const holdTimers = new Map<string, ReturnType<typeof setTimeout>>();
		const tileKeyOf = (p: ActorTokenDescriptor["position"]) =>
			`${p.terrainId}|${p.x},${p.y},${p.h}`;
		const releaseHold = (actorKey: string) => {
			clearTimeout(holdTimers.get(actorKey));
			holdTimers.delete(actorKey);
		};

		const syncPoseTargets = () => {
			const currentTerrain = terrainRef.current;
			if (!currentTerrain) return;
			const targets = livePoseTargetsRef.current;
			const poses = service.getLiveActorPoses(currentTerrain.Id);
			const seen = new Set<string>();
			for (const [actorKey, descriptor] of descriptorsByKeyRef.current) {
				const pose = poses.get(descriptor.id);
				if (!pose) continue;
				seen.add(actorKey);
				tileAtLastPose.set(actorKey, tileKeyOf(descriptor.position));
				let target = targets.get(actorKey);
				if (!target) {
					target = new THREE.Vector3();
					targets.set(actorKey, target);
					releaseHold(actorKey);
					// The follower takes over from any in-flight ease animation.
					moveAnimationsRef.current.delete(actorKey);
				}
				target.set(pose.position[0], pose.position[1], pose.position[2]);
			}
			for (const actorKey of Array.from(targets.keys())) {
				if (seen.has(actorKey)) continue;
				targets.delete(actorKey);
				const lastTile = tileAtLastPose.get(actorKey);
				tileAtLastPose.delete(actorKey);
				const descriptor = descriptorsByKeyRef.current.get(actorKey);
				const group = actorGroupsRef.current.get(actorKey);
				if (!descriptor) continue;
				const committed = getActorGroundPosition(descriptor, currentTerrain);
				const stalledMidWalk =
					!!group &&
					lastTile === tileKeyOf(descriptor.position) &&
					group.position.distanceTo(committed) > ACTOR_LIVE_POSE_HOLD_DISTANCE;
				if (stalledMidWalk) {
					// A resumed pose picks up from here. Recording the committed tile as
					// this token's target means the descriptor effect only moves it once
					// a NEW commit arrives, not on every unrelated campaign update.
					targetPositionsRef.current.set(actorKey, committed.clone());
					holdTimers.set(
						actorKey,
						setTimeout(() => {
							holdTimers.delete(actorKey);
							if (livePoseTargetsRef.current.has(actorKey)) return;
							const latest = descriptorsByKeyRef.current.get(actorKey);
							if (latest) animateActorToPosition(actorKey, latest, latest.position);
						}, ACTOR_LIVE_POSE_HOLD_MS)
					);
					continue;
				}
				animateActorToPosition(actorKey, descriptor, descriptor.position);
			}
			if (targets.size > 0) {
				scheduleMoveAnimationTick();
			}
		};

		syncPoseTargets();
		const unsubscribe = service.subscribeLiveActorPoses(syncPoseTargets);
		return () => {
			unsubscribe();
			for (const timer of holdTimers.values()) clearTimeout(timer);
		};
	}, [actionService]);

	const clearFlightGuide = () => {
		const guide = flightGuideRef.current;
		if (!guide) return;
		resources.scene.remove(guide);
		disposeObject3D(guide);
		flightGuideRef.current = null;
	};

	const updateFlightGuide = (
		actor: ActorTokenDescriptor,
		position: Position
	) => {
		clearFlightGuide();
		const targetActor: ActorTokenDescriptor = {
			...actor,
			position,
		};
		const currentTerrain = terrainRef.current;
		const targetPosition = getActorGroundPosition(targetActor, currentTerrain);
		const guide = createFlightGuide(targetActor, currentTerrain, targetPosition);
		resources.scene.add(guide);
		flightGuideRef.current = guide;
	};

	const bumpTokenBuildVersion = (actorKey: string): number => {
		const nextVersion = (tokenBuildVersionsRef.current.get(actorKey) ?? 0) + 1;
		tokenBuildVersionsRef.current.set(actorKey, nextVersion);
		return nextVersion;
	};

	const removePickTarget = (pickMesh: THREE.Mesh) => {
		const pickTargets = resources.actorPickTargets;
		const index = pickTargets.indexOf(pickMesh);
		if (index >= 0) {
			pickTargets.splice(index, 1);
		}
	};

	const disposeActorVisual = (
		actorKey: string,
		options: { preservePosition?: boolean } = {}
	) => {
		bumpTokenBuildVersion(actorKey);
		const visual = visualHandlesRef.current.get(actorKey);
		if (!visual) return;

		if (options.preservePosition) {
			previousVisualPositionsRef.current.set(actorKey, visual.group.position.clone());
		} else {
			previousVisualPositionsRef.current.delete(actorKey);
		}

		if (dragStateRef.current?.actorKey === actorKey) {
			dragStateRef.current = null;
			resources.dragState.active = false;
			clearFlightGuide();
		}

		clearTrackedActorVisual(visual.group);

		layerGroupRef.current?.remove(visual.group);
		removePickTarget(visual.pickMesh);
		disposeObject3D(visual.group);
		visual.actorTexture.dispose();
		visual.group.clear();
		selectionHandlesRef.current.delete(actorKey);
		actorGroupsRef.current.delete(actorKey);
		targetPositionsRef.current.delete(actorKey);
		visualHandlesRef.current.delete(actorKey);
		moveAnimationsRef.current.delete(actorKey);
		livePoseTargetsRef.current.delete(actorKey);
		pendingVisualBuildsRef.current.delete(actorKey);
	};

	const createActorVisual = async (actorKey: string, actor: ActorTokenDescriptor) => {
		if (visualHandlesRef.current.has(actorKey)) return;
		if (pendingVisualBuildsRef.current.has(actorKey)) return;
		const layerGroup = layerGroupRef.current;
		const shadowTexture = shadowTextureRef.current;
		if (!layerGroup || !shadowTexture) return;

		const buildVersion = bumpTokenBuildVersion(actorKey);
		pendingVisualBuildsRef.current.set(actorKey, buildVersion);
		const visualSignature = createActorVisualSignature(actor, isDM, performanceMode);
		const texture = await createActorTokenTexture(actor, {
			imageService: imageServiceRef.current,
			performanceMode,
		});
		if (pendingVisualBuildsRef.current.get(actorKey) === buildVersion) {
			pendingVisualBuildsRef.current.delete(actorKey);
		}
		const latestActor = descriptorsByKeyRef.current.get(actorKey);
		const latestSignature = latestActor
			? createActorVisualSignature(latestActor, isDM, performanceMode)
			: null;
		if (
			tokenBuildVersionsRef.current.get(actorKey) !== buildVersion ||
			!latestActor ||
			latestSignature !== visualSignature ||
			visualHandlesRef.current.has(actorKey) ||
			layerGroupRef.current !== layerGroup ||
			shadowTextureRef.current !== shadowTexture
		) {
			texture.dispose();
			return;
		}

		const currentTerrain = terrainRef.current;
		const targetPosition = getActorRenderTarget(actorKey, latestActor, currentTerrain);
		const previousVisualPosition = previousVisualPositionsRef.current.get(actorKey);
		previousVisualPositionsRef.current.delete(actorKey);
		const actorGroup = new THREE.Group();
		actorGroup.position.copy(previousVisualPosition ?? targetPosition);
		setActorUserData(actorGroup, latestActor);

		const supportMode = getActorSupportMode(latestActor, currentTerrain);
		const airborne = supportMode === "airborne";
		const shadow = createShadowMesh(latestActor, currentTerrain, shadowTexture);
		const standeeBottomOffset = getStandeeBottomOffset(latestActor, airborne);
		const support = createSupportGroup(latestActor, airborne);
		const standee = createStandeeMesh(
			texture,
			latestActor,
			resources,
			actorGroup,
			standeeBottomOffset
		);
		const pickMesh = createPickMesh(
			latestActor,
			texture,
			resources,
			actorGroup,
			standeeBottomOffset
		);

		actorGroup.add(shadow, support.group, standee, pickMesh);
		layerGroup.add(actorGroup);
		resources.actorPickTargets.push(pickMesh);

		const handles: SelectionHandles = {
			colors: support.colors,
			haloOpacities: support.haloOpacities,
		};
		selectionHandlesRef.current.set(actorKey, handles);
		actorGroupsRef.current.set(actorKey, actorGroup);
		publishTrackedActorVisual(actorKey, actorGroup);
		targetPositionsRef.current.set(actorKey, targetPosition.clone());
		visualHandlesRef.current.set(actorKey, {
			group: actorGroup,
			shadow,
			supportGroup: support.group,
			standee,
			pickMesh,
			supportMode,
			actor: latestActor,
			actorTexture: texture,
			visualSignature,
		});
		const visual = visualHandlesRef.current.get(actorKey);
		if (visual) applyActorXRay(visual, xRayActorsRef.current);

		if (previousVisualPosition) {
			animateActorGroupTo(
				actorKey,
				actorGroup,
				previousVisualPosition,
				targetPosition
			);
		}

		const currentSelected = selectedActorRef.current;
		const isSelected =
			!!currentSelected &&
			getActorKey(currentSelected.kind, currentSelected.id) === actorKey;
		applySelection(handles, isSelected);
	};

	// Republish whenever the tracked actor changes. React runs the cleanup below
	// before re-running this body, so the previous registration is already
	// released by the time we get here.
	useEffect(() => {
		const actorKey = trackedActor
			? getActorKey(trackedActor.kind, trackedActor.id)
			: null;
		const group = actorKey ? actorGroupsRef.current.get(actorKey) : undefined;
		if (actorKey && group) {
			publishTrackedActorVisual(actorKey, group);
		} else {
			// No actor tracked, or its token has not been built yet -- the visual is
			// published from createActorVisual when it appears.
			onTrackedActorVisualChangeRef.current?.(null);
		}
		return () => clearTrackedActorVisual();
	}, [trackedActor?.kind, trackedActor?.id, onTrackedActorVisualChange]);

	useEffect(() => {
		const group = new THREE.Group();
		// Pick meshes are also published into resources.actorPickTargets so
		// the movement layer can probe "is the cursor over an actor?" and
		// suppress the tile hover behind the actor. The actor layer owns the
		// lifecycle of this shared array.
		resources.actorPickTargets.length = 0;
		const raycaster = new THREE.Raycaster();
		const shadowTexture = createShadowTexture();
		layerGroupRef.current = group;
		shadowTextureRef.current = shadowTexture;
		const handlesByKey = selectionHandlesRef.current;
		const actorGroupsByKey = actorGroupsRef.current;
		const targetPositionsByKey = targetPositionsRef.current;
		const visualHandlesByKey = visualHandlesRef.current;
		tokenBuildVersionsRef.current.clear();
		pendingVisualBuildsRef.current.clear();
		handlesByKey.clear();
		actorGroupsByKey.clear();
		targetPositionsByKey.clear();
		visualHandlesByKey.clear();
		moveAnimationsRef.current.clear();

		resources.scene.add(group);

		// ---------- Actor height drag ----------
		// Terrain clicks own x/z movement. Dragging an actor is only a
		// vertical flight control for the selected, controllable flier.
		// A press/release below the drag threshold remains a selection click.

		const dragRayPointer = new THREE.Vector2();
		const tmpWorldPos = new THREE.Vector3();

		const findActorUnderPointer = (
			event: PointerEvent
		): { actor: ActorTokenDescriptor; key: string } | null => {
			const rect = setRaycasterFromPointer(
				raycaster,
				event,
				resources,
				dragRayPointer
			);

			// Precise pick first: raycast against the (1.25x) pick meshes.
			// Eat hits that are clearly behind terrain.
			const actorHits = raycaster.intersectObjects(resources.actorPickTargets, true);
			// See-through: an actor revealed through the hero-occlusion keyhole is not
			// culled as occluded (orthogonal to the x-ray bypass below).
			const heroSkip = makeHeroOcclusionVoxelSkip(
				terrainIndexRef.current,
				resources.heroOcclusion
			);
			const occlusionHit = raycastTerrainDDA(
				raycaster.ray,
				terrainIndexRef.current,
				heroSkip
			);
			for (const hit of actorHits) {
				if (
					!xRayActorsRef.current &&
					occlusionHit &&
					occlusionHit.distance <
						hit.distance - ACTOR_TOKEN_OCCLUSION.EPSILON
				) {
					continue;
				}
				const { actorId, kind } = hit.object.userData ?? {};
				if (!actorId || !kind) continue;
				const key = getActorKey(kind, actorId);
				const actor = descriptorsByKeyRef.current.get(key);
				if (actor) return { actor, key };
			}

			// Generous fallback: project each actor's pick mesh to screen
			// space and pick the nearest within the proximity radius. This
			// handles small billboards (zoomed out) and fliers floating
			// well above terrain. Occlusion is implicit -- if the cursor
			// were exactly on the token the raycast would already have
			// won, so the proximity branch is for "near, not on" cases.
			let best: {
				key: string;
				actor: ActorTokenDescriptor;
				distance: number;
			} | null = null;
			for (const pickMesh of resources.actorPickTargets) {
				const { actorId, kind } = pickMesh.userData ?? {};
				if (!actorId || !kind) continue;
				const key = getActorKey(kind, actorId);
				const actor = descriptorsByKeyRef.current.get(key);
				if (!actor) continue;
				if (actor.cutout) continue;
				pickMesh.getWorldPosition(tmpWorldPos);
				const ndc = tmpWorldPos.clone().project(resources.camera);
				const sx = ((ndc.x + 1) / 2) * rect.width + rect.left;
				const sy = ((1 - ndc.y) / 2) * rect.height + rect.top;
				const dist = Math.hypot(event.clientX - sx, event.clientY - sy);
				if (
					dist <= ACTOR_TOKEN_DRAG.PROXIMITY_RADIUS_PX &&
					(!best || dist < best.distance)
				) {
					best = { key, actor, distance: dist };
				}
			}
			return best;
		};

		const applyCandidatePosition = (drag: ActorDragState) => {
			const visual = visualHandlesRef.current.get(drag.actorKey);
			const shadowTexture = shadowTextureRef.current;
			const visualActor: ActorTokenDescriptor = {
				...drag.descriptor,
				position: drag.candidatePosition,
			};
			const selectedKey = selectedActorRef.current
				? getActorKey(
						selectedActorRef.current.kind,
						selectedActorRef.current.id
				  )
				: null;
			const currentTerrain = terrainRef.current;
			if (visual && shadowTexture) {
				const nextHandles = refreshSupportVisual(
					visual,
					visualActor,
					currentTerrain,
					shadowTexture,
					drag.actorKey === selectedKey
				);
				if (nextHandles) {
					selectionHandlesRef.current.set(drag.actorKey, nextHandles);
				}
				applyActorXRay(visual, xRayActorsRef.current);
				// Hide the static shadow during drag -- the support visual's
				// own shadow is recomputed at the candidate position each
				// pointermove.
				visual.shadow.visible = false;
			}
			if (drag.descriptor.canFly) {
				updateFlightGuide(visualActor, drag.candidatePosition);
			}
			animateActorToPosition(
				drag.actorKey,
				drag.descriptor,
				drag.candidatePosition,
				ACTOR_TOKEN_DRAG.FOLLOW_ANIMATION_DURATION_MS
			);
		};

		const beginDragIfPastThreshold = (
			drag: ActorDragState,
			event: PointerEvent
		) => {
			if (drag.hasDragged) return;
			if (!drag.canDragHeight) return;
			const dx = event.clientX - drag.startClientX;
			const dy = event.clientY - drag.startClientY;
			if (Math.hypot(dx, dy) < ACTOR_TOKEN_HEIGHT_DRAG.START_THRESHOLD_PX) {
				return;
			}
			drag.hasDragged = true;
			selectedActorRef.current = drag.actor;
			onActorSelectRef.current(drag.actor);
			applySelectionToAll(selectionHandlesRef.current, drag.actor);
			resources.dragState.active = true;
		};

		const handlePointerMove = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (!drag || event.pointerId !== drag.pointerId) return;

			beginDragIfPastThreshold(drag, event);
			if (!drag.hasDragged || !drag.canDragHeight) return;

			const pointerDx = event.clientX - drag.startClientX;
			const pointerDy = event.clientY - drag.startClientY;
			const projectedDelta =
				(pointerDx * drag.projectedUpX + pointerDy * drag.projectedUpY) /
				(drag.pixelsPerHeight * drag.pixelsPerHeight);
			const terrainHeightRange = getActorHeightRange(
				drag.descriptor,
				terrainRef.current,
				terrainIndexRef.current
			);
			// When the player is restricted to their movement range, the ladder is
			// further clamped to the heights actually reachable (by cost) at this
			// column, intersected with the terrain bounds. DMs / unrestricted moves
			// pass no budget range and keep the full terrain span.
			const budgetRange = draggableHeightRangeRef.current;
			const minH = budgetRange
				? Math.max(terrainHeightRange.min, budgetRange.min)
				: terrainHeightRange.min;
			const maxH = budgetRange
				? Math.min(terrainHeightRange.max, budgetRange.max)
				: terrainHeightRange.max;
			const targetH = clampHeight(
				Math.round(drag.startPosition.h + projectedDelta),
				minH,
				Math.max(minH, maxH)
			);

			// Don't let the ladder phase the token into solid terrain. Only accept a
			// height the actor can actually stand at (canStandVoxel -- for a flyer
			// that's open air OR a surface). A non-standable target holds the token
			// at its last valid height, so dragging "skips" solid sections rather
			// than entering them. x/y never change during a height drag, so the
			// candidate column is the actor's own column.
			const canFly = drag.descriptor.canFly ?? false;
			const nextH = canStandVoxel(
				terrainRef.current,
				terrainIndexRef.current,
				drag.candidatePosition.x,
				drag.candidatePosition.y,
				targetH,
				canFly
			)
				? targetH
				: drag.candidatePosition.h;

			if (nextH === drag.candidatePosition.h) return;

			drag.candidatePosition = {
				...drag.startPosition,
				h: nextH,
			};
			applyCandidatePosition(drag);
			event.preventDefault();
			event.stopImmediatePropagation();
		};

		const restoreVisualOnCancel = (drag: ActorDragState) => {
			const visual = visualHandlesRef.current.get(drag.actorKey);
			const shadowTexture = shadowTextureRef.current;
			const selectedKey = selectedActorRef.current
				? getActorKey(
						selectedActorRef.current.kind,
						selectedActorRef.current.id
				  )
				: null;
			const currentTerrain = terrainRef.current;
			if (visual && shadowTexture) {
				const restoredActor: ActorTokenDescriptor = {
					...drag.descriptor,
					position: drag.startPosition,
				};
				const nextHandles = refreshSupportVisual(
					visual,
					restoredActor,
					currentTerrain,
					shadowTexture,
					drag.actorKey === selectedKey
				);
				if (nextHandles) {
					selectionHandlesRef.current.set(drag.actorKey, nextHandles);
				}
				applyActorXRay(visual, xRayActorsRef.current);
				visual.shadow.visible = true;
			}
			animateActorToPosition(
				drag.actorKey,
				drag.descriptor,
				drag.startPosition,
				ACTOR_TOKEN_DRAG.CANCEL_ANIMATION_DURATION_MS
			);
		};

		const finishActorDrag = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (!drag || event.pointerId !== drag.pointerId) return;

			dragStateRef.current = null;
			clearFlightGuide();
			resources.dragState.active = false;

			if (!drag.hasDragged) {
				// Click without crossing the drag threshold -> toggle selection.
				const visual = visualHandlesRef.current.get(drag.actorKey);
				if (visual) visual.shadow.visible = true;
				onActorClickRef.current(drag.actor);
				return;
			}

			if (!drag.canDragHeight) {
				restoreVisualOnCancel(drag);
				return;
			}

			const startSamePosition =
				drag.candidatePosition.x === drag.startPosition.x &&
				drag.candidatePosition.y === drag.startPosition.y &&
				drag.candidatePosition.h === drag.startPosition.h;

			if (startSamePosition) {
				// Drag dragged-then-returned to origin -- treat as no-op.
				restoreVisualOnCancel(drag);
				return;
			}

			// Authoritative standing-rule gate (mirrors the tile-move commit):
			// never commit the actor into a non-standable cell. The live drag
			// already holds at standable heights, but guard the commit too.
			if (
				!canStandVoxel(
					terrainRef.current,
					terrainIndexRef.current,
					drag.candidatePosition.x,
					drag.candidatePosition.y,
					drag.candidatePosition.h,
					drag.descriptor.canFly ?? false
				)
			) {
				restoreVisualOnCancel(drag);
				return;
			}

			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();

			// Commit visually first (so there's no flicker before the
			// post-action descriptor refresh re-applies the same target).
			const visual = visualHandlesRef.current.get(drag.actorKey);
			if (visual) visual.shadow.visible = true;
			onActorDragEndRef.current?.(drag.actor, drag.candidatePosition);
		};

		const cancelActorDrag = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (!drag || event.pointerId !== drag.pointerId) return;
			dragStateRef.current = null;
			clearFlightGuide();
			resources.dragState.active = false;
			restoreVisualOnCancel(drag);
		};

		const handlePointerDown = (event: PointerEvent) => {
			if (interactionModeRef.current !== "world-pointer") return;
			if (event.button !== 0) return;
			if (event.altKey) return;
			// While the map is in item/skill targeting mode, the targeting layer
			// consumes clicks (an actor click resolves a target, not a selection).
			if (targetingStore.request) return;
			const found = findActorUnderPointer(event);
			if (!found) return;

			const { actor: descriptor, key: actorKey } = found;
			const actor: SelectedActor = {
				id: descriptor.id,
				kind: descriptor.kind,
				moveSpeed:
					descriptor.moveSpeed ?? ACTOR_TOKEN_PICK.FALLBACK_MOVE_SPEED,
			};
			const canDragHeight =
				descriptor.canFly &&
				(canControlActorRef.current?.(actor) ?? false);
			const startWorldPosition = getActorGroundPosition(descriptor, terrainRef.current);
			const heightMetrics = getProjectedHeightDragMetrics(
				resources,
				startWorldPosition
			);

			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();

			dragStateRef.current = {
				pointerId: event.pointerId,
				actor,
				actorKey,
				descriptor,
				startClientX: event.clientX,
				startClientY: event.clientY,
				startPosition: { ...descriptor.position },
				candidatePosition: { ...descriptor.position },
				hasDragged: false,
				canDragHeight,
				...heightMetrics,
			};
		};

		resources.domElement.addEventListener("pointerdown", handlePointerDown, true);
		window.addEventListener("pointermove", handlePointerMove, true);
		window.addEventListener("pointerup", finishActorDrag, true);
		window.addEventListener("pointercancel", cancelActorDrag, true);
		return () => {
			resources.domElement.removeEventListener("pointerdown", handlePointerDown, true);
			window.removeEventListener("pointermove", handlePointerMove, true);
			window.removeEventListener("pointerup", finishActorDrag, true);
			window.removeEventListener("pointercancel", cancelActorDrag, true);
			const drag = dragStateRef.current;
			if (drag) {
				const visual = visualHandlesRef.current.get(drag.actorKey);
				if (visual) {
					visual.shadow.visible = true;
				}
			}
			dragStateRef.current = null;
			resources.dragState.active = false;
			clearFlightGuide();
			const previousVisualPositions = previousVisualPositionsRef.current;
			previousVisualPositions.clear();
			for (const [key, visual] of visualHandlesByKey) {
				previousVisualPositions.set(key, visual.group.position.clone());
				bumpTokenBuildVersion(key);
				disposeObject3D(visual.group);
				visual.actorTexture.dispose();
				visual.group.clear();
			}
			resources.scene.remove(group);
			group.clear();
			handlesByKey.clear();
			actorGroupsByKey.clear();
			targetPositionsByKey.clear();
			visualHandlesByKey.clear();
			shadowTextureRef.current = null;
			layerGroupRef.current = null;
			resources.actorPickTargets.length = 0;
			moveAnimationsRef.current.clear();
			pendingVisualBuildsRef.current.clear();
			shadowTexture.dispose();
		};
		// Intentionally NOT including imageService, onActorClick, or
		// selectedActor: those flow through refs so a service or selection
		// change doesn't tear down every token and re-fetch its texture.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [resources]);

	useEffect(() => {
		if (!layerGroupRef.current || !shadowTextureRef.current) {
			return;
		}

		const now = performance.now();
		const liveKeys = new Set(descriptorsByKeyRef.current.keys());
		const selectedKey = selectedActorRef.current
			? getActorKey(selectedActorRef.current.kind, selectedActorRef.current.id)
			: null;
		const shadowTexture = shadowTextureRef.current;

		for (const key of Array.from(visualHandlesRef.current.keys())) {
			if (!liveKeys.has(key)) {
				disposeActorVisual(key);
				lastCellsRef.current.delete(key);
			}
		}

		for (const [key, actor] of descriptorsByKeyRef.current) {
			const fromCell = lastCellsRef.current.get(key);
			lastCellsRef.current.set(key, actor.position);
			const visualSignature = createActorVisualSignature(actor, isDM, performanceMode);
			const visual = visualHandlesRef.current.get(key);
			if (visual && visual.visualSignature !== visualSignature) {
				disposeActorVisual(key, { preservePosition: true });
				void createActorVisual(key, actor);
				continue;
			}

			if (!visual) {
				void createActorVisual(key, actor);
				continue;
			}

			const actorGroup = actorGroupsRef.current.get(key);
			if (!actorGroup) continue;

			if (shadowTexture) {
				const nextHandles = refreshSupportVisual(
					visual,
					actor,
					terrain,
					shadowTexture,
					key === selectedKey
				);
				if (nextHandles) {
					selectionHandlesRef.current.set(key, nextHandles);
				}
				applyActorXRay(visual, xRayActorsRef.current);
			}

			// Live-pose followers are driven by the rAF chase; an authoritative
			// position change must not start a competing ease animation. When the
			// pose disappears, the subscription eases the token to its (then
			// current) authoritative position.
			if (livePoseTargetsRef.current.has(key)) continue;

			const nextTarget = getActorGroundPosition(actor, terrain);
			const currentTarget = targetPositionsRef.current.get(key);
			if (
				currentTarget &&
				currentTarget.distanceToSquared(nextTarget) <=
					ACTOR_TOKEN_MOVEMENT_ANIMATION.POSITION_EPSILON
			) {
				continue;
			}

			targetPositionsRef.current.set(key, nextTarget.clone());
			const animation: ActorMoveAnimation = {
				group: actorGroup,
				from: actorGroup.position.clone(),
				to: nextTarget,
				startedAt: now,
				durationMs: getMovementAnimationDuration(actorGroup.position, nextTarget),
			};
			// Walk the cheapest route the mover saw: every client runs the same
			// pathfinding on the same terrain and settings, so nothing is synced.
			// Out of range (teleport, spawn, DM move past MoveSpeed): slide straight.
			const step = currentTarget && fromCell && fromCell.terrainId === actor.position.terrainId &&
				Math.max(Math.abs(fromCell.x - actor.position.x), Math.abs(fromCell.y - actor.position.y)) <= actor.moveSpeed
				? calculateVoxelMovementRange(terrain, fromCell, actor.moveSpeed, actor.canFly, movementSettings, true).tiles
					.find(t => t.x === actor.position.x && t.y === actor.position.y && t.h === actor.position.h)
				: undefined;
			if (currentTarget && step?.previous) {
				const points = movementWaypoints(getVoxelMovementPath(step), terrain);
				// The remembered tile can lag a pose- or drag-driven target. Only play
				// a route whose endpoints match this change.
				if (points[0].equals(currentTarget) && points[points.length - 1].equals(nextTarget)) {
					const prior = moveAnimationsRef.current.get(key)?.route;
					const remaining = prior ? prior.points.slice(prior.next) : [points[0]];
					const joined = [animation.from, ...remaining, ...points.slice(1)];
					const distances = [0];
					for (let i = 1; i < joined.length; i++) {
						distances.push(distances[i - 1] + joined[i].distanceTo(joined[i - 1]));
					}
					const length = distances[distances.length - 1];
					animation.route = { points: joined, distances, length, next: 1 };
					animation.durationMs = THREE.MathUtils.clamp(length * 145, 180, 2200);
				}
			}
			moveAnimationsRef.current.set(key, animation);
			scheduleMoveAnimationTick();
		}
	}, [characters, entities, cutoutImageIds, terrain, isDM, performanceMode, movementSettings]);

	useEffect(() => {
		return () => {
			if (moveAnimationRafRef.current !== 0) {
				cancelAnimationFrame(moveAnimationRafRef.current);
				moveAnimationRafRef.current = 0;
			}
		};
	}, []);

	useEffect(() => {
		applySelectionToAll(selectionHandlesRef.current, selectedActor);
	}, [selectedActor]);

	return null;
}
