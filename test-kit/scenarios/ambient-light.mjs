// node test-kit/run.mjs test-kit/scenarios/ambient-light.mjs --players 1
import assert from "node:assert/strict";

export default async function ambientLight({ dm, players }) {
	const terrainId = await dm.state(c => c.VoxelTerrains.find(t => t.Name === "Forest Clearing").Id);
	const setEnvironment = async (sky, intensity) => {
		await dm.act("terrain:edit", {
			terrainId,
			updates: {
				Lighting: { Color: "#ffffff", Intensity: intensity, Rotation: 81, Elevation: 21 },
				Background: sky ? { Color: sky } : {},
			},
		});
		return Promise.all([dm, ...players].map(async peer => {
			const result = await peer.page.waitForFunction(({ sky, intensity }) => {
				let scene = window.__qnActorLayer?.groups.values().next().value;
				while (scene?.parent) scene = scene.parent;
				if (!scene?.isScene) return false;
				const sun = scene.children.find(o => o.isDirectionalLight);
				const background = scene.background ? "#" + scene.background.getHexString() : null;
				if (background !== sky || Math.abs(sun.intensity / Math.PI - intensity) > 0.001) return false;
				const fill = scene.children.find(o => o.isHemisphereLight);
				return { strength: fill.intensity, rgb: fill.color.toArray() };
			}, { sky, intensity }, { timeout: 20000 });
			return result.jsonValue();
		}));
	};

	const daylight = await setEnvironment(null, 1.15);
	const night = await setEnvironment("#0a1524", 0.25);
	const warm = await setEnvironment("#24150a", 0.25);
	const dark = await setEnvironment("#000000", 0);
	const restored = await setEnvironment(null, 1.15);
	for (let i = 0; i < daylight.length; i++) {
		assert.ok(dark[i].strength > 0 && dark[i].strength < night[i].strength);
		assert.ok(night[i].strength < daylight[i].strength);
		assert.ok(night[i].rgb[2] > night[i].rgb[0]);
		assert.ok(warm[i].rgb[0] > warm[i].rgb[2]);
		assert.equal(night[i].strength, warm[i].strength);
		assert.deepEqual(dark[i].rgb, [1, 1, 1]);
		assert.deepEqual(restored[i], daylight[i]);
		assert.deepEqual(restored[i].rgb, [1, 1, 1]);
	}
}
