// Item copies (3.3.0): every inventory/equipment slot has an InstanceId, item
// actions target one exact copy by it, and only exactly identical copies stack
// in the Inventory panel. Covers the 3.3.0 migration on the 3.0.9 fixture and
// its persistence across a reload.
//   node test-kit/run.mjs --players 1 test-kit/scenarios/item-stacking.mjs
import assert from "node:assert/strict";

export const options = { characters: ["Aria"] };

/** Find a spawned actor by name (injected into every read; pages can't see Node closures). */
const holder = (c, name) =>
	[...c.GameState.Characters, ...c.GameState.Entities].find((a) => a.Name === name);

/** Like peer.state(fn), but passes `arg` through as fn's second argument. */
const read = (peer, fn, arg) =>
	peer.eval(
		(qn, { src, helper, arg }) =>
			qn.plain(new Function(`const holder = ${helper}; return (${src})`)()(qn.campaign, arg)),
		{ src: fn.toString(), helper: holder.toString(), arg }
	);

/** Poll read(peer, fn, arg) until it returns truthy. */
async function until(peer, fn, arg, message, timeout = 10000) {
	const end = Date.now() + timeout;
	for (;;) {
		const value = await read(peer, fn, arg).catch(() => undefined);
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out: ${message}`);
		await new Promise((r) => setTimeout(r, 200));
	}
}

/** Every Inventory/Equipment list in the campaign, with a path for messages. */
const allSlotLists = (c) => {
	const out = [];
	const walk = (node, path) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}[${i}]`));
		for (const key of ["Inventory", "Equipment"]) {
			if (Array.isArray(node[key])) out.push({ path: `${path}.${key}`, slots: node[key] });
		}
		for (const [k, v] of Object.entries(node)) walk(v, `${path}.${k}`);
	};
	walk(c, "campaign");
	return out;
};

export default async function itemStacking(kit) {
	const { dm, players } = kit;
	const [aria] = players;

	// --- Migration: every fixture slot got an InstanceId, unique per list -------
	const lists = await read(dm, allSlotLists);
	const slotCount = lists.reduce((n, l) => n + l.slots.length, 0);
	assert.ok(slotCount >= 4, `fixture has item slots (${slotCount})`);
	for (const { path, slots } of lists) {
		const ids = slots.map((s) => s.InstanceId);
		assert.ok(ids.every((id) => typeof id === "string" && id.length > 0), `${path}: every slot has an InstanceId`);
		assert.equal(new Set(ids).size, ids.length, `${path}: InstanceIds are unique`);
	}

	const ids = await read(dm, (c) => ({
		aria: c.GameState.Characters.find((a) => a.Name === "Aria").Id,
		borin: c.GameState.Characters.find((a) => a.Name === "Borin").Id,
		pool: c.Settings.SharedInventories[0].Id,
	}));

	// --- Setup: 3 coins and 3 one-use potions, the first potion emptied ---------
	await dm.act("item:create", { item: { Id: "test-coin", Name: "Silver Coin", IsEquippable: false } });
	await dm.act("item:create", { item: { Id: "test-potion", Name: "Test Potion", IsEquippable: false, MaxUses: 1 } });
	await dm.act("item:give", { itemIds: ["test-coin", "test-potion"], actorIds: [ids.aria], count: 3 });

	const mine = (c, id) => holder(c, "Aria").Inventory.filter((s) => s.Id === id);
	const potions = await read(dm, mine, "test-potion");
	assert.equal(potions.length, 3);
	assert.equal(new Set(potions.map((p) => p.InstanceId)).size, 3, "given copies get distinct InstanceIds");
	const [p0, p1, p2] = potions.map((p) => p.InstanceId);

	await aria.act("item:adjustUses", { actorId: ids.aria, itemId: "test-potion", instanceId: p0, usesLeft: 0 });
	await until(dm, (c, id) => holder(c, "Aria").Inventory.find((s) => s.InstanceId === id)?.UsesLeft === 0, p0, "player emptied potion 0");

	// The player sees the same InstanceIds the DM has (they ride state sync).
	await until(aria, (c, id) => holder(c, "Aria").Inventory.find((s) => s.InstanceId === id)?.UsesLeft === 0, p0, "player view synced");

	// --- UI: identical copies stack, an empty potion stays on its own ----------
	const page = aria.page;
	await page.locator('button.btn-square[title="Inventory"]').click();
	const card = (name) => page.locator(".card", { has: page.getByRole("heading", { name, exact: true }) });
	await card("Silver Coin").first().waitFor({ timeout: 5000 });
	assert.equal(await card("Silver Coin").count(), 1, "3 coins show as one card");
	assert.match(await card("Silver Coin").innerText(), /×3/, "coin card shows ×3");
	assert.equal(await card("Test Potion").count(), 2, "full and empty potions are separate cards");
	const potionTexts = await card("Test Potion").allInnerTexts();
	assert.equal(potionTexts.filter((t) => /×2/.test(t)).length, 1, "the two full potions stack as ×2");
	assert.equal(potionTexts.filter((t) => /×\d/.test(t)).length, 1, "the empty potion has no quantity pill");
	console.log("screenshot:", await aria.shot("item-stacking"));

	// --- Targeting: using the LAST copy hits it, not the empty first copy ------
	await aria.act("item:use", { actorId: ids.aria, itemId: "test-potion", instanceId: p2 });
	await until(dm, (c, id) => holder(c, "Aria").Inventory.find((s) => s.InstanceId === id)?.UsesLeft === 0, p2, "potion 2 used");
	const uses = await read(dm, (c) => holder(c, "Aria").Inventory.filter((s) => s.Id === "test-potion").map((s) => s.UsesLeft));
	assert.deepEqual(uses, [0, 1, 0], "only the targeted copy was used");

	// --- Discard exactly one copy; a stale repeat removes nothing --------------
	await aria.act("item:discard", { actorId: ids.aria, itemId: "test-potion", instanceId: p1 });
	await until(dm, (c, id) => !holder(c, "Aria").Inventory.some((s) => s.InstanceId === id), p1, "potion 1 discarded");
	await aria.act("item:discard", { actorId: ids.aria, itemId: "test-potion", instanceId: p1 });
	await new Promise((r) => setTimeout(r, 1000));
	assert.deepEqual(
		(await read(dm, mine, "test-potion")).map((s) => s.InstanceId),
		[p0, p2],
		"stale discard left the other copies alone"
	);

	// --- No instanceId: still the first copy (name-based scripts) -------------
	const coins = (await read(dm, mine, "test-coin")).map((s) => s.InstanceId);
	await dm.act("item:discard", { actorId: ids.aria, itemId: "test-coin" });
	assert.deepEqual((await read(dm, mine, "test-coin")).map((s) => s.InstanceId), coins.slice(1), "legacy discard takes the first copy");

	// --- Transfer: moves that copy, arrives with a fresh unique InstanceId ----
	const borinBefore = await read(dm, (c) => holder(c, "Borin").Inventory.map((s) => s.InstanceId));
	await aria.act("item:transfer", { sourceActorId: ids.aria, targetId: ids.borin, itemId: "test-coin", instanceId: coins[2] });
	await until(dm, (c) => holder(c, "Borin").Inventory.some((s) => s.Id === "test-coin"), null, "coin reached Borin");
	assert.deepEqual((await read(dm, mine, "test-coin")).map((s) => s.InstanceId), [coins[1]], "Aria lost exactly that coin");
	const borinAfter = await read(dm, (c) => holder(c, "Borin").Inventory.map((s) => s.InstanceId));
	assert.equal(borinAfter.length, borinBefore.length + 1);
	assert.equal(new Set(borinAfter).size, borinAfter.length, "Borin's InstanceIds stay unique");
	assert.ok(!borinAfter.includes(coins[2]), "transferred copy got a fresh InstanceId");

	// --- Shared inventory: in with a fresh Id, then discarded by that Id ------
	await aria.act("item:transfer", { sourceActorId: ids.aria, targetId: ids.pool, itemId: "test-coin", instanceId: coins[1] });
	const pooled = await until(
		dm,
		(c) => c.Settings.SharedInventories[0].Inventory.find((s) => s.Id === "test-coin")?.InstanceId,
		null,
		"coin reached the pool"
	);
	assert.notEqual(pooled, coins[1]);
	await dm.act("sharedInventory:discardItem", { inventoryId: ids.pool, itemId: "test-coin", instanceId: pooled });
	assert.ok(
		!(await read(dm, (c) => c.Settings.SharedInventories[0].Inventory.some((s) => s.Id === "test-coin"))),
		"pooled coin discarded by InstanceId"
	);

	// --- Equip/unequip keeps the copy's identity -----------------------------
	const sword = await read(dm, (c) => holder(c, "Borin").Equipment[0]);
	assert.ok(sword?.InstanceId, "Borin has an equipped item");
	await dm.act("item:unequip", { actorId: ids.borin, itemId: sword.Id, instanceId: sword.InstanceId });
	assert.ok(
		await read(dm, (c, id) => holder(c, "Borin").Inventory.some((s) => s.InstanceId === id), sword.InstanceId),
		"unequipped copy keeps its InstanceId"
	);

	// --- Reload: the migration was persisted, not re-run ----------------------
	const before = await read(dm, (c) => JSON.stringify(c.CharacterRoster.map((a) => a.Inventory.map((s) => s.InstanceId))));
	await dm.page.reload();
	const after = await until(
		dm,
		(c) => c?.CharacterRoster && JSON.stringify(c.CharacterRoster.map((a) => a.Inventory.map((s) => s.InstanceId))),
		null,
		"DM campaign reloaded",
		30000
	);
	assert.equal(after, before, "InstanceIds survive a reload unchanged");
}
