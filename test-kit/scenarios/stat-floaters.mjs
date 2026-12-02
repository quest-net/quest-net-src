// Stat-change floaters: "-7 Health" rises over a token on every peer when its
// stats change (DM edit, status script, long rest), but not for a full-state
// resync or an actor the player can't see. Screenshots in test-kit/out/.
//   node test-kit/run.mjs test-kit/scenarios/stat-floaters.mjs
import assert from "node:assert/strict";

export const options = { players: 1 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function statFloaters({ dm, players: [player] }) {
	const peers = [dm, player];
	const ids = await dm.state((c) => {
		const forest = c.VoxelTerrains.find((t) => t.Name === "Forest Clearing").Id;
		const goblins = c.GameState.Entities.filter((e) => e.Name.startsWith("Goblin") && e.Position.terrainId === forest);
		return {
			goblinA: goblins[0].Id,
			goblinB: goblins[1].Id,
			aria: c.GameState.Characters.find((a) => a.Name === "Aria").Id,
			borin: c.GameState.Characters.find((a) => a.Name === "Borin").Id,
			poisoned: c.StatusTemplates.find((s) => s.Name === "Poisoned").Id,
		};
	});
	const setStats = async (actorId, values) => {
		const stats = await dm.eval((qn, id) => qn.plain(qn.campaign.GameState.Characters.concat(qn.campaign.GameState.Entities).find((a) => a.Id === id).Stats), actorId);
		await dm.act("actor:edit", {
			actorId,
			updates: { Stats: stats.map((s) => (s.Id in values ? { ...s, Current: values[s.Id] } : s)) },
		});
	};

	for (const peer of peers) {
		assert.equal(await peer.page.locator("[data-stat-floater]").count(), 0, `${peer.name}: no floaters from loading`);
		const hide = peer.page.getByTitle("Hide scene").first();
		if (await hide.isVisible().catch(() => false)) await hide.click();
		// Frame goblin A close up, and record every floater text drawn on screen.
		await peer.eval((qn, id) => {
			const group = window.__qnActorLayer.groups.get("entity:" + id);
			const controller = window.__qnMapController;
			controller.setCameraMode("ortho", true);
			const { orthoCamera: camera, controls } = controller.rig;
			controls.target.copy(group.position);
			camera.position.copy(group.position).add(group.position.clone().set(12, 28, 15));
			camera.zoom = 2.4;
			camera.updateProjectionMatrix();
			controls.update();
			window.__floatersSeen = [];
			const tick = () => {
				for (const el of document.querySelectorAll("[data-stat-floater]")) {
					if (el.hidden) continue;
					const entry = `${el.dataset.statFloater}|${el.textContent}`;
					if (!window.__floatersSeen.includes(entry)) window.__floatersSeen.push(entry);
				}
				requestAnimationFrame(tick);
			};
			tick();
		}, ids.goblinA);
	}
	const seen = (peer) => peer.eval(() => window.__floatersSeen.splice(0));
	const waitShown = (peer, actorId, text) =>
		peer.page.waitForFunction(
			([id, text]) => window.__floatersSeen.includes(`${id}|${text}`),
			[actorId, text],
			{ timeout: 5000 }
		).catch(async () => assert.fail(`${peer.name} never showed "${text}" (saw ${JSON.stringify(await seen(peer))})`));

	// --- DM edits a goblin's Health: every peer floats "-7 Health" over it --------
	await setStats(ids.goblinA, { health: 43 });
	for (const peer of peers) {
		await waitShown(peer, ids.goblinA, "−7 Health");
		console.log("screenshot:", await peer.shot("stat-floaters-edit"));
	}
	await sleep(1900);
	for (const peer of peers) await seen(peer);

	// --- Two quick edits combine; two stats at once stack ------------------------
	await setStats(ids.goblinA, { health: 40 });
	await setStats(ids.goblinA, { health: 36, mana: 25 });
	for (const peer of peers) {
		await waitShown(peer, ids.goblinA, "−7 Health");
		await waitShown(peer, ids.goblinA, "+5 Mana");
		const rows = await peer.page.locator(`[data-stat-floater="${ids.goblinA}"]`).count();
		assert.equal(rows, 2, `${peer.name}: one row per stat`);
		console.log("screenshot:", await peer.shot("stat-floaters-stacked"));
	}
	await sleep(1900);

	// --- Script-driven: Poisoned's round tick changes Health --------------------
	await dm.act("status:give", { statusIds: [ids.poisoned], actorIds: [ids.goblinA], count: 1 });
	await dm.act("combat:start", { startingSide: "party" });
	await sleep(300);
	for (const peer of peers) await seen(peer);
	const goblinHp = () => dm.eval((qn, id) => qn.campaign.GameState.Entities.find((e) => e.Id === id).Stats[0].Current, ids.goblinA);
	const hpBefore = await goblinHp();
	await dm.act("combat:incrementRound", {});
	const hpAfter = await goblinHp();
	assert.ok(hpAfter < hpBefore, `the poison script changed Health (${hpBefore} -> ${hpAfter})`);
	for (const peer of peers) {
		await waitShown(peer, ids.goblinA, `−${hpBefore - hpAfter} Health`);
		console.log("screenshot:", await peer.shot("stat-floaters-script"));
	}
	await dm.act("combat:end", {});
	await sleep(1900);
	for (const peer of peers) await seen(peer);

	// --- A hidden actor: the DM sees its floater, the player doesn't ------------
	await dm.act("actor:edit", { actorId: ids.goblinB, updates: { Hidden: true } });
	await player.waitFor((c, id) => c.GameState.Entities.find((e) => e.Id === id).Hidden === true, { arg: ids.goblinB });
	await setStats(ids.goblinB, { health: 30 });
	await waitShown(dm, ids.goblinB, "−20 Health");
	await player.waitFor((c, id) => c.GameState.Entities.find((e) => e.Id === id).Stats[0].Current === 30, { arg: ids.goblinB });
	await sleep(400);
	assert.ok(!(await seen(player)).some((e) => e.startsWith(ids.goblinB)), "player saw no floater for the hidden goblin");
	await dm.act("actor:edit", { actorId: ids.goblinB, updates: { Hidden: false } });
	await sleep(1900);

	// --- A full-state resync that corrects a stat shows nothing ------------------
	await player.eval((qn, id) => { qn.campaign.GameState.Entities.find((e) => e.Id === id).Stats[0].Current = 1; }, ids.goblinA);
	await sleep(1900);
	await seen(player);
	await player.eval((qn) => qn.actions.execute("log:create", {
		action: "/REQUEST_FULL_SYNC", category: "system", level: "verbose", visibility: ["dm"],
	}));
	await player.waitFor((c, a) => c.GameState.Entities.find((e) => e.Id === a.id).Stats[0].Current === a.hp, { arg: { id: ids.goblinA, hp: hpAfter } });
	await sleep(400);
	assert.deepEqual(await seen(player), [], "the resync floated nothing");
	// ...and the next real change after it still shows.
	await setStats(ids.goblinA, { health: hpAfter - 2 });
	await waitShown(player, ids.goblinA, "−2 Health");

	// --- Long rest: every restored stat floats, stacked per character -----------
	await setStats(ids.aria, { health: 10, mana: 5 });
	await setStats(ids.borin, { health: 20 });
	await sleep(1900);
	const { aria, borin } = await dm.eval((qn, ids) => {
		const get = (id) => qn.campaign.GameState.Characters.find((a) => a.Id === id).Stats.map((s) => s.Max);
		return { aria: get(ids.aria), borin: get(ids.borin) };
	}, ids);
	for (const peer of peers) {
		await peer.eval((qn, id) => {
			// Frame the party for the rest shot.
			const group = window.__qnActorLayer.groups.get("character:" + id);
			const { orthoCamera: camera, controls } = window.__qnMapController.rig;
			controls.target.copy(group.position);
			camera.position.copy(group.position).add(group.position.clone().set(12, 28, 15));
			camera.zoom = 1.6;
			camera.updateProjectionMatrix();
			controls.update();
		}, ids.aria);
		await seen(peer);
	}
	await dm.act("calendar:longRest", {});
	for (const peer of peers) {
		await waitShown(peer, ids.aria, `+${aria[0] - 10} Health`);
		await waitShown(peer, ids.aria, `+${aria[1] - 5} Mana`);
		await waitShown(peer, ids.borin, `+${borin[0] - 20} Health`);
		console.log("screenshot:", await peer.shot("stat-floaters-rest"));
	}
}
