import type { MovementCell, Position } from "../Actor/Actor";
import type { Character } from "../Character/Character";
import type { Entity } from "../Entity/Entity";
import type { MovementSettings } from "../CampaignSetting/CampaignSetting";
import type { VoxelTerrain } from "./VoxelTerrain";
import { isItemEntity } from "../Item/ItemDropUtils";
import {
	getVoxelTerrainIndex,
	tileKey,
	tileHeightKey,
	type VoxelTerrainIndex,
} from "../../utils/terrain/data/VoxelTerrainIndex";
import { roundVoxelPosition } from "./VoxelTerrainQueries";
import {
	getVoxelMovementAdjacency,
	isAirCellOpen,
	isSurfaceTransitionReachable,
	VOXEL_MOVEMENT_DIRECTIONS,
	type VoxelMovementAdjacency,
} from "./VoxelMovementAdjacency";

export interface VoxelMovementTile extends MovementCell {
	cost: number;
	previous?: VoxelMovementTile;
}

export function getVoxelMovementPath(tile: VoxelMovementTile): MovementCell[] {
	const path: MovementCell[] = [];
	for (let step: VoxelMovementTile | undefined = tile; step; step = step.previous) {
		path.push({ x: step.x, y: step.y, h: step.h });
	}
	return path.reverse();
}

export interface VoxelMovementRangeResult {
	tiles: VoxelMovementTile[];
	costs: Map<string, number>;
}

class PriorityQueue<T> {
	private items: Array<{ value: T; priority: number }> = [];

	enqueue(value: T, priority: number): void {
		this.items.push({ value, priority });
		this.bubbleUp(this.items.length - 1);
	}

	dequeue(): T | undefined {
		if (this.items.length === 0) return undefined;
		if (this.items.length === 1) return this.items.pop()!.value;

		const result = this.items[0].value;
		this.items[0] = this.items.pop()!;
		this.bubbleDown(0);
		return result;
	}

	isEmpty(): boolean {
		return this.items.length === 0;
	}

	private bubbleUp(index: number): void {
		while (index > 0) {
			const parentIndex = Math.floor((index - 1) / 2);
			if (this.items[index].priority >= this.items[parentIndex].priority) break;
			[this.items[index], this.items[parentIndex]] = [
				this.items[parentIndex],
				this.items[index],
			];
			index = parentIndex;
		}
	}

	private bubbleDown(index: number): void {
		while (true) {
			const leftChild = 2 * index + 1;
			const rightChild = 2 * index + 2;
			let smallest = index;

			if (
				leftChild < this.items.length &&
				this.items[leftChild].priority < this.items[smallest].priority
			) {
				smallest = leftChild;
			}
			if (
				rightChild < this.items.length &&
				this.items[rightChild].priority < this.items[smallest].priority
			) {
				smallest = rightChild;
			}
			if (smallest === index) break;

			[this.items[index], this.items[smallest]] = [
				this.items[smallest],
				this.items[index],
			];
			index = smallest;
		}
	}
}

export function isVoxelTileInBounds(
	terrain: VoxelTerrain,
	x: number,
	y: number
): boolean {
	return x >= 0 && x < terrain.Width && y >= 0 && y < terrain.Length;
}

export function shouldRestrictPlayerMovementToRange(
	userRole: "dm" | "player" | undefined,
	isCombatActive: boolean,
	movementSettings?:
		| Pick<MovementSettings, "restrictPlayerMovementToRange">
		| null
): boolean {
	return (
		userRole === "player" &&
		isCombatActive &&
		(movementSettings?.restrictPlayerMovementToRange ?? false)
	);
}

// ---------------------------------------------------------------------------
// Shared actor physics: the single "where can an actor STAND" authority
// (`canStandVoxel`), consumed by both movement-range pathing (below) and DM-side
// position validation/repair. Two distinct geometric notions feed it, and
// keeping them separate is what makes flyer-standable a superset of
// walker-standable by construction:
//
//   - SURFACE (`allSurfaces`): footing at rules-height h -- at least half the
//     tile's sub-columns have an exposed top there with a full body
//     (ACTOR_BODY_HEIGHT_TILES) of headroom. This is where a non-flyer can put
//     its feet.
//   - AIR (`isAirCellOpen`): at least half the tile's sub-columns are clear for a
//     full body from h up. The flyer's open-air hover test.
//
// Standing rule:
//   - non-flyer: SURFACE(h)
//   - flyer:     AIR(h) OR SURFACE(h)  (open air, or anywhere a walker can stand)
//
// Because SURFACE(h) appears in the flyer clause, every tile a walker can stand
// on a flyer can stand on too. Moving between tiles additionally needs the body
// to fit through the crossing (`isSurfaceTransitionReachable`). Actor size plays no part
// here -- it is purely visual.
// ---------------------------------------------------------------------------

/**
 * Whether a flyer may occupy the rules cell at (x, y, h): true in open air
 * (`isAirCellOpen`) OR on any walkable surface (`allSurfaces`). The surface
 * clause is what guarantees flyer-standable >= walker-standable even where a
 * fractional floor pokes into the air cell. Callers in the Dijkstra hot loop
 * must have already bounds/height-checked (x, y, h).
 */
function isFlyerStandableCell(
	index: VoxelTerrainIndex,
	x: number,
	y: number,
	h: number
): boolean {
	if (isAirCellOpen(index, x, y, h)) return true;
	return (index.allSurfaces.get(tileKey(x, y)) ?? []).includes(h);
}

/**
 * Highest rules-height an actor may occupy on this terrain. Matches the bound
 * used by position validation so pathing and validation agree on the ceiling.
 */
export function getMaxActorHeight(
	terrain: VoxelTerrain,
	index: VoxelTerrainIndex
): number {
	return Math.ceil(Math.max(terrain.Height, index.maxSurfaceHeight));
}

/**
 * The single standing authority. A non-flyer stands exactly on detected
 * surfaces (`allSurfaces`); a flyer stands on those surfaces OR hovers in any
 * open cell (`isFlyerStandableCell`). Flyer-standable is therefore a superset of
 * walker-standable by construction. (Moving between tiles is governed
 * separately by `isSurfaceTransitionReachable` in VoxelMovementAdjacency.)
 */
export function canStandVoxel(
	terrain: VoxelTerrain,
	index: VoxelTerrainIndex,
	x: number,
	y: number,
	h: number,
	canFly: boolean
): boolean {
	if (!isVoxelTileInBounds(terrain, x, y)) return false;
	if (h < 0 || h > getMaxActorHeight(terrain, index)) return false;

	if (canFly) return isFlyerStandableCell(index, x, y, h);

	// Non-flyer: feet must land on an exposed surface at this rules height. A
	// detected surface is always standable -- no separate clearance gate.
	return (index.allSurfaces.get(tileKey(x, y)) ?? []).includes(h);
}

export function isVoxelTileOccupiedAtHeight(
	x: number,
	y: number,
	h: number,
	characters: Character[],
	entities: Entity[],
	excludeActorId?: string
): boolean {
	for (const character of characters) {
		if (character.Id === excludeActorId) continue;
		const position = roundVoxelPosition(character.Position);
		if (position.x === x && position.y === y && position.h === h) {
			return true;
		}
	}

	for (const entity of entities) {
		if (entity.Id === excludeActorId) continue;
		if (isItemEntity(entity)) continue;
		const position = roundVoxelPosition(entity.Position);
		if (position.x === x && position.y === y && position.h === h) {
			return true;
		}
	}

	return false;
}

export function canOccupyVoxelTile(
	terrain: VoxelTerrain,
	position: Position,
	characters: Character[],
	entities: Entity[],
	excludeActorId?: string
): boolean {
	const normalized = roundVoxelPosition(position);
	if (!isVoxelTileInBounds(terrain, normalized.x, normalized.y)) return false;

	return !isVoxelTileOccupiedAtHeight(
		normalized.x,
		normalized.y,
		normalized.h,
		characters,
		entities,
		excludeActorId
	);
}

function getHeightCost(heightDiff: number, heightCostLookup: number[]): number {
	if (heightDiff <= 0) return 0;
	const lookupIndex = Math.min(heightDiff - 1, heightCostLookup.length - 1);
	return heightCostLookup[lookupIndex] ?? 0;
}

function getMoveSpeedBudget(moveSpeed: number | undefined | null): number {
	const value = Number(moveSpeed);
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function calculateVoxelMovementRange(
	terrain: VoxelTerrain,
	from: Position,
	moveSpeed: number,
	canFly: boolean,
	movementSettings: Pick<
		MovementSettings,
		"heightCostLookup" | "flyingIgnoresHeight"
	>,
	trackPath = false
): VoxelMovementRangeResult {
	const start = roundVoxelPosition(from);
	const budget = getMoveSpeedBudget(moveSpeed);
	// costs and bestTiles are keyed by (x,y,h) so multiple heights per column
	// (a flier's ladder, or stacked surfaces) are tracked independently.
	const costs = new Map<string, number>();
	const bestTiles = new Map<string, VoxelMovementTile>();

	if (!isVoxelTileInBounds(terrain, start.x, start.y)) {
		return { tiles: [], costs };
	}

	const index = getVoxelTerrainIndex(terrain);
	const maxActorHeight = getMaxActorHeight(terrain, index);
	// Non-flyers traverse the cached surface adjacency graph; flyers flood through
	// any cell they can stand in (open air or a walkable surface, see
	// isFlyerStandableCell) at any height and never touch it.
	const adjacency: VoxelMovementAdjacency | null = canFly
		? null
		: getVoxelMovementAdjacency(terrain);

	const startTile = { x: start.x, y: start.y, h: start.h, cost: 0 };
	const startKey = tileHeightKey(start.x, start.y, start.h);
	bestTiles.set(startKey, startTile);
	costs.set(startKey, 0);

	if (budget <= 0) {
		return { tiles: Array.from(bestTiles.values()), costs };
	}

	const queue = new PriorityQueue<VoxelMovementTile>();
	queue.enqueue(startTile, 0);

	const relax = (previous: VoxelMovementTile, nx: number, ny: number, nh: number, newCost: number) => {
		if (newCost > budget) return;
		const nextKey = tileHeightKey(nx, ny, nh);
		const existingCost = costs.get(nextKey);
		if (existingCost !== undefined && existingCost <= newCost) return;
		const tile: VoxelMovementTile = { x: nx, y: ny, h: nh, cost: newCost };
		if (trackPath) tile.previous = previous;
		costs.set(nextKey, newCost);
		bestTiles.set(nextKey, tile);
		queue.enqueue(tile, newCost);
	};

	// Vertical cost for a flier to occupy rules-height `h`, measured as the NET
	// ascent above the start height the flood originates from. When
	// `flyingIgnoresHeight` is on, climbing is capped at 1 per height level while
	// still respecting cheaper lookup formulas: total climb cost is
	// min(lookup(dh), dh). When off, a flier pays the normal height-cost lookup.
	// Dropping back toward (or below) the start costs nothing. The ladder edges
	// below add the per-level increment of this total so a contiguous climb
	// telescopes exactly to it.
	const verticalCostAtHeight = (h: number): number => {
		const netAscent = Math.max(0, h - start.h);
		if (netAscent === 0) return 0;
		const lookupCost = getHeightCost(
			netAscent,
			movementSettings.heightCostLookup
		);
		return movementSettings.flyingIgnoresHeight
			? Math.min(lookupCost, netAscent)
			: lookupCost;
	};

	while (!queue.isEmpty()) {
		const current = queue.dequeue()!;
		const currentCost = current.cost;
		if (bestTiles.get(tileHeightKey(current.x, current.y, current.h)) !== current) continue;

		if (canFly) {
			// Lateral flight: step to any standable neighbor cell at the current
			// altitude for the flat lateral cost. A flier can be in open air OR on
			// any walkable surface (isFlyerStandableCell), so it crosses gaps,
			// passes over walls at height, and -- crucially -- can step onto the
			// same surface tiles a walker uses even where those cells are not
			// whole-tile-clear. Altitude changes are the vertical "ladder" below.
			for (let d = 0; d < VOXEL_MOVEMENT_DIRECTIONS.length; d++) {
				const { dx, dy } = VOXEL_MOVEMENT_DIRECTIONS[d];
				const nx = current.x + dx;
				const ny = current.y + dy;
				if (!isVoxelTileInBounds(terrain, nx, ny)) continue;
				if (
					isFlyerStandableCell(index, nx, ny, current.h) &&
					isSurfaceTransitionReachable(index, current.x, current.y, current.h, nx, ny, current.h)
				) {
					relax(current, nx, ny, current.h, currentCost + 1);
				}
			}

			// Vertical flight: the "ladder". Ascend/descend one rules-height at a
			// time through clear cells in the current column. Each edge charges the
			// increment of the net-ascent cost (clamped non-negative); descending
			// yields a non-positive delta, i.e. free.
			for (const dh of [1, -1]) {
				const nh = current.h + dh;
				if (nh < 0 || nh > maxActorHeight) continue;
				if (isFlyerStandableCell(index, current.x, current.y, nh)) {
					const stepCost = Math.max(
						0,
						verticalCostAtHeight(nh) - verticalCostAtHeight(current.h)
					);
					relax(current, current.x, current.y, nh, currentCost + stepCost);
				}
			}

			continue;
		}

		// Non-flyer: surface-to-surface transitions from the cached adjacency
		// graph (lazily built per terrain revision). Each cardinal step lands on
		// a reachable neighbor surface; climbing up to it pays the height cost,
		// dropping down is free.
		const neighborsByDirection = adjacency!.getNeighborsByDirection(
			current.x,
			current.y,
			current.h
		);

		for (let d = 0; d < VOXEL_MOVEMENT_DIRECTIONS.length; d++) {
			const { dx, dy } = VOXEL_MOVEMENT_DIRECTIONS[d];
			const nx = current.x + dx;
			const ny = current.y + dy;
			if (!isVoxelTileInBounds(terrain, nx, ny)) continue;

			for (const neighbor of neighborsByDirection[d]) {
				let stepCost = 1;
				const heightDiff = neighbor.h - current.h;
				if (heightDiff > 0) {
					stepCost += getHeightCost(
						heightDiff,
						movementSettings.heightCostLookup
					);
				}
				relax(current, nx, ny, neighbor.h, currentCost + stepCost);
			}
		}
	}

	return { tiles: Array.from(bestTiles.values()), costs };
}

export function calculateVoxelRemainingMovementRange(
	terrain: VoxelTerrain,
	current: Position,
	turnStart: Position | undefined,
	moveSpeed: number,
	canFly: boolean,
	movementSettings: Pick<
		MovementSettings,
		"heightCostLookup" | "flyingIgnoresHeight"
	>
): VoxelMovementRangeResult | null {
	if (!turnStart) return null;

	const normalizedCurrent = roundVoxelPosition(current);
	const startRange = calculateVoxelMovementRange(
		terrain,
		turnStart,
		moveSpeed,
		canFly,
		movementSettings
	);
	const spentCost = startRange.costs.get(
		tileHeightKey(normalizedCurrent.x, normalizedCurrent.y, normalizedCurrent.h)
	);

	if (spentCost === undefined) return null;

	const remainingBudget = getMoveSpeedBudget(moveSpeed) - spentCost;
	if (remainingBudget <= 0) {
		return {
			tiles: [
				{
					...normalizedCurrent,
					cost: 0,
				},
			],
			costs: new Map([[
				tileHeightKey(normalizedCurrent.x, normalizedCurrent.y, normalizedCurrent.h),
				0,
			]]),
		};
	}

	return calculateVoxelMovementRange(
		terrain,
		normalizedCurrent,
		remainingBudget,
		canFly,
		movementSettings
	);
}
