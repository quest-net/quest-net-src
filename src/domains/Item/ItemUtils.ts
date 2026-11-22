import { Actor, InventorySlot, EquipmentSlot } from "../Actor/Actor";
import { Context } from "../Context/Context";
import { Campaign } from "../Campaign/Campaign";
import { Item } from "./Item";
import { resolveByNameOrId } from "../../utils/resolveByNameOrId";

/**
 * Syncs all inventory and equipment slots across all actors when an item template is edited
 * Updates UsesLeft to match new MaxUses behavior
 */
export function syncItemSlotsAfterEdit(
	itemId: string,
	newMaxUses: number | undefined,
	actors: Actor[]
): void {
	actors.forEach((actor) => {
		// Sync inventory slots
		actor.Inventory.forEach((slot) => {
			if (slot.Id === itemId) {
				syncItemSlot(slot, newMaxUses);
			}
		});

		// Sync equipment slots
		actor.Equipment.forEach((slot) => {
			if (slot.Id === itemId) {
				syncItemSlot(slot, newMaxUses);
			}
		});
	});
}

/**
 * Syncs a single item slot to match template's MaxUses
 */
function syncItemSlot(
	slot: InventorySlot | EquipmentSlot,
	maxUses: number | undefined
): void {
	if (maxUses === undefined) {
		// Template now has unlimited uses - clear UsesLeft
		slot.UsesLeft = undefined;
	} else if (slot.UsesLeft === undefined) {
		// Template now has limited uses, but slot was unlimited - set to max
		slot.UsesLeft = maxUses;
	} else {
		// Both have values - clamp current to new max
		slot.UsesLeft = Math.min(slot.UsesLeft, maxUses);
	}
}

export const ItemUtils = {
	/**
	 * Creates a default item template
	 */
	createDefault(_context: Context): Item {
		return {
			Id: crypto.randomUUID(),
			Name: "New Item",
			Description: "",
			Image: undefined,
			Tags: [],
			MaxUses: undefined,
			IsEquippable: false,
			DiceRoll: "",
		};
	},

	/**
	 * Resolve an item TEMPLATE name or Id to its template. Mirrors the scripting
	 * resolution contract via the shared resolver (Id exact -> Name exact ->
	 * first glob match -> undefined) over `campaign.ItemTemplates`.
	 */
	findTemplate(campaign: Campaign, ref: string): Item | undefined {
		return resolveByNameOrId(campaign.ItemTemplates, ref);
	},

	/**
	 * Resolve an item the ACTOR holds, by template name or Id. An inventory/
	 * equipment slot's `Id` references its template, so this resolves the template
	 * Id first (via `findTemplate`) then returns the actor's slot whose `Id`
	 * equals it -- inventory takes precedence over equipment. Returns undefined
	 * when the template can't be resolved or the actor holds no such slot.
	 */
	findSlot(
		actor: Actor,
		campaign: Campaign,
		ref: string
	): InventorySlot | EquipmentSlot | undefined {
		const templateId = ItemUtils.findTemplate(campaign, ref)?.Id;
		if (!templateId) return undefined;
		return (
			actor.Inventory.find((s) => s.Id === templateId) ??
			actor.Equipment.find((s) => s.Id === templateId)
		);
	},

	/**
	 * Index of the slot an item action targets. With `instanceId`, only that exact
	 * copy matches (-1 if it's gone, so a stale click never hits another copy).
	 * Without it, the first copy of the template -- the pre-3.3.0 behavior that
	 * name-based scripts still rely on.
	 */
	findSlotIndex(
		slots: Array<InventorySlot | EquipmentSlot>,
		itemId: string,
		instanceId?: string
	): number {
		return instanceId
			? slots.findIndex((s) => s.InstanceId === instanceId && s.Id === itemId)
			: slots.findIndex((s) => s.Id === itemId);
	},

	/** Copies that are exactly the same (template, uses, script state) share a key. */
	stackKey(slot: InventorySlot | EquipmentSlot): string {
		const vars = Object.entries(slot.ScriptVars ?? {}).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0
		);
		return JSON.stringify([slot.Id, slot.UsesLeft ?? null, vars]);
	},

	/**
	 * Group exactly identical copies for display, in first-seen order. Each
	 * group's `slot` is its first copy, which is what the group's actions target.
	 */
	groupIdenticalSlots<T extends InventorySlot | EquipmentSlot>(
		slots: T[]
	): Array<{ slot: T; count: number }> {
		const groups = new Map<string, { slot: T; count: number }>();
		for (const slot of slots) {
			const key = ItemUtils.stackKey(slot);
			const group = groups.get(key);
			if (group) group.count++;
			else groups.set(key, { slot, count: 1 });
		}
		return [...groups.values()];
	},
};

// Self-check: identical copies stack, a different uses count or script state doesn't.
{
	const g = ItemUtils.groupIdenticalSlots([
		{ Id: "coin" },
		{ Id: "potion", UsesLeft: 1 },
		{ Id: "coin" },
		{ Id: "potion", UsesLeft: 0 },
		{ Id: "potion", UsesLeft: 1, ScriptVars: { a: 1, b: 2 } },
		{ Id: "potion", UsesLeft: 1, ScriptVars: { b: 2, a: 1 } },
	]);
	console.assert(
		g.length === 4 &&
			g[0].count === 2 &&
			g[1].count === 1 &&
			g[2].count === 1 &&
			g[3].count === 2,
		"[ItemUtils] groupIdenticalSlots self-check failed"
	);
}
