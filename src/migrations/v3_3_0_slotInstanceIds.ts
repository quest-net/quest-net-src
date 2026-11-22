// src/migrations/v3_3_0_slotInstanceIds.ts
//
// 3.3.0 gives every item copy (inventory / equipment slot) its own InstanceId,
// so actions can target one exact copy and identical copies can stack in the UI.
// A slot's `Id` stays the item TEMPLATE Id.
//
// Slots live on actors everywhere (roster, spawned, entity templates, scenarios)
// and on shared inventories, so walk the whole campaign and stamp every
// `Inventory` / `Equipment` array found. Existing InstanceIds are kept.
//
// NO domain type imports -- access everything via `(data as any).field`.

import type { Migration } from "./types";

function stampSlots(node: unknown): void {
	if (!node || typeof node !== "object" || ArrayBuffer.isView(node)) return;
	if (Array.isArray(node)) {
		for (const item of node) stampSlots(item);
		return;
	}
	const obj = node as Record<string, unknown>;
	for (const list of [obj.Inventory, obj.Equipment]) {
		if (!Array.isArray(list)) continue;
		for (const slot of list as any[]) {
			if (slot && typeof slot === "object" && typeof slot.Id === "string" && !slot.InstanceId) {
				slot.InstanceId = crypto.randomUUID();
			}
		}
	}
	for (const value of Object.values(obj)) stampSlots(value);
}

export const slotInstanceIdsV330Migration: Migration = {
	version: "3.3.0",
	migrate: (data: unknown) => {
		stampSlots(data);
		return data;
	},
};

// Self-check: nested slots get distinct Ids, an existing InstanceId is kept.
{
	const sample: any = {
		GameState: { Characters: [{ Inventory: [{ Id: "coin" }, { Id: "coin" }], Equipment: [{ Id: "sword" }] }] },
		Settings: { SharedInventories: [{ Inventory: [{ Id: "rope", InstanceId: "keep" }] }] },
		Scenarios: [{ Entities: [{ Inventory: [{ Id: "potion", UsesLeft: 1 }] }] }],
	};
	stampSlots(sample);
	const [a, b] = sample.GameState.Characters[0].Inventory;
	console.assert(
		!!a.InstanceId &&
			!!b.InstanceId &&
			a.InstanceId !== b.InstanceId &&
			!!sample.GameState.Characters[0].Equipment[0].InstanceId &&
			sample.Settings.SharedInventories[0].Inventory[0].InstanceId === "keep" &&
			!!sample.Scenarios[0].Entities[0].Inventory[0].InstanceId,
		"[migration 3.3.0] slot InstanceId stamping self-check failed"
	);
}
