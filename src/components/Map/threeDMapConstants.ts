import { HERO_OCCLUSION_RADIUS_SETTING } from "../../domains/AppSetting/AppSetting";
import type { FollowConfig } from "../../utils/camera/CameraRig";

export const THREE_D_MAP_RENDERER = {
	MAX_PIXEL_RATIO: 1.5,
	PERFORMANCE_MAX_PIXEL_RATIO: 0.85,
	CAMERA_NEAR: 0.1,
	// Orthographic cameras have no foreshortening, so the near plane is a flat
	// slice sitting this far in front of the camera. A positive value knife-cuts
	// terrain when the camera orbits close; a negative near puts the clip plane
	// behind the camera so nothing in front ever clips (same trick the terrain
	// editor uses). Symmetric with FAR for a uniform linear-depth slab.
	ORTHO_CAMERA_NEAR: -2000,
	CAMERA_FAR: 2000,
} as const;

export const THREE_D_MAP_CAMERA = {
	FRAMING_MULTIPLIER: 0.85,
	DISTANCE_MULTIPLIER: 2.5,
	PERSPECTIVE_FOV: 75,
	// Perspective/freecam initial distance from target, as a multiple of halfSize.
	// ~1/tan(FOV/2) so the terrain fills the viewport vertically at startup.
	PERSPECTIVE_DISTANCE_MULTIPLIER: 1.3,
} as const;

export const THREE_D_MAP_FREECAM = {
	MOVE_SPEED: 10,
} as const;

export const THREE_D_MAP_LIGHTING = {
	HEMISPHERE_SKY_COLOR: 0xffffff,
	HEMISPHERE_GROUND_COLOR: 0x8899aa,
	HEMISPHERE_MIN_INTENSITY_MULTIPLIER: 0.24,
	HEMISPHERE_INTENSITY_MULTIPLIER: 0.6,
	DIRECTIONAL_COLOR: 0xffffff,
	DIRECTIONAL_INTENSITY_MULTIPLIER: 1.15,
	DIRECTIONAL_POSITION_X_SCALE: -0.65,
	DIRECTIONAL_POSITION_Y_SCALE: 1.25,
	DIRECTIONAL_POSITION_Z_SCALE: 0.8,
} as const;

export const THREE_D_MAP_SHADOW = {
	MIN_CAMERA_HALF_SIZE: 4,
	CAMERA_HALF_SIZE_PADDING: 2,
	MIN_CAMERA_DEPTH: 40,
	CAMERA_DEPTH_EXTENT_MULTIPLIER: 3,
	CAMERA_DEPTH_ELEVATION_MULTIPLIER: 3,
	CAMERA_DEPTH_PADDING: 10,
	CAMERA_NEAR: 0.5,
	MAP_SIZE: 4096,
	PERFORMANCE_MAP_SIZE: 1024,
	BIAS: 0.000,
	NORMAL_BIAS: 0.01,
} as const;

export const THREE_D_SURROUNDINGS = {
	// Outer half-extent of the decorative surroundings ring, as a multiple of
	// the terrain's larger horizontal dimension.
	EXTENT_MULTIPLIER: 8,
	// Minimum outer half-extent in world units, so tiny terrains still get a
	// horizon-filling plane.
	MIN_EXTENT: 96,
	// Outward offset of the skirt so it never z-fights the terrain's side faces
	// at the footprint boundary.
	SKIRT_EPSILON: 0.002,
	// Width (world units) of the tessellated "detail band" around the terrain
	// footprint when the surroundings material deforms its surface (water
	// ripples, cloud puffs). Vertex displacement needs real vertices; beyond
	// the band the plane stays mega-quads with zero deform strength.
	DETAIL_MARGIN: 24,
	// Tessellation cell size (world units) inside the detail band and the
	// interior fill. Cuts are aligned to the global integer grid so vertices
	// on shared rectangle borders coincide exactly (no cracks under
	// displacement).
	DETAIL_CELL_SIZE: 1,
} as const;

export const THREE_D_MAP_CONTROLS = {
	DAMPING_FACTOR: 0.05,
	MIN_ZOOM: 0.2,
	// Max orthographic magnification (zoom-in limit). Higher = can zoom in closer.
	MAX_ZOOM: 20,
	MIN_PAN_LIMIT_RADIUS: 4,
	PAN_LIMIT_ELEVATION_SCALE: 0.5,
	PAN_LIMIT_PADDING: 2,
	// Perspective-mode dolly clamp, as multiples of the entry framing distance.
	// minZoom/maxZoom above only bound the ortho camera; these bound how far the
	// perspective camera can dolly in/out.
	PERSPECTIVE_MIN_DISTANCE_MULTIPLIER: 0.12,
	PERSPECTIVE_MAX_DISTANCE_MULTIPLIER: 4,
	// Adaptive orbit sensitivity, applied to BOTH orbit cameras: rotateSpeed
	// ramps from MIN (fully zoomed in) to MAX (at/beyond the default framing) so
	// rotation stays controllable up close instead of twitchy.
	ADAPTIVE_ROTATE_MIN_SPEED: 0.25,
	ADAPTIVE_ROTATE_MAX_SPEED: 1,
} as const;

export const THREE_D_TERRAIN_MATERIAL = {
	ROUGHNESS: 0.85,
	METALNESS: 0,
} as const;

export const THREE_D_MAP_BLOOM = {
	INTENSITY: 0.72,
	LUMINANCE_THRESHOLD: 1.05,
	LUMINANCE_SMOOTHING: 0.12,
	RADIUS: 0.45,
	LEVELS: 5,
	MULTISAMPLING: 4,
	PERFORMANCE_INTENSITY: 0.5,
	PERFORMANCE_LUMINANCE_THRESHOLD: 1.15,
	PERFORMANCE_LUMINANCE_SMOOTHING: 0.08,
	PERFORMANCE_RADIUS: 0.25,
	PERFORMANCE_LEVELS: 2,
	PERFORMANCE_MULTISAMPLING: 0,
} as const;

export const THREE_D_MAP_DOF = {
	// World-space half-width of the sharp band around the focus point (the
	// terrain center). Blur ramps up linearly beyond it. The actual range is
	// max(MIN_FOCUS_RANGE, largest terrain dimension * FOCUS_RANGE_MULTIPLIER)
	// so the playable area always stays in focus and only the distance blurs.
	FOCUS_RANGE_MULTIPLIER: 1.5,
	MIN_FOCUS_RANGE: 48,
	// Bokeh blur kernel scale; raise for a stronger distance blur.
	BOKEH_SCALE: 2.0,
	// CoC/bokeh buffers render at this fraction of full resolution.
	RESOLUTION_SCALE: 0.75,
	// Focus range used before the scene supplies real terrain extents. Huge on
	// purpose: it keeps the circle of confusion ~0 everywhere so an unfocused
	// scene (no terrain yet) renders sharp instead of fully blurred.
	UNFOCUSED_RANGE: 1e6,
} as const;

export const THREE_D_MOVEMENT_HIGHLIGHT = {
	FULL_RANGE_COLOR: 0xfa4398,
	REMAINING_RANGE_COLOR: 0x06b6d4,
	HOVER_COLOR: 0x2563eb,
	FULL_RANGE_OPACITY: 0.38,
	REMAINING_RANGE_OPACITY: 0.44,
	HOVER_OPACITY: 0.42,
	TILE_SIZE: 0.92,
	Y_OFFSET: 0.018,
	RENDER_ORDER: 80,
	HOVER_RENDER_ORDER: 82,
} as const;

// Hover route preview (Movement3D/MovementPathPreview.tsx). Lengths in tiles.
// Opaque dashes on purpose: a translucent Line2 doubles its alpha at every joint.
export const THREE_D_MOVEMENT_ROUTE = {
	COLOR: 0xe2e8f0,
	LINE_WIDTH_PX: 2,
	DASH_SIZE: 0.16,
	GAP_SIZE: 0.12,
	END_DOT_RADIUS: 0.07,
	Y_OFFSET: 0.06,
	RENDER_ORDER: 84,
} as const;

export const THREE_D_HERO_OCCLUSION = {
	// World-space radius (in tactical units, ~1 = one tile) of the sightline cone
	// at the focused actor. Fragments within this radius of the camera->actor axis
	// AND in front of the actor are dither-discarded, opening a "keyhole" onto the
	// actor.
	RADIUS: HERO_OCCLUSION_RADIUS_SETTING.DEFAULT,
	// How much wider the cone is near the camera than at the actor. 1 = a straight
	// cylinder; >1 flares toward the camera so a wall right in front of the lens is
	// cut generously while the hole stays tight around the actor. Iso only:
	// perspective uses a straight cylinder (see useHeroOcclusion).
	CONE_SCALE: 2.6,
	// Width (world units) of the dithered fade band just outside the solid cone
	// radius, so the cutout edge dissolves instead of hard-cutting.
	FEATHER: 0.7,
	// Do not cut geometry within this distance of the actor along the sightline, so
	// the actor's own tile / immediate surroundings are never carved away.
	ACTOR_MARGIN: 0.6,
	// Vertical offset (world units) added to the actor's ground position so the
	// cone aims at the torso rather than the feet.
	TORSO_OFFSET_Y: 0.9,
	// Vertical slack (world units) kept between the height cut plane and the actor
	// itself: cutting downward from above, the plane sits this far ABOVE the feet so
	// the floor the actor stands on is never carved; cutting upward from below, this
	// far BELOW the head so the ceiling directly overhead survives.
	CUT_PLANE_EPSILON: 0.15,
} as const;

// Once upward aim would pull the Follow camera below this height above the
// actor's GROUND position, it stops descending. Slightly above zero tracks the
// top of the token base and avoids seating the camera inside the terrain.
const FOLLOW_UPWARD_CAMERA_FLOOR_HEIGHT_Y = 0.1;

// Actor-anchored third-person camera. Every distance here is ACTOR-scaled
// (1 world unit = 1 tactical tile), deliberately NOT derived from terrain
// extents the way perspective/freecam framing is -- that is the whole point of
// the mode. Perspective mode's terrain-derived framing puts you ~50 units back
// on a 64x64 terrain, which is why it reads as a distorted overview rather than
// a camera that follows your character.
export const THREE_D_MAP_FOLLOW_CAMERA = {
	// Narrower than PERSPECTIVE_FOV (75). Follow sits close behind the actor,
	// where a wide lens exaggerates every orbit swing. The perspective camera is
	// SHARED across perspective/freecam/follow, so CameraRig applies this on
	// follow entry and restores PERSPECTIVE_FOV on leaving.
	FOV: 58,
	// Orbit distance on entry, and the absolute dolly clamp. MIN is an
	// over-the-shoulder framing rather than a true eye position -- the perspective
	// near plane is 0.1 (THREE_D_MAP_RENDERER.CAMERA_NEAR), so the limit is taste,
	// not clipping; going much tighter just reinvents first person.
	INITIAL_DISTANCE: 5,
	MIN_DISTANCE: 1.2,
	MAX_DISTANCE: 30,
	// Height above the actor's ground position for the Follow orbit anchor. This
	// IS the hero-occlusion torso offset, not merely equal to it: sharing the one
	// value keeps the orbit pivot and the occlusion cone apex at the same point,
	// so the sightline keyhole stays centred in the viewport instead of drifting.
	ANCHOR_HEIGHT_Y: THREE_D_HERO_OCCLUSION.TORSO_OFFSET_Y,
	// The camera floor, expressed relative to the anchor because that is the
	// frame CameraRig positions in. Negative: the floor sits below the torso.
	UPWARD_CAMERA_FLOOR_OFFSET_FROM_ANCHOR:
		FOLLOW_UPWARD_CAMERA_FLOOR_HEIGHT_Y - THREE_D_HERO_OCCLUSION.TORSO_OFFSET_Y,
	// Follow matches First Person's near-vertical pitch range. When aim rises far
	// enough, CameraRig floors the camera at the offset above and shortens the
	// horizontal boom instead of pushing the camera into the terrain.
	MIN_POLAR_ANGLE: 0.08,
	MAX_POLAR_ANGLE: Math.PI - 0.08,
} as const;

/** The Follow block every CameraRig is built with. CameraRigConfig requires it,
 *  so consumers that never offer Follow (the voxel terrain editor, which has no
 *  actors to anchor to) share this one rather than inventing a second set of
 *  numbers that would silently drift from the map's. */
export const MAP_FOLLOW_RIG_CONFIG: FollowConfig = {
	fov: THREE_D_MAP_FOLLOW_CAMERA.FOV,
	initialDistance: THREE_D_MAP_FOLLOW_CAMERA.INITIAL_DISTANCE,
	minDistance: THREE_D_MAP_FOLLOW_CAMERA.MIN_DISTANCE,
	maxDistance: THREE_D_MAP_FOLLOW_CAMERA.MAX_DISTANCE,
	minPolarAngle: THREE_D_MAP_FOLLOW_CAMERA.MIN_POLAR_ANGLE,
	maxPolarAngle: THREE_D_MAP_FOLLOW_CAMERA.MAX_POLAR_ANGLE,
	upwardCameraFloorOffsetFromAnchor:
		THREE_D_MAP_FOLLOW_CAMERA.UPWARD_CAMERA_FLOOR_OFFSET_FROM_ANCHOR,
};

export const THREE_D_STICKER_TEXTURE = {
	SIZE: 256,
	FONT_SIZE: 142,
	BACKDROP_RADIUS: 88,
	BACKDROP_INNER_COLOR: "rgba(15, 23, 42, 0.36)",
	BACKDROP_OUTER_COLOR: "rgba(15, 23, 42, 0)",
	SHADOW_COLOR: "rgba(0, 0, 0, 0.78)",
	SHADOW_BLUR: 16,
	SHADOW_OFFSET_Y: 5,
	FONT_FAMILY: "\"Segoe UI Emoji\", \"Apple Color Emoji\", \"Noto Color Emoji\", sans-serif",
} as const;

export const THREE_D_STICKER_PLACEMENT = {
	BASE_Y_GAP: 0.24,
	WORLD_SIZE_MULTIPLIER: 0.72,
	MIN_WORLD_SIZE: 0.52,
	MAX_WORLD_SIZE: 1.05,
	RENDER_ORDER: 160,
	BOB_HEIGHT: 0.045,
	BOB_SPEED: 4.2,
	POP_DURATION_MS: 180,
	POP_START_SCALE: 0.72,
} as const;

/** "-28 Health" numbers that float above a token when its stats change (screen px). */
export const THREE_D_STAT_FLOATER = {
	DURATION_MS: 1700,
	RISE_PX: 20,
	/** Fraction of the lifetime held at full opacity before fading out. */
	FADE_HOLD_PROGRESS: 0.55,
	/** Gap between the top of the token and the newest floater. */
	BASE_GAP_PX: 6,
	/** Row height when several floaters stack on one token. */
	LINE_HEIGHT_PX: 17,
	TEXT_SHADOW: "0 0 2px rgb(0 0 0 / 0.95), 0 1px 3px rgb(0 0 0 / 0.8)",
	GAIN_COLOR: "#bbf7d0",
	LOSS_COLOR: "#fecaca",
} as const;

export const THREE_D_PING_MARKER = {
	COLOR: 0x22d3ee,
	ARROW_FILL: "#67e8f9",
	ARROW_STROKE: "#0e7490",
	TILE_Y_OFFSET: 0.018,
	ARROW_BASE_Y_OFFSET: 0.60,
	ARROW_BOUNCE_HEIGHT: 0.16,
	ARROW_BOUNCE_PERIOD_MS: 600,
	PULSE_PERIOD_MS: 700,
	PULSE_SCALE_MULTIPLIER: 0.25,
	FADE_HOLD_PROGRESS: 0.6,
	FILL_OPACITY: 0.18,
	OUTLINE_OPACITY: 0.85,
	OUTLINE_WIDTH: 0.08,
	RENDER_ORDER: 170,
	ARROW_TEXTURE_SIZE: 192,
	ARROW_FONT_SIZE: 136,
	ARROW_FONT_WEIGHT: 800,
	ARROW_FONT_FAMILY: "Inter, system-ui, sans-serif",
	ARROW_LINE_WIDTH: 12,
	ARROW_TEXT: "🡇",
	ARROW_TEXT_Y_OFFSET: 4,
	ARROW_WORLD_SIZE: 0.72,
} as const;

export const THREE_D_PING_INPUT = {
	CLICK_DRAG_THRESHOLD_PX: 5,
} as const;

// Item/skill use effect (UseFx3D/ThreeDUseFxLayer.tsx), driven by use log entries.
// Times are ms from when this peer first sees the entry; sizes are in tiles.
export const THREE_D_USE_FX = {
	/** Entries older than this (by their DM timestamp) never play, e.g. on join. */
	FRESH_WINDOW_MS: 4000,
	/** Whole effect lifetime; must cover the latest-ending part below. */
	DURATION_MS: 2000,
	/** Item uses (and skills with no visible user); skills use the token colour. */
	ITEM_COLOR: 0xe6e2d8,
	TILE_Y_OFFSET: 0.02,
	RENDER_ORDER: 172,
	// Ring at the user (and the pale ring at the target).
	RING_MS: 900,
	RING_START_RADIUS: 0.25,
	RING_END_RADIUS: 0.75,
	RING_WIDTH: 0.06,
	RING_OPACITY: 0.8,
	TARGET_RING_OPACITY: 0.55,
	/** How far the target ring's colour is lerped towards white. */
	TARGET_RING_PALE: 0.55,
	// Dotted arc from user to target.
	ARC_MS: 1100,
	ARC_OPACITY: 0.7,
	/** Screen width of the dashed arc (Line2), a touch over the movement route's 2px. */
	ARC_WIDTH_PX: 2.5,
	ARC_SEGMENTS: 32,
	ARC_START_Y: 0.5,
	ARC_END_Y: 0.5,
	ARC_APEX_BASE: 0.6,
	ARC_APEX_PER_TILE: 0.18,
	ARC_DASH_SIZE: 0.14,
	ARC_GAP_SIZE: 0.12,
	TRAVEL_MS: 450,
	DOT_RADIUS: 0.06,
	// Flash on the target when the dot lands.
	FLASH_MS: 280,
	FLASH_RADIUS: 0.45,
	FLASH_OPACITY: 0.45,
	// Roll total rising above the user (self use) or the target.
	NUMBER_MS: 1300,
	NUMBER_BASE_Y: 1.35,
	NUMBER_RISE: 0.45,
	NUMBER_WORLD_HEIGHT: 0.36,
	NUMBER_TEXTURE_HEIGHT: 96,
	NUMBER_FONT: "800 64px Inter, system-ui, sans-serif",
	NUMBER_FILL: "#ffffff",
	NUMBER_STROKE: "#111827",
	NUMBER_LINE_WIDTH: 10,
	NUMBER_FADE_HOLD_PROGRESS: 0.55,
} as const;

// Fire layer (Fire3D/ThreeDFireLayer.tsx). Sizes are in voxels unless noted.
export const THREE_D_FIRE = {
	/** Flame width as a multiple of the voxel edge (overlap hides gaps). */
	WIDTH: 1.9,
	/** Extra flame height above the painted run, in voxels. */
	OVERSHOOT: 0.9,
	/** Flame base sinks this far (in voxels) into what it stands on. */
	SINK: 0.2,
	/** Contact glow diameter, in voxels. */
	GLOW_SIZE: 3.2,
	/** Embers per flame, and how high they rise above the flame top (voxels). */
	EMBERS_PER_FLAME: 3,
	EMBER_RISE: 2.5,
	/** Point lights: fixed pool size (a changing count recompiles every shader). */
	LIGHT_COUNT: 8,
	/** Light cluster cell edge, in tactical tiles. */
	LIGHT_CELL_TILES: 3,
	LIGHT_COLOR: 0xff8a3a,
	LIGHT_INTENSITY: 12,
	LIGHT_DISTANCE: 8,
	LIGHT_DECAY: 1.4,
	/**
	 * Fire writes no depth, so it must draw AFTER actor tokens (which write
	 * depth); otherwise a token behind a flame is painted over it. Above
	 * ACTOR_TOKEN_RENDER_ORDER.PICK (102), below X_RAY (110) so x-ray tokens stay on top.
	 */
	RENDER_ORDER: 105,
} as const;

// Sky disc (CelestialDisc.ts), drawn where the terrain light comes from.
// "Strength" is the terrain Lighting.Intensity.
export const THREE_D_SKY_DISC = {
	/** Disc radius in degrees: BASE + PER_SQRT_STRENGTH * sqrt(strength), capped at MAX. */
	RADIUS_BASE_DEG: 2,
	RADIUS_PER_SQRT_STRENGTH_DEG: 6,
	RADIUS_MAX_DEG: 25,
	/** Halo opacity per unit of strength, at the disc edge. */
	HALO_OPACITY: 0.22,
	/** Brightness floor added to strength, so a dim light still shows a visible disc. */
	BRIGHTNESS_FLOOR: 0.45,
	/** Extra brightness at the disc centre over its rim. */
	LIMB_BRIGHTENING: 0.55,
} as const;
