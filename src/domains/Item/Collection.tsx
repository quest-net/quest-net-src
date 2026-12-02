// domains/Item/Collection.tsx

import { useSnapshot } from "valtio";
import {
	CollectionAction,
	CollectionView,
	CollectionViewItem,
} from "../../components/CollectionView/CollectionView";
import { targetingStore } from "../../components/Map/Targeting/targetingStore";
import { useActionService } from "../../services/Actions/ActionServiceProvider";
import { useQuestContext } from "../Context/ContextProvider";
import { CampaignUtils } from "../Campaign/CampaignUtils";
import { Actor, InventorySlot, EquipmentSlot } from "../Actor/Actor";
import { Item } from "./Item";
import { ItemSlotDisplay } from "./ItemSlotDisplay";
import { ItemEdit } from "./Edit";
import { FormDrawer } from "../../components/ui/FormDrawer";
import { useAnimatedDrawer } from "../../hooks/useAnimatedDrawer";
import { formatSlotDetails } from "../Actor/ActorCostUtils";
import { ItemUtils } from "./ItemUtils";
import {
	equipItemSlot,
	runItemUse,
	slotUseAction,
	slotUseKey,
	slotUseStore,
	unequipItemSlot,
} from "../Actor/ActorSlotUtils";

interface ItemCollectionProps {
	actor: Actor;
	mode: "inventory" | "equipment";
}

export function ItemCollection({ actor, mode }: ItemCollectionProps) {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const isDm = context.User.Role === "dm";
	const { actionService } = useActionService();
	const targeting = useSnapshot(targetingStore).request;
	const lastUse = useSnapshot(slotUseStore);

	// Slot detail drawer (read-only) and DM template-edit drawer.
	const slotDrawer = useAnimatedDrawer<InventorySlot | EquipmentSlot>();
	const editDrawer = useAnimatedDrawer<Item>();

	// Get the appropriate slots based on mode
	const slots = mode === "inventory" ? actor.Inventory : actor.Equipment;

	// Stack exactly identical copies; each card targets its stack's first copy.
	const items: CollectionViewItem[] = ItemUtils.groupIdenticalSlots(slots)
    .map(({ slot, count }, index) => {
        const item = campaign.ItemTemplates.find((t) => t.Id === slot.Id);
        if (!item) return null;

        const details = formatSlotDetails(slot, item, campaign.Settings);
        const useKey = slotUseKey("item", actor.Id, slot);
        const isTargeting = targeting?.key === useKey;

        const actions: CollectionAction[] = [
            slotUseAction(item, slot, isTargeting, actionService
                ? () => runItemUse(actionService, actor, slot, item)
                : undefined),
        ];
        if (mode === "inventory" && item.IsEquippable) {
            actions.push({
                label: "Equip",
                icon: "icon-[mdi--sword]",
                outline: true,
                disabled: !actionService,
                onClick: () => actionService && equipItemSlot(actionService, actor, slot),
            });
        }
        if (mode === "equipment") {
            actions.push({
                label: "Unequip",
                icon: "icon-[mdi--arrow-left]",
                outline: true,
                disabled: !actionService,
                onClick: () => actionService && unequipItemSlot(actionService, actor, slot),
            });
        }

        return {
            id: slot.InstanceId ?? `${slot.Id}-${index}`,
            label: item.Name,
            quantity: count,
            details,
            description: item.Description,
            imageId: item.Image,
            badge: item.DiceRoll,
            uses: slot.UsesLeft !== undefined ? { left: slot.UsesLeft, max: item.MaxUses } : undefined,
            actions,
            highlighted: isTargeting,
            pulseAt: lastUse.key === useKey ? lastUse.at : undefined,
            onClick: () => slotDrawer.open(slot),
            ...(isDm ? { onEdit: () => editDrawer.open(item) } : {}),
        };
    })
    .filter(Boolean) as CollectionViewItem[];

	return (
		<>
			<CollectionView
				items={items}
				title={mode === "inventory" ? "Inventory" : "Equipment"}
				emptyMessage={
					mode === "inventory"
						? "No items in inventory"
						: "No items equipped"
				}
				viewModeKey={mode === "inventory" ? "inventory-view" : "equipment-view"}
				searchEnabled={true}
				searchPlaceholder="Search items..."
				compactGrid
			/>

			{/* Item Slot Display Drawer */}
			{slotDrawer.value && (
				<ItemSlotDisplay
					isOpen={slotDrawer.isOpen}
					onClose={slotDrawer.close}
					slot={slotDrawer.value}
					actor={actor}
					mode={mode}
				/>
			)}

			{/* DM Template Edit Drawer */}
			{editDrawer.value && (
				<FormDrawer isOpen={editDrawer.isOpen} onClose={editDrawer.close}>
					<ItemEdit item={editDrawer.value} onClose={editDrawer.close} />
				</FormDrawer>
			)}
		</>
	);
}
