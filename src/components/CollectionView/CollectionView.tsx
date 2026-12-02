// components/CollectionView/CollectionView.tsx

import { useState, useEffect, useRef } from "react";
import { ImageDisplay } from "../../domains/Image/ImageDisplay";
import { useIsMobile } from "../../hooks/useIsMobile";
import { LocalStorageUtilities } from "../../utils/LocalStorageUtilities";
import { ToggleButton } from "../ui/ToggleButton";
import { EmptyState } from "../ui/EmptyState";

// ============================================================================
// TYPES
// ============================================================================

export interface CollectionViewItem {
	id: string;
	label: string; // Main name/title
	details?: string; // Secondary info (e.g., "3/5 uses")
	description?: string; // Longer description text
	imageId?: string; // Image to display
	icon?: string; // Fallback icon if no image
	iconColor?: string; // Icon color
	badge?: string; // Small badge text (e.g., "∞", "2 turns")
	badgeColor?: string; // Badge color (DaisyUI classes: badge-primary, badge-success, etc.)
	quantity?: number; // Stack size; shown as "×N" when above 1
	/** Uses left / max (max omitted = unlimited); shown as a badge in the grid image. */
	uses?: { left: number; max?: number };
	actions?: CollectionAction[];
	/** Draws the entry with a primary border (e.g. while its targeting is active). */
	highlighted?: boolean;
	/** Timestamp of the user's last use of this entry; pulses the entry once. */
	pulseAt?: number;
	onClick?: () => void; // Optional click handler for the item itself
	onEdit?: () => void; // When set, renders a floating edit button (caller gates visibility)
}

export interface CollectionAction {
	label: string;
	icon?: string;
	onClick: () => void;
	disabled?: boolean;
	variant?: "primary" | "secondary" | "error" | "ghost";
	outline?: boolean;
}

interface CollectionViewProps {
	items: CollectionViewItem[];
	title: string;
	description?: string;
	emptyMessage?: string;
	viewModeKey: string; // for localStorage (e.g., "inventory-view")
	searchEnabled?: boolean;
	searchPlaceholder?: string;
	/** Noun used in the count text, e.g. { singular: "skill", plural: "skills" }. Defaults to item/items. */
	itemNoun?: { singular: string; plural: string };
	/** Grid cards show only the name (description as its tooltip), badges and actions. */
	compactGrid?: boolean;
}

type ViewMode = "grid" | "list";
type SortOrder = "newest" | "oldest";

// ============================================================================
// MAIN COMPONENT
// ============================================================================

export function CollectionView({
	items,
	title,
	description,
	emptyMessage = "No items to display",
	viewModeKey,
	searchEnabled = false,
	searchPlaceholder = "Search...",
	itemNoun = { singular: "item", plural: "items" },
	compactGrid = false,
}: CollectionViewProps) {
	const isMobile = useIsMobile();
	const [searchQuery, setSearchQuery] = useState("");
	const [viewMode, setViewMode] = useState<ViewMode>(() => {
		try {
			return (localStorage.getItem(viewModeKey) as ViewMode) || "grid";
		} catch {
			return "grid";
		}
	});

	const sortKey = `${viewModeKey}-sort`;
	const [sortOrder, setSortOrder] = useState<SortOrder>(() => {
		try {
			return (localStorage.getItem(sortKey) as SortOrder) || "newest";
		} catch {
			return "newest";
		}
	});

	// Persist view mode changes (best-effort; saveString handles its own errors)
	useEffect(() => {
		LocalStorageUtilities.saveString(viewModeKey, viewMode);
	}, [viewMode, viewModeKey]);

	// Persist sort order changes
	useEffect(() => {
		LocalStorageUtilities.saveString(sortKey, sortOrder);
	}, [sortOrder, sortKey]);

	// Filter items by search query
	const filteredItemsUnsorted = searchQuery.trim()
		? items.filter((item) =>
				item.label.toLowerCase().includes(searchQuery.toLowerCase())
		  )
		: items;

	// Apply sort order
	const filteredItems = sortOrder === "newest"
		? [...filteredItemsUnsorted].reverse()
		: filteredItemsUnsorted;

	// On mobile, always use list view regardless of stored preference.
	const effectiveViewMode: ViewMode = isMobile ? "list" : viewMode;

	// Format count text
	const countText = searchQuery.trim() && filteredItems.length !== items.length
		? `${filteredItems.length} of ${items.length} ${itemNoun.plural}`
		: `${items.length} ${items.length === 1 ? itemNoun.singular : itemNoun.plural}`;

	return (
		<div className="space-y-4">
			{/* Header */}
			<div className="flex justify-between items-center">
				<div>
					<div className="flex items-center gap-2">
						<h2 className="text-2xl font-bold">{title}</h2>
						<span className="opacity-70">• {countText}</span>
					</div>
					{description && (
						<p className="opacity-70">{description}</p>
					)}
				</div>

				{/* View Mode Toggle + Sort Toggle */}
				<div className="flex gap-2">
					{/* Sort Order Toggle */}
					<button
						onClick={() => setSortOrder(sortOrder === "newest" ? "oldest" : "newest")}
						className="btn btn-sm btn-ghost tooltip tooltip-bottom"
						data-tip={sortOrder === "newest" ? "Newest first" : "Oldest first"}
						aria-label={`Sort: ${sortOrder === "newest" ? "Newest first" : "Oldest first"}`}
					>
						<span className={`${sortOrder === "newest" ? "icon-[mdi--sort-descending]" : "icon-[mdi--sort-ascending]"} w-5 h-5`} />
					</button>

					{!isMobile && (
						<>
							<ToggleButton
								active={viewMode === "grid"}
								quiet
								onClick={() => setViewMode("grid")}
								className="btn-sm"
								title="Grid view"
							>
								<span className="icon-[mdi--grid] w-5 h-5" />
							</ToggleButton>
							<ToggleButton
								active={viewMode === "list"}
								quiet
								onClick={() => setViewMode("list")}
								className="btn-sm"
								title="List view"
							>
								<span className="icon-[mdi--view-list] w-5 h-5" />
							</ToggleButton>
						</>
					)}
				</div>
			</div>
			{/* Search */}
			{searchEnabled && (
				<div className="flex gap-2">
					<input
						type="text"
						placeholder={searchPlaceholder}
						value={searchQuery}
						onChange={(e) => setSearchQuery(e.target.value)}
						className="input input-bordered flex-1"
					/>
					{searchQuery && (
						<button
							onClick={() => setSearchQuery("")}
							className="btn btn-ghost"
							aria-label="Clear search"
						>
							<span className="icon-[mdi--close] w-5 h-5" />
						</button>
					)}
				</div>
			)}

			{/* Content */}
			{filteredItems.length === 0 ? (
				<EmptyState
					bordered
					icon={searchQuery ? "icon-[mdi--magnify-close]" : "icon-[mdi--inbox-outline]"}
					title={searchQuery ? `No ${itemNoun.plural} match your search` : emptyMessage}
				>
					{searchQuery && "Try a different search term"}
				</EmptyState>
			) : effectiveViewMode === "grid" ? (
				<div className="flex flex-wrap gap-4 justify-between">
					{filteredItems.map((item) => (
						<CollectionCard key={item.id} item={item} compact={compactGrid} />
					))}
					{/* Ghost divs to align last row left */}
					{[...Array(10)].map((_, i) => (
						<div key={`ghost-${i}`} className="w-64" aria-hidden="true" />
					))}
				</div>
			) : (
				<div className="space-y-2">
					{filteredItems.map((item) => (
						<CollectionRow key={item.id} item={item} />
					))}
				</div>
			)}
		</div>
	);
}

// ============================================================================
// EDIT BUTTON (floating, top-right of an entry)
// ============================================================================

interface EditButtonProps {
	onEdit: () => void;
	label: string;
}

function EditButton({ onEdit, label }: EditButtonProps) {
	return (
		<button
			onClick={(e) => {
				e.stopPropagation();
				onEdit();
			}}
			className="btn btn-xs btn-circle btn-neutral absolute top-2 right-2 z-10"
			aria-label={`Edit ${label}`}
			title="Edit"
		>
			<span className="icon-[mdi--pencil] w-4 h-4" />
		</button>
	);
}

// ============================================================================
// ACTION BUTTONS + USE FEEDBACK (shared by card and row)
// ============================================================================

function actionClass(action: CollectionAction): string {
	const variant =
		action.variant === "primary"
			? "btn-primary"
			: action.variant === "secondary"
			? "btn-secondary"
			: action.variant === "error"
			? "btn-error"
			: action.outline
			? ""
			: "btn-ghost";
	return `btn btn-sm ${variant}${action.outline ? " btn-outline" : ""}`;
}

/** One-shot ring around the entry right after the user used it (~0.8s). */
function UsePulse({ at }: { at?: number }) {
	if (!at || Date.now() - at > 800) return null;
	return (
		<span
			key={at}
			className="absolute inset-0 rounded-box pointer-events-none animate-slot-pulse"
			aria-hidden="true"
		/>
	);
}

/** Re-keys when uses go down, so the badge replays its pop animation. */
function useUsesPopKey(left: number | undefined): number {
	const [popKey, setPopKey] = useState(0);
	const prev = useRef(left);
	useEffect(() => {
		if (left !== undefined && prev.current !== undefined && left < prev.current) {
			setPopKey((k) => k + 1);
		}
		prev.current = left;
	}, [left]);
	return popKey;
}

// ============================================================================
// COLLECTION CARD (Grid View)
// ============================================================================

interface CollectionCardProps {
	item: CollectionViewItem;
	compact: boolean;
}

function CollectionCard({ item, compact }: CollectionCardProps) {
	const popKey = useUsesPopKey(item.uses?.left);
	const outOfUses = item.uses?.left === 0;

	const handleCardClick = (e: React.MouseEvent) => {
		// Don't trigger if clicking on action buttons
		if ((e.target as HTMLElement).closest("button")) {
			return;
		}
		item.onClick?.();
	};

	return (
		<div
			className={`card relative bg-base-100 border-2 w-64 ${
				item.highlighted ? "border-primary ring-3 ring-primary/20" : "border-base-300"
			} ${
				item.onClick ? "cursor-pointer hover:border-primary transition-colors" : ""
			}`}
			onClick={item.onClick ? handleCardClick : undefined}
		>
			<UsePulse at={item.pulseAt} />
			<figure className="px-4 pt-4 relative">
				{/* Badge — top-right normally, shifted left when the edit button claims the corner */}
				{item.badge && (
					<div
						className={`absolute top-2 ${
							item.onEdit ? "left-2" : "right-2"
						} z-10`}
					>
						<span
							className={`badge ${item.badgeColor || "badge-neutral"} badge-sm`}
						>
							{item.badge}
						</span>
					</div>
				)}

				{/* Floating edit button in top-right corner */}
				{item.onEdit && (
					<EditButton onEdit={item.onEdit} label={item.label} />
				)}

				{/* Square container with fixed aspect ratio */}
				<div
					className={`w-full aspect-square bg-base-200 rounded-lg overflow-hidden flex items-center justify-center transition-opacity ${
						outOfUses ? "opacity-50" : ""
					}`}
				>
					{item.imageId ? (
						<ImageDisplay
							imageId={item.imageId}
							className="w-full h-full object-cover object-top"
							style={{ overflowClipMargin: "unset" }}
							alt={item.label}
						/>
					) : item.icon ? (
						<span
							className={`${item.icon} w-24 h-24`}
							style={item.iconColor ? { color: item.iconColor } : undefined}
						/>
					) : (
						<span className="icon-[mdi--image-off] w-12 h-12 opacity-70"></span>
					)}
				</div>
				{item.uses && (
					<span
						key={popKey}
						className={`badge badge-sm font-bold absolute bottom-2 left-6 z-10 ${
							outOfUses ? "badge-ghost text-base-content/60" : "badge-neutral"
						} ${popKey ? "animate-uses-pop" : ""}`}
						title="Uses left"
					>
						{item.uses.left}/{item.uses.max ?? "∞"}
					</span>
				)}
				{item.quantity !== undefined && item.quantity > 1 && (
					<span className="badge badge-neutral font-bold absolute bottom-2 right-6 z-10">
						×{item.quantity}
					</span>
				)}
			</figure>

			<div className={compact ? "px-4 pt-2 pb-4" : "px-4 py-1"}>
				<h3
					className={
						compact
							? "font-bold text-base text-center truncate"
							: "card-title text-center justify-center text-base"
					}
					title={compact ? item.description || item.label : undefined}
				>
					{item.label}
				</h3>

				{!compact && (
					<>
						{/* Details */}
						{item.details && (
							<p className="text-md text-center">{item.details}</p>
						)}

						{/* Description - fixed height with ellipsis */}
						<div className="min-h-10">
							{item.description && (
								<p className="text-sm text-center line-clamp-2 opacity-70">
									{item.description}
								</p>
							)}
						</div>
					</>
				)}

				{/* Actions — one row: the first grows, the rest are icon-only squares */}
				{item.actions && item.actions.length > 0 && (
					<div className="flex gap-2 mt-2">
						{item.actions.map((action, index) => {
							const iconOnly = index > 0 && !!action.icon;
							return (
								<button
									key={index}
									onClick={(e) => {
										e.stopPropagation();
										action.onClick();
									}}
									disabled={action.disabled}
									className={`${actionClass(action)} ${
										iconOnly ? "btn-square" : "flex-1"
									}`}
									title={action.label}
									aria-label={action.label}
								>
									{action.icon && (
										<span className={`${action.icon} w-4 h-4`} />
									)}
									{!iconOnly && action.label}
								</button>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// COLLECTION ROW (List View)
// ============================================================================

interface CollectionRowProps {
	item: CollectionViewItem;
}

function CollectionRow({ item }: CollectionRowProps) {
	const handleRowClick = (e: React.MouseEvent) => {
		// Don't trigger if clicking on action buttons
		if ((e.target as HTMLElement).closest("button")) {
			return;
		}
		item.onClick?.();
	};

	return (
		<div
			className={`card card-side bg-base-100 border-2 p-4 relative ${
				item.highlighted ? "border-primary ring-3 ring-primary/20" : "border-base-300"
			} ${
				item.onClick ? "cursor-pointer hover:border-primary transition-colors" : ""
			}`}
			onClick={item.onClick ? handleRowClick : undefined}
		>
			<UsePulse at={item.pulseAt} />
			{/* Floating edit button in top-right corner */}
			{item.onEdit && (
				<EditButton onEdit={item.onEdit} label={item.label} />
			)}

			<div className="flex gap-4 flex-1 items-center">
				{/* Image/Icon */}
				<div
					className={`w-32 h-32 bg-base-200 rounded-lg overflow-hidden flex items-center justify-center shrink-0 transition-opacity ${
						item.uses?.left === 0 ? "opacity-50" : ""
					}`}
				>
					{item.imageId ? (
						<ImageDisplay
							imageId={item.imageId}
							className="w-full h-full object-cover object-top"
							alt={item.label}
						/>
					) : item.icon ? (
						<span
							className={`${item.icon} w-12 h-12`}
							style={item.iconColor ? { color: item.iconColor } : undefined}
						/>
					) : (
						<span className="icon-[mdi--image-off] w-8 h-8 opacity-70"></span>
					)}
				</div>

				{/* Content */}
				<div className="flex-1 min-w-0">
					<div className="flex items-center gap-2 mb-1">
						<h3 className="font-bold text-lg">{item.label}</h3>
						{item.quantity !== undefined && item.quantity > 1 && (
							<span className="badge badge-neutral badge-sm font-bold">
								×{item.quantity}
							</span>
						)}
						{item.badge && (
							<span
								className={`badge ${item.badgeColor || "badge-neutral"} badge-sm`}
							>
								{item.badge}
							</span>
						)}
					</div>

					{item.details && (
						<p className="text-sm opacity-70 mb-1">{item.details}</p>
					)}

					{item.description && (
						<p className="text-sm opacity-70 line-clamp-2">
							{item.description}
						</p>
					)}
				</div>

				{/* Actions */}
				{item.actions && item.actions.length > 0 && (
					<div className="flex gap-2 shrink-0">
						{item.actions.map((action, index) => (
							<button
								key={index}
								onClick={(e) => {
									e.stopPropagation();
									action.onClick();
								}}
								disabled={action.disabled}
								className={actionClass(action)}
								title={action.label}
								aria-label={action.label}
							>
								{action.icon && (
									<span className={`${action.icon} w-4 h-4`} />
								)}
								<span className="hidden sm:inline ml-1">{action.label}</span>
							</button>
						))}
					</div>
				)}
			</div>
		</div>
	);
}
