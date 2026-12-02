// node test-kit/run.mjs test-kit/scenarios/movement-route.mjs
import assert from "node:assert/strict";

export const options = { players: 1 };

export default async function movementRoute({ dm, players: [player] }) {
	const { id, terrainId } = await dm.state(c => ({
		id: c.GameState.Characters[0].Id,
		terrainId: c.VoxelTerrains.find(t => t.Name === "Forest Clearing").Id,
	}));
	const origin = { terrainId, x: 15, y: 7, h: 2 };
	await dm.act("actor:edit", { actorId: id, updates: { MoveSpeed: 20 } });
	await dm.act("actor:move", { actorId: id, position: origin });
	const peers = [dm, player];
	for (const peer of peers) {
		await peer.page.waitForFunction(id => {
			const group = window.__qnActorLayer?.groups.get("character:" + id);
			return group && group.position.distanceToSquared({ x: 3.5, y: 1.5, z: -4.5 }) < 0.001;
		}, id);
	}
	const hide = player.page.getByTitle("Hide scene").first();
	if (await hide.isVisible()) await hide.click();
	const { start, end, destination } = await player.eval(async (qn, { id, terrainId }) => {
		const terrain = qn.campaign.VoxelTerrains.find(t => t.Id === terrainId);
		const { getVoxelTerrainIndex } = await qn.import("utils/terrain/data/VoxelTerrainIndex.ts");
		const { getActorGroundPosition } = await qn.import("components/Map/Actors3D/actorTokenPlacement.ts");
		const destination = { terrainId, x: 19, y: 4, h: getVoxelTerrainIndex(terrain).allSurfaces.get("19,4")[0] };
		const foot = getActorGroundPosition({ position: destination }, terrain);
		const group = window.__qnActorLayer.groups.get("character:" + id);
		const standee = group.children.find(o => o.material?.map?.userData.hasActorArtwork);
		const eye = standee.getWorldPosition(group.position.clone());
		const controller = window.__qnMapController;
		controller.setCameraMode("ortho", true);
		const { orthoCamera: camera, controls } = controller.rig;
		controls.target.copy(eye).lerp(foot, 0.5);
		camera.position.copy(controls.target);
		camera.position.add(eye.clone().set(12, 28, 15));
		camera.zoom = 2.1;
		camera.updateProjectionMatrix();
		controls.update();
		camera.updateMatrixWorld();
		const r = controls.domElement.getBoundingClientRect();
		const screen = v => {
			v.project(camera);
			return [r.x + (v.x + 1) * r.width / 2, r.y + (1 - v.y) * r.height / 2];
		};
		return { start: screen(eye), end: screen(foot), destination };
	}, { id, terrainId });
	const page = player.page;
	await page.mouse.move(...end);
	await page.waitForTimeout(200);
	if (!(await page.getByTitle("Movement cost").isVisible())) await page.mouse.click(...start);
	await page.mouse.move(...end);
	await page.getByTitle("Movement cost").waitFor({ timeout: 5000 });
	await player.shot("movement-route-preview");

	// Record actual rendered positions, independently of the animation's own timer.
	for (const peer of peers) {
		await peer.eval((qn, id) => {
			const group = window.__qnActorLayer.groups.get("character:" + id);
			window.routeSamples = [];
			const tick = () => {
				window.routeSamples.push(group.position.toArray());
				window.routeFrame = requestAnimationFrame(tick);
			};
			tick();
		}, id);
	}
	await page.mouse.click(...end);
	await dm.waitFor((c, id) => c.GameState.Characters.find(a => a.Id === id).Position.x === 19, { arg: id });
	assert.equal(await page.getByTitle("Movement cost").count(), 0, "preview dismissed on commit");
	for (const peer of peers) {
		await peer.page.waitForFunction(id => {
			const g = window.__qnActorLayer.groups.get("character:" + id);
			return Math.abs(g.position.x - 7.5) < 0.001 && Math.abs(g.position.z + 7.5) < 0.001 &&
				!window.__qnActorLayer.animations.has("character:" + id);
		}, id);
		const { samples, pos } = await peer.eval((qn, id) => {
			cancelAnimationFrame(window.routeFrame);
			const a = qn.campaign.GameState.Characters.find(a => a.Id === id);
			return { samples: window.routeSamples, pos: qn.plain(a.Position) };
		}, id);
		assert.deepEqual(pos, destination);
		assert.ok(samples.some(p => p[1] > 1.6 && p[1] < destination.h - 0.6), "token climbed on screen");
		// The drawn route follows cardinal tile edges; a straight diagonal ease
		// across this hill would leave both coordinates between grid lines.
		assert.ok(samples.every(([x, , z]) => Math.min(
			Math.abs(x + 11.5 - Math.round(x + 11.5)), Math.abs(z + 11.5 - Math.round(z + 11.5))
		) < 0.001), peer.name + " followed the tactical route");
	}
}
