// node test-kit/run.mjs test-kit/scenarios/token-light.mjs --players 0
import assert from "node:assert/strict";

export default async function tokenLight({ dm }) {
	const { page } = dm;
	const forest = await dm.state(c => c.VoxelTerrains.find(t => t.Name === "Forest Clearing").Id);
	const actor = await dm.state(c => c.GameState.Characters.find(a => a.Name === "Beast Tamer"));
	const hideScene = page.getByTitle("Hide scene").first();
	if (await hideScene.isVisible()) await hideScene.click();
	const canvas = page.locator("canvas[data-engine^='three.js']").first();

	const move = async (x, y) => {
		await dm.act("actor:move", { actorId: actor.Id, position: { terrainId: forest, x, y, h: 2 } });
		await page.waitForFunction(({ id, x, y }) => {
			const group = window.__qnActorLayer?.groups.get("character:" + id);
			return group && Math.abs(group.position.x - (x - 11.5)) < 0.001 &&
				Math.abs(group.position.z - (y - 11.5)) < 0.001;
		}, { id: actor.Id, x, y });
	};
	const sampleArtwork = async (azimuth = 0) => {
		await dm.eval((qn, { id, azimuth }) => {
			const c = window.__qnMapController;
			c.setCameraMode("perspective", true);
			const group = window.__qnActorLayer.groups.get("character:" + id);
			const standee = group.children.find(o => o.material?.map?.userData.hasActorArtwork);
			const { controls, perspectiveCamera: camera } = c.rig;
			standee.getWorldPosition(controls.target);
			camera.position.copy(controls.target);
			camera.position.x += 5 * Math.sin(azimuth);
			camera.position.z += 5 * Math.cos(azimuth);
			camera.fov = 25;
			camera.updateProjectionMatrix();
			controls.update();
		}, { id: actor.Id, azimuth });
		await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
		const png = await canvas.screenshot();
		return page.evaluate(async png => {
			const img = new Image();
			img.src = "data:image/png;base64," + png;
			await img.decode();
			const ctx = new OffscreenCanvas(1, 1).getContext("2d");
			ctx.drawImage(img, Math.floor(img.width / 2) - 8, Math.floor(img.height / 2) - 8, 16, 16, 0, 0, 1, 1);
			return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
		}, png.toString("base64"));
	};

	await move(5, 14);
	await dm.act("terrain:edit", { terrainId: forest, updates: {
		Lighting: { Color: "#ffaf7a", Intensity: 0.25, Rotation: 81, Elevation: 21 },
		Background: { Color: "#0a1524" },
	} });
	const unlit = await sampleArtwork();
	await dm.eval(async (qn, id) => {
		const { decodeVoxels, encodeVoxels } = await qn.import("utils/terrain/data/VoxelDataUtils.ts");
		const { resolveTerrainVoxels } = await qn.import("utils/terrain/data/terrainPayloadStore.ts");
		const terrain = qn.campaign.VoxelTerrains.find(t => t.Id === id);
		const voxels = [...decodeVoxels(resolveTerrainVoxels(terrain)), { x: 6, y: 2, z: 14, color: 253 }];
		await qn.actions.executeAndWait("terrain:edit", { terrainId: id, updates: { Voxels: encodeVoxels(voxels) } });
	}, forest);
	await page.waitForFunction(() => !!window.__qnFireLayer?.parent);
	const lit = await sampleArtwork();
	const orbited = await sampleArtwork(-Math.PI / 2);
	await move(5, 6);
	const distant = await sampleArtwork();
	assert.ok(lit[0] > unlit[0] + 12, `fire should warm the token: ${unlit} -> ${lit}`);
	assert.ok(lit.every((v, i) => Math.abs(v - orbited[i]) < 6), `orbit changed its lighting: ${lit} / ${orbited}`);
	assert.ok(distant.every((v, i) => Math.abs(v - unlit[i]) < 6), `moving out of range should restore sky lighting: ${distant} / ${unlit}`);
	assert.deepEqual(dm.logs.filter(line => /Shader Error|not compiled|pageerror:/i.test(line)), []);
}
