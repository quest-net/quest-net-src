// node test-kit/run.mjs test-kit/scenarios/celestial-disc.mjs --players 0
import assert from "node:assert/strict";
import path from "node:path";
import { OUT_DIR } from "../kit.mjs";

export default async function celestialDisc({ dm }) {
	const { page } = dm;
	await page.setViewportSize({ width: 1720, height: 960 });
	const hideScene = page.getByTitle("Hide scene").first();
	if (await hideScene.isVisible()) await hideScene.click();

	const forest = await dm.state(c => c.VoxelTerrains.find(t => t.Name === "Forest Clearing")?.Id);
	assert.ok(forest, "Forest Clearing is in the fixture");
	const canvas = page.locator("canvas[data-engine^='three.js']").first();
	await canvas.waitFor();
	await page.waitForFunction(() => window.__qnActorLayer?.groups.size > 0);
	const shoot = async label => {
		// Allow the live environment effect and the composer to present the new frame.
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		return canvas.screenshot({ path: path.join(OUT_DIR, `celestial-${label}.png`) });
	};

	// From the SW of the clearing the low sunset intersects the NE hill.
	const views = [
		{ label: "sunset", color: "#ff994e", intensity: 1.15, rotation: 136, elevation: 6, sky: "#945067" },
		{ label: "midday", color: "#fff4d6", intensity: 1.35, rotation: 148, elevation: 48, sky: "#86bfea" },
		{ label: "night", color: "#95b9ff", intensity: 0.28, rotation: 151, elevation: 20, sky: "#09152b" },
		{ label: "full", color: "#ffd689", intensity: 3, rotation: 128, elevation: 26, sky: "#a57a66" },
	];
	for (const { label, color, intensity, rotation, elevation, sky } of views) {
		await dm.act("terrain:edit", {
			terrainId: forest,
			updates: {
				Lighting: { Color: color, Intensity: intensity, Rotation: rotation, Elevation: elevation },
				Background: { Color: sky },
			},
		});
		const discY = await dm.eval((qn, { rotation, elevation }) => {
			const controller = window.__qnMapController;
			controller.setCameraMode("perspective", true);
			const { controls, perspectiveCamera: camera } = controller.rig;
			camera.position.set(-7, 3.5, 7);
			// Keep some foreground under the disc, even when looking up at midday.
			const azimuth = rotation * Math.PI / 180;
			const polar = (90 - elevation) * Math.PI / 180;
			controls.target.setFromSphericalCoords(14, polar + 13 * Math.PI / 180, azimuth).add(camera.position);
			controls.update();
			// Project the requested light bearing independently of the sky mesh.
			const direction = controls.target.clone().setFromSphericalCoords(1, polar, azimuth);
			camera.updateMatrixWorld();
			return (1 - direction.add(camera.position).project(camera).y) / 2;
		}, { rotation, elevation });
		const shot = await shoot(label);
		const contrast = await page.evaluate(async ({ png, discY }) => {
			const image = new Image();
			image.src = "data:image/png;base64," + png;
			await image.decode();
			const ctx = new OffscreenCanvas(image.width, image.height).getContext("2d");
			ctx.drawImage(image, 0, 0);
			const sample = x => ctx.getImageData(image.width * x, image.height * discY, 1, 1).data;
			const disc = sample(0.5), sky = sample(0.12);
			return Math.max(...[0, 1, 2].map(i => disc[i] - sky[i]));
		}, { png: shot.toString("base64"), discY });
		assert.ok(contrast > 45, `${label}: the disc should be brighter than the sky at the light's bearing`);
	}

	await dm.eval(() => {
		const controller = window.__qnMapController;
		controller.setCameraMode("ortho", true);
		controller.rig.frameOrtho({ width: 24, length: 24, height: 6 });
		controller.rig.orthoCamera.zoom = 0.82;
		controller.rig.orthoCamera.updateProjectionMatrix();
	});
	await shoot("isometric");
	assert.deepEqual(dm.logs.filter(line => /Shader Error|not compiled|pageerror:/i.test(line)), []);
}
