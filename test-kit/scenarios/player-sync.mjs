// Players patch incoming state into their existing campaign proxy instead of
// replacing it. Guards that this never desyncs: an item the DM gives shows up in
// the player's open Inventory panel, and after a burst of mixed actions from
// everyone each player's campaign equals the DM's sanitized one exactly.
//   node test-kit/run.mjs test-kit/scenarios/player-sync.mjs
import assert from "node:assert/strict";

export default async function playerSync(kit) {
	const { dm, players } = kit;
	const [p1] = players;
	const ids = await dm.state((c) => ({
		aria: c.GameState.Characters.find((a) => a.Name === "Aria").Id,
		borin: c.GameState.Characters.find((a) => a.Name === "Borin").Id,
		goblin: c.GameState.Entities.find((e) => !e.Hidden).Id,
		status: c.StatusTemplates[0].Id,
	}));

	// --- DM edits a field the player's character sheet holds in local state -----
	const moveSpeed = p1.page.locator('label:has-text("Move Speed") + input').first();
	await p1.page.locator('[title="Aria\'s info"]').first().click();
	const before = Number(await moveSpeed.inputValue());
	await dm.act("actor:edit", { actorId: ids.aria, updates: { MoveSpeed: before + 3 } });
	await p1.waitFor((c, v) => c.GameState.Characters.some((a) => a.MoveSpeed === v), { arg: before + 3, message: "P1 state got MoveSpeed" });
	await p1.page.waitForFunction(
		([sel, v]) => [...document.querySelectorAll(sel)].some((el) => Number(el.value) === v),
		['label + input[type="number"]', before + 3],
		{ timeout: 5000 }
	).catch(async () => assert.fail(`P1's sheet still shows Move Speed ${await moveSpeed.inputValue()}, state has ${before + 3}`));

	// Same in the DM's Inspector when the player edits it.
	await dm.page.locator('button.btn-square[title="Overview"]').click();
	await dm.page.getByRole("heading", { name: "Aria", exact: true }).first().dblclick();
	await p1.act("actor:edit", { actorId: ids.aria, updates: { MoveSpeed: before + 5 } });
	await dm.page.waitForFunction(
		(v) => [...document.querySelectorAll('input[type="number"]')].some((el) => Number(el.value) === v),
		before + 5,
		{ timeout: 5000 }
	).catch(() => assert.fail(`DM's Inspector never showed Move Speed ${before + 5}`));

	// A name typed in the Inspector, then a switch to another actor inside the
	// debounce, must land on the actor it was typed for.
	await dm.page.getByPlaceholder("Actor name").fill("Aria Typed");
	await dm.eval((qn) => {
		const borin = qn.campaign.GameState.Characters.find((a) => a.Name === "Borin");
		window.__qnActorLayer.select({ kind: "character", id: borin.Id });
	});
	await dm.page.waitForFunction(() => document.querySelector('input[placeholder="Actor name"]')?.value === "Borin", null, { timeout: 400 })
		.catch(() => assert.fail("the Inspector didn't switch to Borin inside the debounce"));
	await dm.waitFor((c) => c.GameState.Characters.some((a) => a.Name === "Aria Typed"), { message: "Aria got the typed name" });
	assert.ok(
		await dm.state((c) => c.GameState.Characters.some((a) => a.Name === "Borin")),
		"Borin kept his name"
	);
	await dm.act("actor:edit", { actorId: ids.aria, updates: { Name: "Aria" } });

	// --- The UI case: DM gives an item, the open Inventory panel shows it -------
	await p1.page.locator('[title="Inventory"]').first().click();
	await dm.act("item:create", { item: { Id: "sync-lantern", Name: "Sync Lantern", IsEquippable: false } });
	await dm.act("item:give", { itemIds: ["sync-lantern"], actorIds: [ids.aria], count: 1 });
	await p1.page.getByText("Sync Lantern").first().waitFor({ timeout: 5000 });
	await dm.act("item:discard", { actorId: ids.aria, itemId: "sync-lantern" });
	await p1.page.getByText("Sync Lantern").first().waitFor({ state: "detached", timeout: 5000 });

	// --- Burst of mixed actions from everyone, then exact convergence -----------
	const dmBurst = (async () => {
		for (let i = 0; i < 12; i++) {
			await dm.act("item:give", { itemIds: ["sync-lantern"], actorIds: [i % 2 ? ids.aria : ids.borin], count: 1 });
			await dm.act("status:give", { statusIds: [ids.status], actorIds: [ids.borin], count: 1 });
			const pos = await dm.state((c) => c.GameState.Entities.find((e) => !e.Hidden).Position);
			await dm.act("actor:move", { actorId: ids.goblin, position: { ...pos, x: pos.x + (i % 2 ? -1 : 1) } });
			if (i === 4) await dm.act("combat:start", { startingSide: "party" });
			if (i === 9) await dm.act("item:discard", { actorId: ids.borin, itemId: "sync-lantern" });
		}
	})();
	const playerBursts = players.map(async (p, n) => {
		for (let i = 0; i < 8; i++) {
			const mine = await p.eval((qn) => {
				const id = Object.values(qn.ctx.User.SelectedCharacters ?? {})[0];
				const a = qn.campaign.GameState.Characters.find((c) => c.Id === id);
				return { id, pos: qn.plain(a.Position) };
			});
			// Not awaited for the DM's echo: optimistic moves race the DM's broadcasts.
			await p.eval((qn, m) => qn.actions.execute("actor:move", m), {
				actorId: mine.id,
				position: { ...mine.pos, y: mine.pos.y + (i % 2 ? -1 : 1) },
			});
			await p.act("dice:roll", { actorId: mine.id, expr: "1d20", total: 3 + n, breakdown: `[${3 + n}]` });
		}
	});
	await Promise.all([dmBurst, ...playerBursts]);

	const dmView = () =>
		dm.eval(async (qn) => {
			const { sanitizeCampaignForPlayers } = await qn.import("services/StateSyncSanitize.ts");
			return JSON.stringify(sanitizeCampaignForPlayers(qn.plain(qn.campaign)));
		});
	const playerView = (p) => p.eval((qn) => JSON.stringify(qn.plain(qn.campaign)));
	for (const p of players) {
		let a, b;
		const end = Date.now() + 10000;
		do {
			await new Promise((r) => setTimeout(r, 300));
			[a, b] = await Promise.all([dmView(), playerView(p)]);
		} while (a !== b && Date.now() < end);
		if (a !== b) {
			const da = JSON.parse(a), db = JSON.parse(b);
			const diffs = Object.keys({ ...da, ...db }).filter((k) => JSON.stringify(da[k]) !== JSON.stringify(db[k]));
			assert.fail(`[${p.name}] campaign differs from the DM's in: ${diffs.join(", ")}`);
		}
	}
	// The Inventory panel still tracks a value that changed many times in place.
	const count = await dm.state((c) => c.GameState.Characters.find((a) => a.Name === "Aria").Inventory.filter((s) => s.Id === "sync-lantern").length);
	assert.ok(count > 0, "Aria holds lanterns after the burst");
	assert.equal(await p1.page.getByText("Sync Lantern").count() > 0, true, "P1's Inventory panel shows the lanterns");
}
