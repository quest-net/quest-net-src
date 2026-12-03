// Item/skill use map effect (UseFx3D): a player (Aria) drinks a potion and
// casts Fireball on a goblin; the DM and the other player must both draw it,
// from the use's log entry. Then the goblin is hidden and Aria casts again:
// the other player gets Aria's ring only (no arc or number at a hidden target).
// Run:  node test-kit/run.mjs test-kit/scenarios/use-fx.mjs
// Screenshots: test-kit/out/use-fx-<step>-<peer>.png, taken mid-effect.
import assert from "node:assert/strict";

// Own ports, so it can run beside another kit session.
export const options = { port: 3107, relayPort: 7787 };

/** Wait until `peer` has drawn the effect for log entry `id`; returns what it drew. */
async function drawn(peer, id) {
	const handle = await peer.page.waitForFunction(
		(entryId) => window.__qnUseFx?.[entryId],
		id,
		{ timeout: 15000, polling: 20 }
	);
	return handle.jsonValue();
}

/** Waits for each peer to draw the effect and screenshots it twice, mid-flight and after impact. */
async function shootAll(kit, id, label) {
	const out = {};
	await Promise.all(
		kit.peers().map(async (peer) => {
			out[peer.name] = await drawn(peer, id);
			// Early: ring and arc with the dot in flight. Late: target flash/ring and number.
			await peer.page.waitForTimeout(200);
			await shotAround(peer, id, `${label}-early`);
			await peer.page.waitForTimeout(500);
			await shotAround(peer, id, `${label}-late`);
		})
	);
	return out;
}

/** Screenshot clipped to the effect's screen footprint (its world parts projected). */
async function shotAround(peer, id, label) {
	const clip = await peer.page.evaluate((entryId) => {
		const group = window.__qnUseFxGroups?.[entryId];
		const camera = window.__qnMapController?.camera;
		const rect = document.querySelector("canvas")?.getBoundingClientRect();
		if (!group || !camera || !rect) return null;
		let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
		for (const child of group.children) {
			const p = child.position.clone().project(camera);
			const x = rect.left + ((p.x + 1) / 2) * rect.width;
			const y = rect.top + ((1 - p.y) / 2) * rect.height;
			x0 = Math.min(x0, x); x1 = Math.max(x1, x);
			y0 = Math.min(y0, y); y1 = Math.max(y1, y);
		}
		const pad = 90;
		const left = Math.max(rect.left, x0 - pad);
		const top = Math.max(rect.top, y0 - pad);
		return {
			x: left,
			y: top,
			width: Math.min(rect.right, x1 + pad) - left,
			height: Math.min(rect.bottom, y1 + pad) - top,
		};
	}, id);
	if (!clip || clip.width < 10 || clip.height < 10) return;
	await peer.page.screenshot({ path: `test-kit/out/${label}-${peer.name}.png`, clip });
}

async function lastUse(dm, before) {
	await dm.waitFor((c, n) => c.Log.filter((l) => l.Use).length > n, {
		arg: before,
		message: "use logged",
	});
	return dm.state((c) => {
		const uses = c.Log.filter((l) => l.Use).sort((a, b) => a.Timestamp - b.Timestamp);
		return uses[uses.length - 1];
	});
}

export default async function useFx(kit) {
	const { dm, players } = kit;
	const [p1, p2] = players;
	const aria = await p1.eval((qn) => qn.ctx.User.SelectedCharacters.testkit);
	const ids = await dm.state((c) => ({
		potion: c.ItemTemplates.find((i) => i.Name === "Healing Potion").Id,
		fireball: c.SkillTemplates.find((s) => s.Name === "Fireball").Id,
		goblin: c.GameState.Entities.find((e) => e.Name === "Goblin [A]").Id,
		forest: c.GameState.Characters.find((a) => a.Name === "Aria").Position.terrainId,
	}));
	// The scene card sits over the party in the default layout; hide it for the shots.
	for (const peer of kit.peers()) {
		await peer.page.addStyleTag({ content: "div.right-14.z-20 { display: none !important; }" });
	}
	// Centre every camera between Aria and the goblin and zoom in, so the effect is readable.
	for (const peer of kit.peers()) {
		await peer.page.waitForFunction(
			({ a, g }) => {
				const groups = window.__qnActorLayer?.groups;
				return groups?.has(`character:${a}`) && groups.has(`entity:${g}`);
			},
			{ a: aria, g: ids.goblin },
			{ timeout: 20000 }
		);
		await peer.page.evaluate(({ a, g }) => {
			const groups = window.__qnActorLayer.groups;
			const pa = groups.get(`character:${a}`).position;
			const pg = groups.get(`entity:${g}`).position;
			const rig = window.__qnMapController.rig;
			rig.setOrthoPanLimit(1000);
			const ctl = rig.controls;
			const offset = pa.clone().lerp(pg, 0.5).sub(ctl.target);
			ctl.target.add(offset);
			ctl.object.position.add(offset);
			ctl.object.zoom *= 2.2;
			ctl.object.updateProjectionMatrix();
			ctl.update();
		}, { a: aria, g: ids.goblin });
	}
	// THREE_D_USE_FX.ITEM_COLOR as the ring's hex.
	const ITEM_COLOR = "#e6e2d8";
	const countUses = () => dm.state((c) => c.Log.filter((l) => l.Use).length);
	// Fireball has one use; the DM refills it before each extra cast.
	const refill = () =>
		dm.act("actor:edit", { actorId: aria, updates: { Skills: [{ Id: ids.fireball, UsesLeft: 1 }] } });

	// --- Self use: potion -> ring + number at Aria ------------------------------
	let before = await countUses();
	await p1.act("item:use", { actorId: aria, itemId: ids.potion });
	let entry = await lastUse(dm, before);
	assert.equal(entry.Use.kind, "item");
	assert.equal(entry.Use.templateId, ids.potion);
	assert.equal(typeof entry.Use.total, "number", "potion rolled");
	let seen = await shootAll(kit, entry.Id, "use-fx-potion");
	console.log("potion:", JSON.stringify(seen));
	for (const [peer, v] of Object.entries(seen)) {
		assert.equal(v.sourceRing, true, `${peer}: ring at Aria`);
		assert.equal(v.arc, false, `${peer}: no arc on a self use`);
		assert.equal(v.number, entry.Use.total, `${peer}: roll total shown`);
		assert.equal(v.color, ITEM_COLOR, `${peer}: items stay neutral`);
	}

	// --- Targeted: Fireball on Goblin [A] -> ring, arc, target, number ----------
	before = await countUses();
	await p1.act("skill:use", { actorId: aria, skillId: ids.fireball, targetActorId: ids.goblin });
	entry = await lastUse(dm, before);
	assert.equal(entry.TargetId, ids.goblin);
	seen = await shootAll(kit, entry.Id, "use-fx-fireball");
	console.log("fireball:", JSON.stringify(seen));
	for (const [peer, { color, ...v }] of Object.entries(seen)) {
		assert.deepEqual(
			v,
			{ sourceRing: true, arc: true, target: true, number: entry.Use.total },
			`${peer}: full targeted effect`
		);
		assert.notEqual(color, ITEM_COLOR, `${peer}: skills take Aria's token colour`);
	}

	// --- Tile target: Fireball on an empty tile -> arc to the tile ------------
	await refill();
	const tile = { terrainId: ids.forest, x: 10, y: 10, h: 2 };
	before = await countUses();
	await p1.act("skill:use", { actorId: aria, skillId: ids.fireball, targetPosition: tile });
	entry = await lastUse(dm, before);
	assert.deepEqual(entry.Use.targetPosition, tile);
	seen = await shootAll(kit, entry.Id, "use-fx-tile");
	console.log("tile:", JSON.stringify(seen));
	for (const [peer, { color, ...v }] of Object.entries(seen)) {
		assert.deepEqual(
			v,
			{ sourceRing: true, arc: true, target: true, number: entry.Use.total },
			`${peer}: arc to the tile`
		);
	}

	// --- Hidden target: P2 must not see where the Fireball went -----------------
	await dm.act("actor:edit", { actorId: ids.goblin, updates: { Hidden: true } });
	await p2.waitFor((c, id) => c.GameState.Entities.find((e) => e.Id === id).Hidden, {
		arg: ids.goblin,
		message: "goblin hidden on P2",
	});
	await refill();
	before = await countUses();
	await p1.act("skill:use", { actorId: aria, skillId: ids.fireball, targetActorId: ids.goblin });
	entry = await lastUse(dm, before);
	seen = await shootAll(kit, entry.Id, "use-fx-hidden");
	console.log("hidden target:", JSON.stringify(seen));
	assert.equal(seen.DM.target, true, "DM still sees the hidden target end");
	const { color: _color, ...p2Seen } = seen[p2.name];
	assert.deepEqual(
		p2Seen,
		{ sourceRing: true, arc: false, target: false, number: null },
		"P2: Aria's ring only"
	);
}
