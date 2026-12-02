import { useEffect, useRef } from "react";
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import type { VoxelTerrain } from "../../../domains/VoxelTerrain/VoxelTerrain";
import { getVoxelMovementPath, type VoxelMovementTile } from "../../../domains/VoxelTerrain/VoxelMovementUtilities";
import type { ThreeDSceneResources } from "../Actors3D/actorTokenTypes";
import { THREE_D_MOVEMENT_ROUTE as ROUTE } from "../threeDMapConstants";
import { movementWaypoints } from "./movementPath";

export function MovementPathPreview({ tile, terrain, resources }: {
	tile: VoxelMovementTile;
	terrain: VoxelTerrain;
	resources: ThreeDSceneResources;
}) {
	const label = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const points = movementWaypoints(getVoxelMovementPath(tile), terrain);
		const end = points[points.length - 1];
		const group = new THREE.Group();
		group.name = "Movement route";
		group.position.y = ROUTE.Y_OFFSET;
		const geometry = new LineGeometry();
		geometry.setPositions(points.flatMap(p => p.toArray()));
		const material = new LineMaterial({
			color: ROUTE.COLOR,
			linewidth: ROUTE.LINE_WIDTH_PX,
			dashed: true,
			dashSize: ROUTE.DASH_SIZE,
			gapSize: ROUTE.GAP_SIZE,
			depthWrite: false,
		});
		const line = new Line2(geometry, material);
		line.computeLineDistances();
		line.renderOrder = ROUTE.RENDER_ORDER;
		const dot = new THREE.Mesh(
			new THREE.CircleGeometry(ROUTE.END_DOT_RADIUS, 16),
			new THREE.MeshBasicMaterial({ color: ROUTE.COLOR, side: THREE.DoubleSide, depthWrite: false })
		);
		dot.rotation.x = -Math.PI / 2;
		dot.position.copy(end);
		dot.renderOrder = ROUTE.RENDER_ORDER;
		group.add(line, dot);
		resources.scene.add(group);

		const projected = new THREE.Vector3();
		const placeLabel = () => {
			if (!label.current) return;
			projected.copy(end).project(resources.camera);
			const { clientWidth, clientHeight } = resources.domElement;
			const x = (projected.x + 1) * clientWidth / 2;
			const y = (1 - projected.y) * clientHeight / 2;
			label.current.hidden = Math.abs(projected.z) > 1 || Math.abs(projected.x) > 1 || Math.abs(projected.y) > 1;
			label.current.style.transform = `translate(${x}px, ${y - 10}px) translate(-50%, -100%)`;
		};
		placeLabel();
		resources.animationCallbacks.add(placeLabel);
		return () => {
			resources.animationCallbacks.delete(placeLabel);
			group.removeFromParent();
			geometry.dispose();
			material.dispose();
			dot.geometry.dispose();
			dot.material.dispose();
		};
	}, [tile, terrain, resources]);

	return <div ref={label} title="Movement cost" className="pointer-events-none absolute left-0 top-0 z-20 whitespace-nowrap rounded bg-black/50 px-1.5 text-[11px] leading-4 text-white/85 tabular-nums">
		{Number(tile.cost.toFixed(2))}
	</div>;
}
