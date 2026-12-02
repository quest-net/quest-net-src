// domains/Main/Main.tsx - Updated

import { useQuestContext } from "../Context/ContextProvider";
import { contextStore, forceContextRerender } from "../Context/contextStore";
import { CampaignUtils } from "../Campaign/CampaignUtils";
import MapScene from "../../components/Map/MapScene";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MapStateProvider, useMapState } from "../../components/Map/MapStateProvider";
import { useViewedTerrain } from "../../components/Map/useViewedTerrain";
import { DmMapToolbar } from "../../components/Map/DmMapToolbar";
import { Inspector } from "./Inspector";
import CalendarDisplay from "../Calendar/CalendarDisplay";
import TerrainDisplay from "../VoxelTerrain/TerrainDisplay";
import { AudioDisplay } from "../Audio/AudioDisplay";
import { SceneDisplay } from "../Scene/SceneDisplay";
import { isDmAccess } from "../../utils/UrlParser";
import { SceneEdit } from "../Scene/Edit";
import { DiceRoller } from "../../components/Dice/DiceRoller";
import { DiceRollerProvider } from "../../components/Dice/DiceRollerContext";
import { LogDisplay } from "../Log/LogDisplay";
import { NoteDisplay } from "../Note/NoteDisplay";
import { CharacterSheet } from "../Character/CharacterSheet";
import { ItemCollection } from "../Item/Collection";
import { Party } from "./Party";
import { Overview } from "./Overview";
import { SkillCollection } from "../Skill/Collection";
import { CombatDisplay } from "../Combat/CombatDisplay";
import { StatusCollection } from "../Status/Collection";
import { StickerPicker } from "../../components/pickers/StickerPicker";
import { SharedInventoryDisplay } from "../SharedInventory/SharedInventoryDisplay";
import { TerrainStorageService } from "../../services/TerrainStorageService";
import { findControlledActor } from "../../components/Map/ActorCamera/actor";
import { isActorVisibleToUser } from "../Actor/ActorVisibilityUtils";
import { useOutOfSightActorIds } from "../../components/Map/useOutOfSightActorIds";
import { useIsMobile } from "../../hooks/useIsMobile";
import {
	CameraModeDropdown,
	CAMERA_CONTROL_LAYOUT,
} from "../../components/Map/CameraModeDropdown";
import { AppSettingUtils } from "../AppSetting/AppSettingUtils";
import { ToggleButton } from "../../components/ui/ToggleButton";
import {
	DM_CAMERA_MODES,
	FALLBACK_CAMERA_MODE,
	getCameraModeDisabledReason,
	isActorCameraMode,
	isCameraModeAvailable,
	PLAYER_CAMERA_MODES,
	type CameraModeAvailability,
	type MapCameraMode,
} from "../../utils/camera/CameraModes";

type TopTab = "music" | "calendar" | "terrain" | "combat";
type PlayerBottomTab =
	| "character"
	| "equipment"
	| "inventory"
	| "skills"
	| "statuses"
	| "party"
	| "shared-inventories"
	| "inspector"
	| "log"
	| "notes";
type DMBottomTab =
	| "inspector"
	| "scene"
	| "log"
	| "overview"
	| "shared-inventories";

interface SidebarTabButtonProps {
	active: boolean;
	onClick: () => void;
	title: string;
	icon: string;
}

interface BottomTabDef {
	key: PlayerBottomTab | DMBottomTab;
	title: string;
	icon: string;
	/** Show the "new items" indicator dot on the tab (players only). */
	indicator?: boolean;
}

function SidebarTabButton({ active, onClick, title, icon }: SidebarTabButtonProps) {
	return (
		<ToggleButton active={active} onClick={onClick} title={title} className="btn-square">
			<span className={`${icon} w-6 h-6`} />
		</ToggleButton>
	);
}

export function Main({ active = true }: { active?: boolean } = {}) {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const isDM = isDmAccess();
	const isMobile = useIsMobile();
	// On mobile the side panel overlays the map: collapsed = icon-only strip,
	// open = slides over the map at full width. Map stays mounted underneath.
	const [panelOpen, setPanelOpen] = useState(false);
	// The top tab section (audio/calendar/terrain/combat) can be collapsed to
	// just its tab row to give the bottom content more room.
	const [topTabsCollapsed, setTopTabsCollapsed] = useState(false);
	const [xRayActors, setXRayActors] = useState(false);
	const [showTerrainLinks, setShowTerrainLinks] = useState(false);
	// Camera preference lives in Context.AppSettings (like the other map
	// preferences) so the player's mobile header hamburger — a sibling of <Main>
	// — can drive the same value we feed to <MapScene>. The getter gates the
	// DM-only `freecam` mode away for players.
	const cameraMode = AppSettingUtils.getCameraMode(context);
	const setCameraMode = useCallback(
		(mode: MapCameraMode) =>
			AppSettingUtils.setCameraMode({ mode }, contextStore),
		[]
	);
	const [mapReady, setMapReady] = useState(false);

	// Top tabs state (same for everyone)
	const [activeTopTab, setActiveTopTab] = useState<TopTab>("calendar");

	// Bottom tabs state (different defaults based on role)
	const [activeBottomTab, setActiveBottomTab] = useState<
		PlayerBottomTab | DMBottomTab
	>(isDM ? "overview" : "character");

	// Mirror of the map's selected actor. The side panel's tab buttons render
	// outside MapStateProvider, so InspectorTabSync feeds the selected id up
	// here; the Inspector tab is only shown while something is selected.
	const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
	const hasSelection = selectedActorId !== null;

	// Get the selected character for players
	const selectedCharacterId =
		context.User.SelectedCharacters[campaign.RoomCode];
	const selectedCharacter = selectedCharacterId
		? campaign.GameState.Characters.find((c) => c.Id === selectedCharacterId)
		: null;

	// The single terrain this client renders. A player follows their selected
	// character; the DM follows its locally-viewed terrain (default = first
	// terrain in the list).
	const { viewedTerrainId, setViewedTerrain } = useViewedTerrain();
	const renderedTerrainId = isDM
		? viewedTerrainId
		: selectedCharacter?.Position.terrainId ?? null;

	const renderedTerrain = renderedTerrainId
		? campaign.VoxelTerrains.find((t) => t.Id === renderedTerrainId)
		: undefined;
	const hydratedRenderedTerrain =
		renderedTerrain && TerrainStorageService.isHydrated(renderedTerrain)
			? renderedTerrain
			: undefined;

	const outOfSight = useOutOfSightActorIds();

	// Only render the actors that live on the rendered terrain and that this user
	// may see. Filtering here also keeps hidden actors out of the movement
	// layer's occupancy check, so players can't find one by bumping into it.
	const visibleCharacters = useMemo(
		() =>
			campaign.GameState.Characters.filter(
				(c) =>
					c.Position.terrainId === renderedTerrainId &&
					isActorVisibleToUser(c, context.User, campaign.RoomCode, outOfSight)
			),
		[campaign.GameState.Characters, renderedTerrainId, context.User, campaign.RoomCode, outOfSight]
	);
	const visibleEntities = useMemo(
		() =>
			campaign.GameState.Entities.filter(
				(e) =>
					e.Position.terrainId === renderedTerrainId &&
					isActorVisibleToUser(e, context.User, campaign.RoomCode, outOfSight)
			),
		[campaign.GameState.Entities, renderedTerrainId, context.User, campaign.RoomCode, outOfSight]
	);
	const controlledActor = findControlledActor(
		isDM ? "dm" : "player",
		campaign.RoomCode,
		context.User.SelectedCharacters,
		context.User.ImpersonatedActors,
		campaign.GameState.Characters,
		campaign.GameState.Entities
	);
	const controlledActorId = controlledActor?.id ?? null;
	const controlledActorTerrainId = controlledActor?.actor.Position.terrainId ?? null;
	const controlledActorOnRenderedTerrain =
		controlledActorTerrainId !== null &&
		controlledActorTerrainId === renderedTerrainId;
	const isFirstPerson = cameraMode === "first-person";
	const usesActorCamera = isActorCameraMode(cameraMode);
	const cameraModes = isDM ? DM_CAMERA_MODES : PLAYER_CAMERA_MODES;
	const cameraAvailability = useMemo<CameraModeAvailability>(
		() => ({
			isDM,
			hasControlledActor: controlledActorId !== null,
			isTouchLayout: isMobile,
		}),
		[isDM, controlledActorId, isMobile]
	);
	const cameraModeDisabledReason = useCallback(
		(mode: MapCameraMode) =>
			getCameraModeDisabledReason(mode, cameraAvailability),
		[cameraAvailability]
	);

	// Hide Shared Inventories tab when none are configured. Tracking the count
	// (rather than the array reference) keeps the effect from firing on every
	// state-sync re-render, and bounces the user off the tab if a DM deletes
	// the last shared inventory while it's open.
	const sharedInventoriesCount =
		campaign.Settings.SharedInventories?.length ?? 0;
	const hasSharedInventories = sharedInventoriesCount > 0;
	// Track indicators for new items (players only)
	const [showInventoryIndicator, setShowInventoryIndicator] = useState(false);
	const [showEquipmentIndicator, setShowEquipmentIndicator] = useState(false);
	const [showSkillsIndicator, setShowSkillsIndicator] = useState(false);
	const [showStatusIndicator, setShowStatusIndicator] = useState(false);
	// Track previous counts to detect increases
	const prevCountsRef = useRef<{
		equipment: number;
		inventory: number;
		skills: number;
		statuses: number;
	} | null>(null);

	// Detect when item counts increase (only for players)
	useEffect(() => {
		if (isDM || !selectedCharacter) return;

		const currentCounts = {
			equipment: selectedCharacter.Equipment.length,
			inventory: selectedCharacter.Inventory.length,
			skills: selectedCharacter.Skills.length,
			statuses: selectedCharacter.Statuses.length,
		};

		// Initialize on first render
		if (!prevCountsRef.current) {
			prevCountsRef.current = currentCounts;
			return;
		}

		// Check if counts increased while tab is not active
		if (
			currentCounts.inventory > prevCountsRef.current.inventory &&
			activeBottomTab !== "inventory"
		) {
			setShowInventoryIndicator(true);
		}

		if (
			currentCounts.equipment > prevCountsRef.current.equipment &&
			activeBottomTab !== "equipment"
		) {
			setShowEquipmentIndicator(true);
		}

		if (
			currentCounts.skills > prevCountsRef.current.skills &&
			activeBottomTab !== "skills"
		) {
			setShowSkillsIndicator(true);
		}

		if (
			currentCounts.statuses > prevCountsRef.current.statuses &&
			activeBottomTab !== "statuses"
		) {
			setShowStatusIndicator(true);
		}

		// Update ref
		prevCountsRef.current = currentCounts;
	}, [
		selectedCharacter?.Equipment.length,
		selectedCharacter?.Inventory.length,
		selectedCharacter?.Skills.length,
		selectedCharacter?.Statuses.length,
		activeBottomTab,
		isDM,
		selectedCharacter,
	]);

	// Bottom-tab definitions in display order, role-specific. Visibility-gated
	// tabs (shared inventories, inspector) are omitted when unavailable; the
	// first entry is the role's default/topmost tab. This single source of order
	// drives both the button list and the fallback below.
	const bottomTabs = useMemo<BottomTabDef[]>(() => {
		// Shared between roles, so defined once here.
		const sharedInventoriesTab: BottomTabDef = {
			key: "shared-inventories",
			title: "Shared Inventories",
			icon: "icon-[mdi--treasure-chest]",
		};
		const inspectorTab: BottomTabDef = {
			key: "inspector",
			title: "Inspector",
			icon: "icon-[mdi--magnify]",
		};
		if (isDM) {
			return [
				{ key: "overview", title: "Overview", icon: "icon-[mdi--account-multiple]" },
				{ key: "scene", title: "Scene", icon: "icon-[mdi--image]" },
				{ key: "log", title: "Log", icon: "icon-[mdi--message-text]" },
				...(hasSharedInventories ? [sharedInventoriesTab] : []),
				...(hasSelection ? [inspectorTab] : []),
			];
		}
		return [
			{
				key: "character",
				title: selectedCharacter ? `${selectedCharacter.Name}'s info` : "Character",
				icon: "icon-[mdi--account]",
			},
			{ key: "equipment", title: "Equipment", icon: "icon-[mdi--sword]", indicator: showEquipmentIndicator },
			{ key: "inventory", title: "Inventory", icon: "icon-[mdi--sack]", indicator: showInventoryIndicator },
			{ key: "skills", title: "Skills", icon: "icon-[mdi--star]", indicator: showSkillsIndicator },
			{ key: "statuses", title: "Statuses", icon: "icon-[mdi--heart-pulse]", indicator: showStatusIndicator },
			{ key: "party", title: "Party", icon: "icon-[mdi--account-group]" },
			...(hasSharedInventories ? [sharedInventoriesTab] : []),
			{ key: "log", title: "Log", icon: "icon-[mdi--message-text]" },
			{ key: "notes", title: "Notes", icon: "icon-[mdi--notebook]" },
			...(hasSelection ? [inspectorTab] : []),
		];
	}, [
		isDM,
		hasSelection,
		hasSharedInventories,
		selectedCharacter,
		showEquipmentIndicator,
		showInventoryIndicator,
		showSkillsIndicator,
		showStatusIndicator,
	]);

	// If the active tab is no longer available (its selection cleared, the last
	// shared inventory removed, etc.), fall back to the role's topmost tab.
	useEffect(() => {
		const fallback = bottomTabs[0]?.key;
		if (fallback && !bottomTabs.some((tab) => tab.key === activeBottomTab)) {
			setActiveBottomTab(fallback);
		}
	}, [bottomTabs, activeBottomTab]);

	// Fall back the moment the active mode stops qualifying -- losing the
	// controlled actor, or a layout change that takes First Person away. This
	// asks the same question the dropdown asks to disable an entry, so a mode can
	// never stay active while its own menu item reads as unavailable.
	useEffect(() => {
		if (!isCameraModeAvailable(cameraMode, cameraAvailability)) {
			setCameraMode(FALLBACK_CAMERA_MODE);
			return;
		}
		// For a DM, the viewed terrain follows the impersonated actor; a player's
		// rendered terrain already derives from their selected character.
		if (
			usesActorCamera &&
			isDM &&
			!controlledActorOnRenderedTerrain &&
			controlledActorTerrainId
		) {
			setViewedTerrain(controlledActorTerrainId);
		}
	}, [
		cameraMode,
		cameraAvailability,
		usesActorCamera,
		controlledActorOnRenderedTerrain,
		controlledActorTerrainId,
		isDM,
		setCameraMode,
		setViewedTerrain,
	]);


	// Reset map-ready flag whenever the rendered terrain changes so the loading
	// screen re-appears during the WebGL init + shader compile for the new terrain.
	useEffect(() => {
		setMapReady(false);
	}, [renderedTerrainId]);

	// Ensure the rendered terrain is fully hydrated (voxels loaded) so MapScene
	// can build its geometry. Previously this was driven by terrain:setActive;
	// now each client hydrates the terrain it is actually rendering.
	useEffect(() => {
		if (!renderedTerrainId) return;
		const terrain = campaign.VoxelTerrains.find(
			(t) => t.Id === renderedTerrainId
		);
		if (terrain && !TerrainStorageService.isHydrated(terrain)) {
			void TerrainStorageService.hydrateTerrain(campaign, renderedTerrainId).then(
				() => forceContextRerender()
			);
		}
	}, [renderedTerrainId, campaign]);

	// Pin the rendered terrain so background packing never unloads the terrain
	// this client is actively displaying.
	useEffect(() => {
		TerrainStorageService.setPinnedTerrains(
			renderedTerrainId ? [renderedTerrainId] : []
		);
	}, [renderedTerrainId]);

	// DM tactical hydration: keep an index loaded for every terrain that has a
	// player character on it, so cross-terrain moves can be validated without
	// rendering those terrains.
	const characterTerrainSignature = isDM
		? campaign.GameState.Characters.map((c) => c.Position.terrainId)
				.sort()
				.join(",")
		: "";
	useEffect(() => {
		if (!isDM) return;
		void TerrainStorageService.ensureCharacterTerrainsHydrated(campaign);
		// campaign read at call time; signature gates re-runs.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [isDM, characterTerrainSignature]);

	// Handle tab changes and clear indicators
	const handleBottomTabChange = (tab: PlayerBottomTab | DMBottomTab) => {
		setActiveBottomTab(tab);

		// On mobile, selecting a tab slides the panel open over the map.
		if (isMobile) {
			setPanelOpen(true);
		}

		// Clear indicators when switching to that tab
		if (tab === "inventory") {
			setShowInventoryIndicator(false);
		} else if (tab === "equipment") {
			setShowEquipmentIndicator(false);
		} else if (tab === "skills") {
			setShowSkillsIndicator(false);
		} else if (tab === "statuses") {
			setShowStatusIndicator(false);
		}
	};

	// Map selection -> bottom tab. A player selecting their own character lands
	// on the Character sheet; everyone else (and the DM) lands on the Inspector.
	// Also records the selection: Party/Overview call this in the same click that
	// selects the actor, before InspectorTabSync mirrors it, and without it the
	// fallback effect sees no Inspector tab and bounces back to the first tab.
	const routeToActorTab = useCallback(
		(actorId: string) => {
			setSelectedActorId(actorId);
			setActiveBottomTab(
				!isDM && actorId === selectedCharacterId ? "character" : "inspector"
			);
		},
		[isDM, selectedCharacterId]
	);

	// A single click on a Party/Overview card selects the actor on the map but
	// stays on the current tab; it marks that one selection here so the mirror
	// below skips routing for it. (Double-click routes via routeToActorTab.)
	const quietSelectRef = useRef<string | null>(null);
	const markQuietSelect = useCallback(
		(actorId: string) => {
			// Re-selecting the current actor fires no selection change to consume it.
			quietSelectRef.current = actorId === selectedActorId ? null : actorId;
		},
		[selectedActorId]
	);

	// Mirror the map selection into Main; route to a tab on a fresh selection.
	// The guard effect above handles falling back when the selection goes away.
	const handleSelectionChange = useCallback(
		(actorId: string | null) => {
			setSelectedActorId(actorId);
			const quiet = actorId !== null && quietSelectRef.current === actorId;
			quietSelectRef.current = null;
			if (actorId && !quiet) routeToActorTab(actorId);
		},
		[routeToActorTab]
	);

	// Selecting a top tab also expands the top section if it was collapsed.
	const handleTopTabChange = (tab: TopTab) => {
		setActiveTopTab(tab);
		setTopTabsCollapsed(false);
	};
	// Get label for current top tab
	const getTopTabLabel = () => {
		switch (activeTopTab) {
			case "music":
				return "Audio";
			case "calendar":
				return "Calendar";
			case "terrain":
				return "Terrain";
			case "combat":
				return "Combat";
		}
	};

	return (
		<DiceRollerProvider>
		<MapStateProvider>
			<ViewTerrainSync />
				<InspectorTabSync onSelectionChange={handleSelectionChange} />
			<div className="flex h-full relative">
				{/* Left 70%: Map */}
				<div className="flex-1 overflow-hidden relative isolate">
					<SceneDisplay dmToolbar={isDM && !isFirstPerson} />
					<MapScene
						characters={visibleCharacters}
						entities={visibleEntities}
						terrain={hydratedRenderedTerrain}
						xRayActors={isDM && xRayActors}
						showTerrainLinks={isDM && !isFirstPerson && showTerrainLinks}
						cameraMode={cameraMode}
						paused={!active}
						onReady={() => setMapReady(true)}
						onLeaveActorCamera={() => setCameraMode("ortho")}
					/>
					{renderedTerrain && (!hydratedRenderedTerrain || !mapReady) && (
						<div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-base-200/95 text-base-content">
							<span className="icon-[mdi--compass] w-12 h-12 animate-spin text-primary" />
							<span className="text-base font-medium tracking-wide">
								Travelling to {renderedTerrain.Name}...
							</span>
						</div>
					)}
					{!isFirstPerson && isDM && (
						<DmMapToolbar
							campaign={campaign}
							cameraMode={cameraMode}
							onCameraModeChange={setCameraMode}
							cameraModes={cameraModes}
							getCameraModeDisabledReason={cameraModeDisabledReason}
							xRayActors={xRayActors}
							onToggleXRay={() => setXRayActors((current) => !current)}
							showTerrainLinks={showTerrainLinks}
							onToggleTerrainLinks={() => setShowTerrainLinks((current) => !current)}
						/>
					)}
					{/* Player camera control. Mobile keeps the same mode list in the
					    header hamburger. */}
					{!isFirstPerson && !isDM && !isMobile && (
						<div className={`absolute z-20 ${CAMERA_CONTROL_LAYOUT.anchor}`}>
							<div className="shadow-sm">
								<CameraModeDropdown
									value={cameraMode}
									onChange={setCameraMode}
									modes={cameraModes}
									getDisabledReason={cameraModeDisabledReason}
								/>
							</div>
						</div>
					)}
					{/* The common selector remains reachable in First Person even though
					    the world-only DM toolbar is hidden. Players use the mobile header
					    menu on touch-sized layouts. */}
					{isFirstPerson && (isDM || !isMobile) && (
						<div
							className={`absolute z-50 shadow-sm ${CAMERA_CONTROL_LAYOUT.anchor}`}
						>
							<CameraModeDropdown
								value={cameraMode}
								onChange={setCameraMode}
								modes={cameraModes}
								getDisabledReason={cameraModeDisabledReason}
							/>
						</div>
					)}
					<DiceRoller />
					{/* Sticker Picker — shifted left on mobile to clear the collapsed panel strip */}
					<div className="absolute right-14 lg:right-2 bottom-2 z-20">
						<StickerPicker />
					</div>
				</div>

				{/* Right 30%: Side Panel.
				    On mobile this is an overlay: collapsed to the icon strip
				    (w-12) and sliding to full width when a tab is opened. On
				    sm+ it returns to the static side-by-side layout. */}
				<div
					className={`flex bg-base-200 absolute inset-y-0 right-0 z-30 overflow-hidden transition-[width] duration-300 ease-in-out ${
						panelOpen ? "w-full" : "w-12"
					} border-l-2 lg:static lg:w-160 lg:z-auto lg:overflow-visible lg:transition-none`}
				>
					{/* Full-Height Vertical Navbar. The right border only makes sense
					    when there's content beside it — hidden while collapsed on mobile. */}
					<div
						className={`w-12 shrink-0 flex flex-col bg-base-200 ${
							panelOpen ? "border-r-2" : ""
						} lg:border-r-2`}
					>
						{/* Back-to-map control (mobile only, when the panel is open).
						    The whole top strip is the button rather than a nested one. */}
						{panelOpen && (
							<button
								className="w-full shrink-0 flex items-center justify-center bg-primary py-2 text-primary-content hover:brightness-110 lg:hidden"
								onClick={() => setPanelOpen(false)}
								title="Back to map"
								aria-label="Back to map"
							>
								<span className="icon-[mdi--map-outline] w-6 h-6" />
							</button>
						)}

						{/* Top 20%: Vertical Tab Label (hidden on mobile to save space) */}
						<div className="h-60 hidden lg:flex items-center justify-center">
							<div
								className="text-md font-semibold"
								style={{ writingMode: "sideways-lr" }}
							>
								{getTopTabLabel()}
							</div>
						</div>

						{/* Icon Buttons */}
						<div className={`flex-1 min-h-0 overflow-y-auto flex flex-col items-center py-1 gap-1 ${panelOpen ? "border-t-2" : ""} lg:border-t-2`}>
							{bottomTabs.map((tab) => {
								const button = (
									<SidebarTabButton
										key={tab.key}
										active={activeBottomTab === tab.key}
										onClick={() => handleBottomTabChange(tab.key)}
										title={tab.title}
										icon={tab.icon}
									/>
								);
								if (!tab.indicator) return button;
								return (
									<div key={tab.key} className="indicator">
										<span className="indicator-item status status-info"></span>
										{button}
									</div>
								);
							})}
						</div>
					</div>

					{/* Content Area */}
					<div className="flex-1 min-w-0 flex flex-col overflow-x-hidden">
						{/* Top Tab Section (collapsible) */}
						<div className={`${topTabsCollapsed ? "" : "h-60"} shrink-0 flex flex-col`}>
							{/* Icon Tabs */}
							<div className="tabs tabs-lift">
								<button
									className={`flex-auto tab border-l-0 border-t-0 ${activeTopTab === "music" ? "tab-active" : ""
										}`}
									onClick={() => handleTopTabChange("music")}
									title="Music"
								>
									<span className="icon-[mdi--music] w-5 h-5" />
								</button>
								<button
									className={`flex-auto tab border-t-0 ${activeTopTab === "calendar" ? "tab-active" : ""
										}`}
									onClick={() => handleTopTabChange("calendar")}
									title="Calendar"
								>
									<span className="icon-[mdi--calendar] w-5 h-5" />
								</button>
								<button
									className={`flex-auto tab border-t-0 ${activeTopTab === "terrain" ? "tab-active" : ""
										}`}
									onClick={() => handleTopTabChange("terrain")}
									title="Terrain"
								>
									<span className="icon-[mdi--terrain] w-5 h-5" />
								</button>
								<button
									className={`flex-auto tab border-t-0 ${activeTopTab === "combat" ? "tab-active" : ""
										}`}
									onClick={() => handleTopTabChange("combat")}
									title="Combat"
								>
									<span className="icon-[mdi--sword-cross] w-5 h-5" />
								</button>
								{/* Collapse / expand toggle for the top section */}
								<button
									className="tab border-t-0 border-r-0 px-2"
									onClick={() => setTopTabsCollapsed((v) => !v)}
									title={topTabsCollapsed ? "Expand section" : "Collapse section"}
									aria-label={topTabsCollapsed ? "Expand top tabs" : "Collapse top tabs"}
									aria-expanded={!topTabsCollapsed}
								>
									<span
										className={`${topTabsCollapsed ? "icon-[mdi--chevron-down]" : "icon-[mdi--chevron-up]"} w-5 h-5`}
									/>
								</button>
							</div>

							{/* Top Tab Content */}
							{!topTabsCollapsed && (
								<div className="flex-1 overflow-auto p-4 bg-base-100">
									{activeTopTab === "music" && <AudioDisplay />}
									{activeTopTab === "calendar" && <CalendarDisplay />}
									{activeTopTab === "terrain" && (
										<TerrainDisplay terrainId={renderedTerrainId ?? undefined} />
									)}
									{activeTopTab === "combat" && <CombatDisplay />}
								</div>
							)}
						</div>

						{/* Bottom 80%: Bottom Tab Content */}
						<div className={`flex-1 overflow-auto p-4 bg-base-100 ${topTabsCollapsed ? "" : "border-t-2"}`}>
							{activeBottomTab === "character" && <CharacterSheet key={selectedCharacterId} />}
							{activeBottomTab === "equipment" && selectedCharacter && (
								<ItemCollection actor={selectedCharacter} mode="equipment" />
							)}
							{activeBottomTab === "inventory" && selectedCharacter && (
								<ItemCollection actor={selectedCharacter} mode="inventory" />
							)}
							{activeBottomTab === "skills" && selectedCharacter && (
								<SkillCollection actor={selectedCharacter} />
							)}
							{activeBottomTab === "statuses" && selectedCharacter && (
								<StatusCollection actor={selectedCharacter} />
							)}
							{!isDM && activeBottomTab === "party" && (
								<Party
									onInspectActor={routeToActorTab}
									onSelectActor={markQuietSelect}
								/>
							)}
							{isDM && activeBottomTab === "overview" && (
								<Overview
									onInspectActor={routeToActorTab}
									onSelectActor={markQuietSelect}
								/>
							)}
							{activeBottomTab === "notes" && <NoteDisplay />}
							{activeBottomTab === "inspector" && <Inspector />}
							{activeBottomTab === "scene" && <SceneEdit />}
							{activeBottomTab === "log" && <LogDisplay />}
							{activeBottomTab === "shared-inventories" && (
								<div className="space-y-4">
									{campaign.Settings.SharedInventories?.map(inv => (
										<SharedInventoryDisplay key={inv.Id} inventory={inv} />
									))}
								</div>
							)}
						</div>
					</div>
				</div>
			</div>
		</MapStateProvider>
		</DiceRollerProvider>
	);
}

/**
 * Bridges actor selection (MapStateProvider) to the DM's viewed terrain:
 * when the DM selects an actor that lives on another terrain, the view follows
 * it. Renders nothing. DM-only — a player's view follows its selected character,
 * not arbitrary actor selection.
 */
function ViewTerrainSync() {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const isDM = isDmAccess();
	const { selectedActor } = useMapState();
	const { setViewedTerrain } = useViewedTerrain();
	const selectedActorId = selectedActor?.id ?? null;

	useEffect(() => {
		if (!isDM || !selectedActorId) return;
		const actor =
			campaign.GameState.Characters.find((c) => c.Id === selectedActorId) ??
			campaign.GameState.Entities.find((e) => e.Id === selectedActorId);
		if (actor) setViewedTerrain(actor.Position.terrainId);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selectedActorId, isDM]);

	return null;
}

/**
 * Bridges the map's actor selection (MapStateProvider) up into Main, whose tab
 * buttons render outside the provider. Reports the selected actor id — and
 * `null` on deselect — so Main can route to the relevant tab on a fresh
 * selection (Inspector in general; the Character sheet when a player selects
 * their own character — see `routeToActorTab`) and gate the Inspector tab on
 * `hasSelection`. Renders nothing; only sets the tab (does not open the mobile
 * overlay panel).
 */
function InspectorTabSync({
	onSelectionChange,
}: {
	onSelectionChange: (actorId: string | null) => void;
}) {
	const context = useQuestContext();
	const campaign = CampaignUtils.getActiveCampaign(context);
	const { selectedActor, selectActor } = useMapState();
	const selectedActorId = selectedActor?.id ?? null;

	// Drop a selection the user can no longer see (e.g. the DM hid it), which
	// also closes the Inspector tab.
	const selected = selectedActorId
		? campaign.GameState.Characters.find((c) => c.Id === selectedActorId) ??
			campaign.GameState.Entities.find((e) => e.Id === selectedActorId)
		: undefined;
	const outOfSight = useOutOfSightActorIds();
	const selectionVisible =
		!selected ||
		isActorVisibleToUser(selected, context.User, campaign.RoomCode, outOfSight);
	useEffect(() => {
		if (!selectionVisible) selectActor(null);
	}, [selectionVisible, selectActor]);

	useEffect(() => {
		onSelectionChange(selectedActorId);
	}, [selectedActorId, onSelectionChange]);

	return null;
}
