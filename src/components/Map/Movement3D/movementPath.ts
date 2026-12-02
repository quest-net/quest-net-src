import type { Vector3 } from "three";
import type { MovementCell } from "../../../domains/Actor/Actor";
import type { VoxelTerrain } from "../../../domains/VoxelTerrain/VoxelTerrain";
import { getActorGroundPosition } from "../Actors3D/actorTokenPlacement";

/** Shared by the preview and playback, including fractional voxel footing. */
export function movementWaypoints(path: readonly MovementCell[], terrain: VoxelTerrain): Vector3[] {
	const points: Vector3[] = [];
	for (const cell of path) {
		const next = getActorGroundPosition({ position: { ...cell, terrainId: terrain.Id } }, terrain);
		const last = points[points.length - 1];
		if (last && last.y !== next.y && (last.x !== next.x || last.z !== next.z)) {
			// Rise on the low side of a ledge; cross the lip before dropping.
			const lip = last.clone().lerp(next, next.y > last.y ? 0.35 : 0.65);
			points.push(lip.clone().setY(last.y), lip.setY(next.y));
		}
		points.push(next);
	}
	return points;
}
