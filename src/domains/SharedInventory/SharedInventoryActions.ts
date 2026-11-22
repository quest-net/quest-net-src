// domains/SharedInventory/SharedInventoryActions.ts

import { Context } from "../Context/Context";
import { CampaignUtils } from "../Campaign/CampaignUtils";
import { LogActions } from "../Log/LogActions";
import { ItemUtils } from "../Item/ItemUtils";

export const SharedInventoryActions = {
    /**
     * Transfers an item slot from a shared inventory to an Actor or another Shared Inventory
     */
    transferItem(
        params: {
            sourceInventoryId: string;
            targetId: string; // Could be an ActorId or a SharedInventoryId
            itemId: string;
            instanceId?: string;
        },
        context: Context
    ): void {
        const campaign = CampaignUtils.getActiveCampaign(context);

        // Resolve source inventory
        const sourceInv = campaign.Settings.SharedInventories?.find(
            (i) => i.Id === params.sourceInventoryId
        );
        if (!sourceInv) {
            console.error(`Source inventory ${params.sourceInventoryId} not found`);
            return;
        }

        // Find the item in source
        const sourceSlotIndex = ItemUtils.findSlotIndex(
            sourceInv.Inventory,
            params.itemId,
            params.instanceId
        );
        if (sourceSlotIndex === -1) {
            console.error(`Item ${params.itemId} not found in source inventory`);
            return;
        }

        // Fresh InstanceId so it stays unique within the target's list.
        const slotToTransfer = {
            ...sourceInv.Inventory[sourceSlotIndex],
            InstanceId: crypto.randomUUID(),
        };
        const itemDef = campaign.ItemTemplates.find((i) => i.Id === params.itemId);

        // Resolve target
        const targetActor = [
            ...campaign.GameState.Characters,
            ...campaign.GameState.Entities,
        ].find((a) => a.Id === params.targetId);

        const targetSharedInv = campaign.Settings.SharedInventories?.find(
            (i) => i.Id === params.targetId
        );

        let targetName = "Unknown";

        if (targetActor) {
            targetName = targetActor.Name;
            targetActor.Inventory.push(slotToTransfer);
        } else if (targetSharedInv) {
            targetName = targetSharedInv.Name;
            targetSharedInv.Inventory.push(slotToTransfer);
        } else {
            console.error(`Target ${params.targetId} not found`);
            return;
        }

        // Remove from source
        sourceInv.Inventory.splice(sourceSlotIndex, 1);

        LogActions.create(
            {
                action: "Item Transferred",
                details: `${itemDef?.Name || "Item"} was transferred from ${sourceInv.Name} to ${targetName}.`,
                category: "item",
                level: "info",
                visibility: ["all"],
            },
            context
        );
    },

    /**
     * Discards an item from a shared inventory
     */
    discardItem(
        params: {
            inventoryId: string;
            itemId: string;
            instanceId?: string;
        },
        context: Context
    ): void {
        const campaign = CampaignUtils.getActiveCampaign(context);

        const inv = campaign.Settings.SharedInventories?.find(
            (i) => i.Id === params.inventoryId
        );
        if (!inv) {
            console.error(`Inventory ${params.inventoryId} not found`);
            return;
        }

        const slotIndex = ItemUtils.findSlotIndex(inv.Inventory, params.itemId, params.instanceId);
        if (slotIndex === -1) {
            console.error(`Item ${params.itemId} not found in inventory`);
            return;
        }

        const itemDef = campaign.ItemTemplates.find((i) => i.Id === params.itemId);
        inv.Inventory.splice(slotIndex, 1);

        LogActions.create(
            {
                action: "Item Discarded",
                details: `${itemDef?.Name || "Item"} was discarded from ${inv.Name}.`,
                category: "item",
                level: "info",
                visibility: ["all"],
            },
            context
        );
    },

    /**
     * Transfers a stat amount from a shared inventory to an Actor or another Shared Inventory
     */
    transferStat(
        params: {
            sourceInventoryId: string;
            sourceStatId: string;
            targetId: string;
            targetStatId: string;
            amount: number;
        },
        context: Context
    ): void {
        const campaign = CampaignUtils.getActiveCampaign(context);

        // Resolve source
        const sourceInv = campaign.Settings.SharedInventories?.find(
            (i) => i.Id === params.sourceInventoryId
        );
        if (!sourceInv) return;

        const sourceStat = sourceInv.Stats.find((s) => s.Id === params.sourceStatId);
        if (!sourceStat) return;
        // Refuse transfers from unset stats — the inventory doesn't track this stat.
        if (sourceStat.Current === null) return;

        // Ensure source has enough points
        const availableAmount = Math.min(sourceStat.Current, params.amount);
        if (availableAmount <= 0) return;

        // Resolve target
        const targetActor = [
            ...campaign.GameState.Characters,
            ...campaign.GameState.Entities,
        ].find((a) => a.Id === params.targetId);

        const targetSharedInv = campaign.Settings.SharedInventories?.find(
            (i) => i.Id === params.targetId
        );

        let targetName = "Unknown";
        let transferSuccess = false;

        if (targetActor) {
            targetName = targetActor.Name;
            const tStat = targetActor.Stats.find((s) => s.Id === params.targetStatId);
            // Refuse transfers into unset stats — target doesn't have this stat.
            if (tStat && tStat.Current !== null) {
                tStat.Current = Math.min(tStat.Max, tStat.Current + availableAmount);
                transferSuccess = true;
            }
        } else if (targetSharedInv) {
            targetName = targetSharedInv.Name;
            const tStat = targetSharedInv.Stats.find((s) => s.Id === params.targetStatId);
            if (tStat && tStat.Current !== null) {
                tStat.Current = Math.min(tStat.Max, tStat.Current + availableAmount);
                transferSuccess = true;
            }
        }

        if (transferSuccess) {
            // Deduct from source (sourceStat.Current guaranteed non-null above)
            sourceStat.Current = Math.max(0, sourceStat.Current - availableAmount);

            // Look up stat name from campaign settings
            const statDef = campaign.Settings.StatDefinitions.find(d => d.Id === sourceStat.Id);
            const statName = statDef?.Name ?? sourceStat.Id;

            LogActions.create(
                {
                    action: "Stat Transferred",
                    details: `${availableAmount} ${statName} was transferred from ${sourceInv.Name} to ${targetName}.`,
                    category: "character",
                    level: "info",
                    visibility: ["all"],
                },
                context
            );
        }
    },

    /**
     * Edits a stat in a shared inventory (e.g. changing Current/Max values)
     *
     * Current: a number sets the value, null marks the stat as "unset"
     * (inventory no longer tracks this stat — hidden in UI, skipped by
     * regen/restore). Pass undefined to leave Current untouched.
     */
    editStat(
        params: {
            inventoryId: string;
            statId: string;
            updates: { Current?: number | null; Max?: number };
        },
        context: Context
    ): void {
        const campaign = CampaignUtils.getActiveCampaign(context);
        const inv = campaign.Settings.SharedInventories?.find(i => i.Id === params.inventoryId);
        if (!inv) return;

        const stat = inv.Stats.find(s => s.Id === params.statId);
        if (!stat) return;

        if (params.updates.Current !== undefined) stat.Current = params.updates.Current;
        if (params.updates.Max !== undefined) stat.Max = params.updates.Max;
    },
};
