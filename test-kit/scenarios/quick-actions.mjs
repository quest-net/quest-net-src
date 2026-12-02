// Quick actions on the Inventory / Skills cards: a player clicks the inline
// Use on an item card (uses go down, the uses badge follows), a targetable
// item's "Use…" turns into Cancel with a highlighted card, and Equip moves an
// item without opening the drawer.
//   node test-kit/run.mjs --players 1 test-kit/scenarios/quick-actions.mjs
import assert from "node:assert/strict";

export const options = { characters: ["Aria"] };

export default async function quickActions(kit) {
	const { dm, players } = kit;
	const [aria] = players;
	const page = aria.page;

	const ariaId = await dm.eval((qn) => qn.campaign.GameState.Characters.find((a) => a.Name === "Aria").Id);
	await dm.act("item:create", { item: { Id: "qa-tonic", Name: "Quick Tonic", Description: "Restores a little vigor.", IsEquippable: false, MaxUses: 3 } });
	await dm.act("item:create", { item: { Id: "qa-wand", Name: "Aim Wand", IsEquippable: false, MaxUses: 2, CanTargetActor: true } });
	await dm.act("item:create", { item: { Id: "qa-dagger", Name: "Quick Dagger", IsEquippable: true } });
	await dm.act("item:give", { itemIds: ["qa-tonic", "qa-wand", "qa-dagger"], actorIds: [ariaId], count: 1 });

	await aria.waitFor((c) => c.GameState.Characters.some((a) => a.Inventory.some((s) => s.Id === "qa-dagger")), { message: "items reached the player" });

	await page.locator('button.btn-square[title="Inventory"]').click();
	const card = (name) => page.locator(".card", { has: page.getByRole("heading", { name, exact: true }) });
	await card("Quick Tonic").waitFor({ timeout: 5000 });

	// Compact grid card: uses badge, no description text, description as tooltip.
	assert.match(await card("Quick Tonic").innerText(), /3\/3/, "uses badge shows 3/3");
	assert.doesNotMatch(await card("Quick Tonic").innerText(), /Restores/, "description is not printed in the grid");
	assert.equal(await card("Quick Tonic").getByRole("heading").getAttribute("title"), "Restores a little vigor.");

	// --- One click Use: uses go down on the DM and on the card ----------------
	await card("Quick Tonic").getByRole("button", { name: "Use", exact: true }).click();
	await dm.waitFor(
		(c) => c.GameState.Characters.find((a) => a.Name === "Aria").Inventory.find((s) => s.Id === "qa-tonic")?.UsesLeft === 2,
		{ message: "DM sees the tonic at 2 uses" }
	);
	await page.waitForFunction(() =>
		[...document.querySelectorAll(".card")].some((c) => /Quick Tonic/.test(c.innerText) && /2\/3/.test(c.innerText))
	);
	console.log("screenshot:", await aria.shot("quick-actions-used"));

	// --- Targetable: Use… -> Cancel on a highlighted card, then cancel --------
	await card("Aim Wand").getByRole("button", { name: "Use…" }).click();
	await card("Aim Wand").getByRole("button", { name: "Cancel" }).waitFor({ timeout: 3000 });
	assert.match(await card("Aim Wand").getAttribute("class"), /border-primary/, "targeting card is highlighted");
	await page.mouse.move(0, 0); // off the card, so hover styles and transitions settle
	await page.waitForTimeout(300);
	console.log("screenshot:", await aria.shot("quick-actions-targeting"));
	await card("Aim Wand").getByRole("button", { name: "Cancel" }).click();
	await card("Aim Wand").getByRole("button", { name: "Use…" }).waitFor({ timeout: 3000 });
	assert.equal(await aria.eval((qn, a) => qn.campaign.GameState.Characters.find((x) => x.Id === a.id).Inventory.find((s) => s.Id === a.item).UsesLeft, { id: ariaId, item: "qa-wand" }), 2, "cancel used nothing");

	// --- Out of uses: disabled "No uses left" -------------------------------
	await aria.act("item:adjustUses", { actorId: ariaId, itemId: "qa-tonic", usesLeft: 0 });
	await card("Quick Tonic").getByRole("button", { name: "No uses left" }).waitFor({ timeout: 5000 });
	assert.ok(await card("Quick Tonic").getByRole("button", { name: "No uses left" }).isDisabled());

	// --- Equip from the card ------------------------------------------------
	await card("Quick Dagger").getByRole("button", { name: "Equip" }).click();
	await dm.waitFor(
		(c) => c.GameState.Characters.find((a) => a.Name === "Aria").Equipment.some((s) => s.Id === "qa-dagger"),
		{ message: "dagger equipped" }
	);
	console.log("screenshot:", await aria.shot("quick-actions-inventory"));

	// --- Equipment: Unequip sits beside Use -------------------------------
	await page.locator('button.btn-square[title="Equipment"]').click();
	await card("Quick Dagger").getByRole("button", { name: "Unequip" }).waitFor({ timeout: 5000 });
	console.log("screenshot:", await aria.shot("quick-actions-equipment"));

	// --- Skills, and the Inventory list view (labels, details, description) --
	await page.locator('button.btn-square[title="Skills"]').click();
	await page.getByRole("button", { name: /^Use/ }).first().waitFor({ timeout: 5000 });
	console.log("screenshot:", await aria.shot("quick-actions-skills"));
	await page.locator('button.btn-square[title="Inventory"]').click();
	await page.getByTitle("List view").click();
	await card("Quick Tonic").getByText("Restores a little vigor.").waitFor({ timeout: 5000 });
	console.log("screenshot:", await aria.shot("quick-actions-list"));
}
