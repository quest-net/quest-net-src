// domains/Actor/ActorSlotUtils.ts
//
// Use / Equip / Unequip for item and skill slots, shared by the slot drawers
// (ItemSlotDisplay, SkillSlotDisplay) and the quick actions on the Inventory,
// Equipment and Skills cards, so both run exactly the same code.

import { proxy } from "valtio";
import { ActionService } from "../../services/Actions/ActionService";
import {
	beginTargeting,
	cancelTargeting,
	targetResultToParams,
} from "../../components/Map/Targeting/targetingStore";
import { CollectionAction } from "../../components/CollectionView/CollectionView";
import { Actor, InventorySlot, SkillSlot } from "./Actor";

interface UsableTemplate {
	Name: string;
	CanTargetActor?: boolean;
	CanTargetPosition?: boolean;
}

/**
 * The last slot this user used, by slotUseKey. Transient (never persisted or
 * synced); the cards read it to pulse once on the user's own screen.
 */
export const slotUseStore = proxy<{ key: string | null; at: number }>({
	key: null,
	at: 0,
});

/** Identifies a slot for targeting requests and the use pulse. */
export function slotUseKey(
	kind: "item" | "skill",
	actorId: string,
	slot: { Id: string; InstanceId?: string }
): string {
	return `${kind}:${actorId}:${slot.InstanceId ?? slot.Id}`;
}

export function canUseSlot(slot: { UsesLeft?: number }): boolean {
	return slot.UsesLeft === undefined || slot.UsesLeft > 0;
}

export function isTargetable(template: UsableTemplate): boolean {
	return !!template.CanTargetActor || !!template.CanTargetPosition;
}

// Targetable templates enter map targeting (keyed so the card can show Cancel);
// the map dispatches the use with the chosen target. Otherwise it fires now.
function runUse(
	actionService: ActionService,
	actionKey: "item:use" | "skill:use",
	params: Record<string, unknown>,
	template: UsableTemplate,
	key: string
): void {
	const fire = (extra: object) => {
		actionService.execute(actionKey, { ...params, ...extra });
		slotUseStore.key = key;
		slotUseStore.at = Date.now();
	};
	if (isTargetable(template)) {
		beginTargeting({
			key,
			allowActor: !!template.CanTargetActor,
			allowPosition: !!template.CanTargetPosition,
			label: template.Name,
			onResolve: (result) => fire(targetResultToParams(result)),
		});
	} else {
		fire({});
	}
}

export function runItemUse(
	actionService: ActionService,
	actor: Actor,
	slot: InventorySlot,
	item: UsableTemplate
): void {
	runUse(
		actionService,
		"item:use",
		{ actorId: actor.Id, itemId: slot.Id, instanceId: slot.InstanceId },
		item,
		slotUseKey("item", actor.Id, slot)
	);
}

export function runSkillUse(
	actionService: ActionService,
	actor: Actor,
	slot: SkillSlot,
	skill: UsableTemplate
): void {
	runUse(
		actionService,
		"skill:use",
		{ actorId: actor.Id, skillId: slot.Id },
		skill,
		slotUseKey("skill", actor.Id, slot)
	);
}

/**
 * The card's primary quick action: Use (or Use… for targetable templates),
 * Cancel while this slot's targeting is active, or a disabled "No uses left".
 */
export function slotUseAction(
	template: UsableTemplate,
	slot: { UsesLeft?: number },
	targeting: boolean,
	onUse: (() => void) | undefined
): CollectionAction {
	if (targeting) {
		return {
			label: "Cancel",
			icon: "icon-[mdi--close]",
			variant: "primary",
			outline: true,
			onClick: cancelTargeting,
		};
	}
	if (!canUseSlot(slot)) {
		return { label: "No uses left", variant: "primary", disabled: true, onClick: () => {} };
	}
	const targetable = isTargetable(template);
	return {
		label: targetable ? "Use…" : "Use",
		icon: targetable ? "icon-[mdi--crosshairs]" : "icon-[mdi--play]",
		variant: "primary",
		disabled: !onUse,
		onClick: () => onUse?.(),
	};
}

export function equipItemSlot(
	actionService: ActionService,
	actor: Actor,
	slot: InventorySlot
): void {
	actionService.execute("item:equip", {
		actorId: actor.Id,
		itemId: slot.Id,
		instanceId: slot.InstanceId,
	});
}

export function unequipItemSlot(
	actionService: ActionService,
	actor: Actor,
	slot: InventorySlot
): void {
	actionService.execute("item:unequip", {
		actorId: actor.Id,
		itemId: slot.Id,
		instanceId: slot.InstanceId,
	});
}
