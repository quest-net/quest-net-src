import { useEffect, useRef } from "react";
import * as THREE from "three";
import { EMPTY_VOXEL_LIGHT } from "../shaders/voxelLightSampling";
import type { ThreeDSceneResources } from "../../Actors3D/actorTokenTypes";
import type { VoxelTerrainGeometryResult } from "./useVoxelTerrainGeometryWorker";
import { createFogVolumeTexture, type FogVolumeTexture } from "../../mapVolumetricFog";
import {
	createMovementHighlightTexture,
	createVoxelAoTexture,
	disposeVoxelAoTexture,
	TERRAIN_MATERIAL_REGISTRY,
	type MovementHighlightTexture,
	type VoxelAoTexture,
} from "../materials";

// ---------------------------------------------------------------------------
// Terrain-mesh builder for the map scene (MapScene's shared terrain).
//
// Builds one mesh per material bucket from the worker geometry and owns their
// lifecycle: the per-bucket material lookup, AO texture, fog-density volume +
// setFogVolume wiring, the movement-highlight 3D texture, animation-callback
// registration, occlusion targets, and disposal. Behaviour is tuned via
// TerrainMeshesOptions:
//   - movementHighlight: paint movement range onto the terrain shader (and own
//     the highlight 3D texture lifecycle).
//   - onReady: fires once after the first build (drives the loading screen).
//   - performanceMode: coarser AO texture.
//
// Adding the next volume/post-processed material means wiring it here once.
// ---------------------------------------------------------------------------

interface TerrainRenderResources {
	meshes: THREE.Mesh[];
	geometries: THREE.BufferGeometry[];
	materials: THREE.Material[];
	voxelAo: VoxelAoTexture;
	fogTexture: FogVolumeTexture | null;
	// null in FP mode -- that view never paints movement range, so the scene's
	// own placeholder texture is left untouched.
	movementHighlight: MovementHighlightTexture | null;
	animationFrameCallbacks: ((timeMs: number) => void)[];
}

function disposeTerrainResources(resources: TerrainRenderResources): void {
	for (const geo of resources.geometries) geo.dispose();
	for (const mat of resources.materials) mat.dispose();
	disposeVoxelAoTexture(resources.voxelAo);
	resources.fogTexture?.texture.dispose();
	resources.movementHighlight?.texture.dispose();
}

export interface TerrainMeshesOptions {
	/** World view paints movement range onto the terrain shader; FP does not. */
	movementHighlight: boolean;
	/** Fired once after meshes are first added (world view drives a loading screen). */
	onReady?: () => void;
	performanceMode?: boolean;
}

export function useTerrainMeshes(
	resources: ThreeDSceneResources | null,
	terrainGeometry: VoxelTerrainGeometryResult | null,
	options: TerrainMeshesOptions
): void {
	const terrainResourcesRef = useRef<TerrainRenderResources | null>(null);
	// Keep the latest options/resources visible to the unmount cleanup without
	// re-running it. Mirrors the resourcesRef pattern the views used before.
	const optionsRef = useRef(options);
	optionsRef.current = options;
	const resourcesRef = useRef<ThreeDSceneResources | null>(null);
	useEffect(() => {
		resourcesRef.current = resources;
	}, [resources]);

	// Unmount-only teardown.
	useEffect(
		() => () => {
			const res = resourcesRef.current;
			if (!res) return;
			const terrain = terrainResourcesRef.current;
			if (terrain) {
				for (const m of terrain.meshes) res.scene.remove(m);
				for (const cb of terrain.animationFrameCallbacks) {
					res.animationCallbacks.delete(cb);
				}
				res.setFogVolume?.(null);
				res.tokenLighting.voxelLightVolumes.value = EMPTY_VOXEL_LIGHT;
				disposeTerrainResources(terrain);
				terrainResourcesRef.current = null;
				res.occlusionTargets.length = 0;
			} else if (optionsRef.current.movementHighlight) {
				// No terrain was ever built: dispose the (1,1,1) placeholder the
				// scene created at init so it does not leak.
				res.movementHighlight.texture.dispose();
			}
		},
		[]
	);

	useEffect(() => {
		if (!resources) return;
		const { movementHighlight: wantHighlight, onReady, performanceMode } =
			optionsRef.current;

		// No geometry: tear down any existing terrain and reset to placeholders.
		if (!terrainGeometry) {
			const old = terrainResourcesRef.current;
			if (!old) return;

			for (const m of old.meshes) resources.scene.remove(m);
			for (const cb of old.animationFrameCallbacks) {
				resources.animationCallbacks.delete(cb);
			}
			resources.setFogVolume?.(null);
			resources.tokenLighting.voxelLightVolumes.value = EMPTY_VOXEL_LIGHT;
			disposeTerrainResources(old);
			terrainResourcesRef.current = null;
			resources.occlusionTargets.length = 0;
			if (wantHighlight) {
				resources.movementHighlight = createMovementHighlightTexture(1, 1, 1);
			}
			resources.requestShadowUpdate();
			return;
		}

		const movementHighlight = wantHighlight
			? createMovementHighlightTexture(
					terrainGeometry.width,
					terrainGeometry.height + 1,
					terrainGeometry.length
			  )
			: null;
		const voxelAo = createVoxelAoTexture(terrainGeometry.occupancy, {
			performanceMode,
		});
		resources.tokenLighting.voxelLightVolumes.value = terrainGeometry.occupancy.light && !performanceMode
			? voxelAo : EMPTY_VOXEL_LIGHT;
		const fogTexture = terrainGeometry.fogVolume
			? createFogVolumeTexture(terrainGeometry.fogVolume)
			: null;
		resources.setFogVolume?.(fogTexture);

		const meshes: THREE.Mesh[] = [];
		const geometries: THREE.BufferGeometry[] = [];
		const materials: THREE.Material[] = [];
		const animationFrameCallbacks: ((timeMs: number) => void)[] = [];

		for (const [bucketKey, geometry] of terrainGeometry.buckets) {
			const factory =
				TERRAIN_MATERIAL_REGISTRY.get(bucketKey) ??
				TERRAIN_MATERIAL_REGISTRY.get("default")!;
			const result = factory({
				performanceMode,
				// Provided (world view) -> overlay enabled; null (FP) -> disabled.
				movementHighlight: movementHighlight ?? undefined,
				voxelAo,
				// Stable scene-lifetime holder; the useHeroOcclusion driver mutates it
				// each frame. Shared by every bucket so one write updates them all.
				heroOcclusion: resources.heroOcclusion,
			});
			if (result.onAnimationFrame) {
				resources.animationCallbacks.add(result.onAnimationFrame);
				animationFrameCallbacks.push(result.onAnimationFrame);
			}
			const mesh = new THREE.Mesh(geometry, result.material);
			mesh.castShadow = result.castShadow;
			mesh.receiveShadow = result.receiveShadow;
			mesh.renderOrder = result.renderOrder ?? 0;
			if (result.customDepthMaterial) {
				mesh.customDepthMaterial = result.customDepthMaterial;
				materials.push(result.customDepthMaterial);
			}
			meshes.push(mesh);
			geometries.push(geometry);
			materials.push(result.material);
		}

		const old = terrainResourcesRef.current;
		if (old) {
			for (const m of old.meshes) resources.scene.remove(m);
			for (const cb of old.animationFrameCallbacks) {
				resources.animationCallbacks.delete(cb);
			}
			disposeTerrainResources(old);
		} else if (wantHighlight) {
			// First real build: dispose the (1,1,1) placeholder from scene init.
			resources.movementHighlight.texture.dispose();
		}

		for (const mesh of meshes) resources.scene.add(mesh);
		resources.occlusionTargets.length = 0;
		for (const mesh of meshes) resources.occlusionTargets.push(mesh);
		if (movementHighlight) resources.movementHighlight = movementHighlight;
		terrainResourcesRef.current = {
			meshes,
			geometries,
			materials,
			voxelAo,
			fogTexture,
			movementHighlight,
			animationFrameCallbacks,
		};
		resources.requestShadowUpdate();
		onReady?.();
	}, [resources, terrainGeometry]);
}
