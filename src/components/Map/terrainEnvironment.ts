import * as THREE from "three";
import { DEFAULT_VOXEL_TERRAIN_LIGHTING, type VoxelTerrain } from "../../domains/VoxelTerrain/VoxelTerrain";
import { THREE_D_MAP_LIGHTING } from "./threeDMapConstants";

const LIGHT_DISTANCE_SCALE = 1.65;
const NEUTRAL_SKY_LIGHT = new THREE.Color(THREE_D_MAP_LIGHTING.HEMISPHERE_SKY_COLOR);

export function applyVoxelTerrainSky(
	scene: THREE.Scene,
	fill: THREE.HemisphereLight,
	backgroundColor: string | undefined,
	intensity = DEFAULT_VOXEL_TERRAIN_LIGHTING.Intensity
): void {
	const sky = backgroundColor ? new THREE.Color(backgroundColor) : null;
	scene.background = sky;

	const daylight = THREE.MathUtils.clamp(intensity / DEFAULT_VOXEL_TERRAIN_LIGHTING.Intensity, 0, 1);
	fill.intensity = Math.PI * THREE.MathUtils.lerp(
		THREE_D_MAP_LIGHTING.HEMISPHERE_MIN_INTENSITY_MULTIPLIER,
		THREE_D_MAP_LIGHTING.HEMISPHERE_INTENSITY_MULTIPLIER,
		daylight
	);
	if (sky) {
		// Normalize the sky hue in linear RGB. A small white offset keeps almost-black
		// skies neutral and avoids amplifying tiny channel differences at black.
		fill.color.copy(sky).addScalar(0.004);
		fill.color.multiplyScalar(1 / Math.max(fill.color.r, fill.color.g, fill.color.b));
		// Keep more of the sky's color in dim light. In daylight a gentle cast is enough.
		fill.color.lerp(NEUTRAL_SKY_LIGHT, THREE.MathUtils.lerp(0.2, 0.8, daylight));
	} else {
		fill.color.copy(NEUTRAL_SKY_LIGHT);
	}
}

export function applyVoxelTerrainDirectionalLight(
	dirLight: THREE.DirectionalLight,
	terrain: VoxelTerrain,
	maxSurfaceHeight: number,
	terrainCenterY: number
): void {
	const lighting = terrain.Lighting;
	const rotation = THREE.MathUtils.degToRad(lighting.Rotation);
	const elevation = THREE.MathUtils.degToRad(
		THREE.MathUtils.clamp(lighting.Elevation, 0, 90)
	);
	const terrainMaxExtent = Math.max(
		terrain.Width,
		terrain.Length,
		maxSurfaceHeight
	);
	const distance = Math.max(terrainMaxExtent * LIGHT_DISTANCE_SCALE, 8);
	const horizontalDistance = Math.cos(elevation) * distance;

	dirLight.color.set(lighting.Color);
	dirLight.intensity = Math.PI * Math.max(0, lighting.Intensity);
	dirLight.position.set(
		Math.sin(rotation) * horizontalDistance,
		terrainCenterY + Math.sin(elevation) * distance,
		Math.cos(rotation) * horizontalDistance
	);
	dirLight.target.position.set(0, terrainCenterY, 0);
}
