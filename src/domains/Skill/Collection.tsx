// domains/Skill/Collection.tsx

import { useSnapshot } from "valtio";
import { CollectionView, CollectionViewItem } from "../../components/CollectionView/CollectionView";
import { targetingStore } from "../../components/Map/Targeting/targetingStore";
import { useActionService } from "../../services/Actions/ActionServiceProvider";
import { useQuestContext } from "../Context/ContextProvider";
import { CampaignUtils } from "../Campaign/CampaignUtils";
import { Actor, SkillSlot } from "../Actor/Actor";
import { Skill } from "./Skill";
import { SkillSlotDisplay } from "./SkillSlotDisplay";
import { SkillEdit } from "./Edit";
import { FormDrawer } from "../../components/ui/FormDrawer";
import { useAnimatedDrawer } from "../../hooks/useAnimatedDrawer";
import { formatSlotDetails } from "../Actor/ActorCostUtils";
import {
	runSkillUse,
	slotUseAction,
	slotUseKey,
	slotUseStore,
} from "../Actor/ActorSlotUtils";

interface SkillCollectionProps {
	actor: Actor;
}

export function SkillCollection({ actor }: SkillCollectionProps) {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const isDm = context.User.Role === "dm";
	const { actionService } = useActionService();
	const targeting = useSnapshot(targetingStore).request;
	const lastUse = useSnapshot(slotUseStore);

	// Slot detail drawer (read-only) and DM template-edit drawer.
	const slotDrawer = useAnimatedDrawer<SkillSlot>();
	const editDrawer = useAnimatedDrawer<Skill>();

	// Get the actor's skills
	const slots = actor.Skills;

	// Map slots to CollectionViewItem format
	const items: CollectionViewItem[] = slots
    .map((slot, index) => {
        const skill = campaign.SkillTemplates.find((t) => t.Id === slot.Id);
        if (!skill) return null;

			const details = formatSlotDetails(slot, skill, campaign.Settings);
			const useKey = slotUseKey("skill", actor.Id, slot);
			const isTargeting = targeting?.key === useKey;

			return {
				id: `${slot.Id}-${index}`,
				label: skill.Name,
				details: details,
				description: skill.Description,
				imageId: skill.Image,
				badge: skill.DiceRoll,
				uses: slot.UsesLeft !== undefined ? { left: slot.UsesLeft, max: skill.MaxUses } : undefined,
				actions: [
					slotUseAction(skill, slot, isTargeting, actionService
						? () => runSkillUse(actionService, actor, slot, skill)
						: undefined),
				],
				highlighted: isTargeting,
				pulseAt: lastUse.key === useKey ? lastUse.at : undefined,
				onClick: () => slotDrawer.open(slot),
				...(isDm ? { onEdit: () => editDrawer.open(skill) } : {}),
			};
		})
		.filter(Boolean) as CollectionViewItem[];

	return (
		<>
			<CollectionView
				items={items}
				title="Skills"
				emptyMessage="No skills learned"
				viewModeKey="skills-view"
				itemNoun={{ singular: "skill", plural: "skills" }}
				searchEnabled={true}
				searchPlaceholder="Search skills..."
				compactGrid
			/>

			{/* Skill Slot Display Drawer */}
			{slotDrawer.value && (
				<SkillSlotDisplay
					isOpen={slotDrawer.isOpen}
					onClose={slotDrawer.close}
					slot={slotDrawer.value}
					actor={actor}
				/>
			)}

			{/* DM Template Edit Drawer */}
			{editDrawer.value && (
				<FormDrawer isOpen={editDrawer.isOpen} onClose={editDrawer.close}>
					<SkillEdit skill={editDrawer.value} onClose={editDrawer.close} />
				</FormDrawer>
			)}
		</>
	);
}
