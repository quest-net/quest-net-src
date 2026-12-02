import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { VoxelTerrain } from "../../../../domains/VoxelTerrain/VoxelTerrain";
import { getVoxelCount } from "../../../../utils/terrain/data/VoxelDataUtils";
import { resolveTerrainVoxels } from "../../../../utils/terrain/data/terrainPayloadStore";
import { getMaxVoxelSurfaceHeight } from "../../../../domains/VoxelTerrain/VoxelTerrainQueries";
import type { ThreeDSceneResources } from "../../Actors3D/actorTokenTypes";
import { CelestialDisc } from "../../CelestialDisc";
import { getShadowCameraBounds } from "../../shadowCameraBounds";
import { THREE_D_MAP_DOF, THREE_D_MAP_LIGHTING } from "../../threeDMapConstants";
import {
	applyVoxelTerrainSky,
	applyVoxelTerrainDirectionalLight,
} from "../../terrainEnvironment";

// ---------------------------------------------------------------------------
// Terrain-environment hook for the map scene (MapScene's shared terrain).
//
// Owns the sky disc and applies the terrain's background, light and shadow bounds.
// Camera framing lives in MapScene.
// ---------------------------------------------------------------------------

export function useTerrainEnvironment(
	resources: ThreeDSceneResources | null,
	terrain: VoxelTerrain | null | undefined,
	terrainSignature: string
): void {
	const terrainLighting = terrain?.Lighting;
	const intensity = terrainLighting?.Intensity;
	const terrainBackgroundColor = terrain?.Background.Color;
	const discRef = useRef<CelestialDisc | null>(null);

	useEffect(() => {
		if (!resources) return;
		const disc = new CelestialDisc();
		resources.scene.add(disc);
		discRef.current = disc;
		return () => {
			disc.dispose();
			discRef.current = null;
		};
	}, [resources]);

	useEffect(() => {
		if (!resources) return;
		applyVoxelTerrainSky(resources.scene, resources.hemisphereLight, terrainBackgroundColor, intensity);
		const fill = resources.hemisphereLight;
		// Neutral daylight corresponds to the colors baked into the illustration.
		resources.tokenLighting.tokenSkyLight.value.copy(fill.color).multiplyScalar(
			fill.intensity / (Math.PI * THREE_D_MAP_LIGHTING.HEMISPHERE_INTENSITY_MULTIPLIER)
		);
	}, [resources, terrainBackgroundColor, intensity]);

	// directional light + shadow camera bounds
	useEffect(() => {
		if (!resources) return;
		const dirLight = resources.directionalLight;
		if (!terrain || getVoxelCount(resolveTerrainVoxels(terrain)) === 0) {
			if (discRef.current) discRef.current.visible = false;
			return;
		}

		const maxSurfaceHeight = getMaxVoxelSurfaceHeight(terrain);
		const terrainCenterY = (maxSurfaceHeight - 1) / 2;
		applyVoxelTerrainDirectionalLight(
			dirLight,
			terrain,
			maxSurfaceHeight,
			terrainCenterY
		);
		discRef.current?.setLight(dirLight);
		const shadowCamera = getShadowCameraBounds(
			terrain.Width,
			terrain.Length,
			maxSurfaceHeight
		);
		dirLight.shadow.camera.left = shadowCamera.left;
		dirLight.shadow.camera.right = shadowCamera.right;
		dirLight.shadow.camera.top = shadowCamera.top;
		dirLight.shadow.camera.bottom = shadowCamera.bottom;
		dirLight.shadow.camera.near = shadowCamera.near;
		dirLight.shadow.camera.far = shadowCamera.far;
		dirLight.shadow.camera.updateProjectionMatrix();
		resources.requestShadowUpdate();

		// Aim the depth-of-field distance blur: keep the terrain center in focus
		// with a sharp band covering the whole playable footprint, so only the
		// far surroundings (and anything else in the distance) blur.
		resources.setDepthOfFieldFocus?.(
			new THREE.Vector3(0, terrainCenterY, 0),
			Math.max(
				THREE_D_MAP_DOF.MIN_FOCUS_RANGE,
				Math.max(terrain.Width, terrain.Length, maxSurfaceHeight) *
					THREE_D_MAP_DOF.FOCUS_RANGE_MULTIPLIER
			)
		);
	}, [
		resources,
		terrain,
		terrainSignature,
		terrainLighting?.Color,
		intensity,
		terrainLighting?.Rotation,
		terrainLighting?.Elevation,
	]);
}
