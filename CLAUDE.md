# Quest-Net

Quest-Net is a real-time collaborative TTRPG (tabletop role-playing game) manager built with React, TypeScript, and Vite. It enables a DM and players to connect peer-to-peer via Trystero (WebRTC/Nostr) and run game sessions with an isometric map, character management, combat, dice rolling, and more.

## Note for Claude

The sandboxed Linux shell sees a stale/truncated view of files in this repo (bash `cat`, `wc -c`, `tsc`, etc. may show files cut off mid-line, even though the actual files on disk are intact and the Read/Write/Edit tools see them correctly). This is purely a workspace-mount issue on Claude's side. Do not try to "fix" truncated files by rewriting them through bash — the source of truth is what the file tools report. Skip running `tsc`/`vite build` from the shell to verify changes; rely on the file-tool view and let the user run the build themselves.

**Testing in the real app:** use the test kit (`test-kit/README.md`). `node test-kit/run.mjs test-kit/scenarios/smoke.mjs` runs a DM + 2 players on a ready-made "kitchen sink" campaign in ~10s. `--serve` plus `test-kit/send.mjs` keeps a live multiplayer session you can drive across many commands. Write a new scenario file for anything multiplayer you change. Run it from PowerShell.

## Tech Stack

- **React 19** with **TypeScript** (strict mode) and **React Router v7** (HashRouter)
- **Vite v7** for build/dev
- **Tailwind CSS v4** + **DaisyUI v5** for styling; configured via the `@tailwindcss/vite` Vite plugin (no PostCSS). Icons via `@iconify/tailwind4` + `@iconify/json`.
- **Three.js** (`three@0.187`) for the voxel-based 3D map (`MapScene.tsx`). Core imports: `import * as THREE from 'three'`. Addon imports (OrbitControls etc.) use `three/examples/jsm/`, **not** `three/addons/` — the `addons/` directory does not physically exist in the installed version even though it appears in the package exports map. Example: `import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'`. Use `MeshStandardMaterial` (not `MeshLambertMaterial`) for voxels — Lambert is legacy and unreliable with vertex-colored geometry in r180. (Terrain renders as one merged `BufferGeometry` per material bucket, assembled in a web worker — **not** `InstancedMesh`; see `useTerrainMeshes.ts`. The only `InstancedMesh` in the map is the transient movement-range highlight layer in `ThreeDMovementLayer.tsx`.) **Do not use Unicode box-drawing characters (e.g. `--`) in comments inside the large Three.js map files (`MapScene.tsx`, etc.)** — they can cause the Write tool to truncate the file silently; use plain ASCII `--` instead.
- **postprocessing** for post-processing effects on the 3D map
- **gsap** and **motion** for animations
- **react-rnd** for resizable/draggable UI panels
- **Trystero** (`^0.26.0`) for peer-to-peer networking (Nostr strategy by default, app ID `'quest-net'`)
- **fast-json-patch** for delta state synchronization
- **mathjs** for dice/formula evaluation
- **IndexedDB** for image binary storage and full campaign payloads; **OPFS** (Origin Private File System, via a dedicated worker) for large terrain voxel data; **localStorage** for app state (Context)

## Architecture Overview

### DM-as-Authority Model

The DM holds the canonical game state. Players send action requests over Trystero channels; the DM validates permissions, applies mutations, and broadcasts state updates. Players may apply optimistic updates locally, but the DM's broadcast is authoritative.

### State Management

A single `Context` object holds global app state and is persisted to localStorage. It holds: `User`, `Campaigns: CampaignInfo[]` (lightweight metadata only — full campaign payloads live in IndexedDB), `ActiveCampaign: Campaign | null` (the currently open campaign, unpacked from IndexedDB), `AppSettings: Record<string, string>`, `version`, `IsOptimistic?`, `SecretModes?`, and `ViewedTerrains`. The Context is backed by a **Valtio proxy** (`contextStore` in `domains/Context/contextStore.ts`), the single source of truth. **Mutation rule:** write to `contextStore` (or anything reached through it); components read via `useSnapshot`/`useQuestContext` and must never write to that readonly snapshot. The proxy's identity is stable for the app's lifetime — `hydrateContextStore()` copies a freshly loaded Context in field-by-field rather than replacing the proxy, since long-lived holders (e.g. `ActionService`) capture it once. Valtio drives fine-grained re-renders automatically from property access, replacing the old global `triggerContextUpdate()`; `forceContextRerender()` (a `renderTick` bump) is the narrow remaining broadcast for out-of-proxy data changes (e.g. terrain voxel payloads that live in OPFS, not the proxy). Transient peer presence lives in a separate `presenceStore` so ping churn never touches the persisted context. **Clone boundaries:** `structuredClone` (Worker.postMessage, IndexedDB writes) throws `DataCloneError` on a Proxy — run proxy-backed campaign/terrain data through `toPlain()` (`src/utils/toPlain.ts`) before it crosses those boundaries; JSON paths (Trystero, `JSON.stringify`) read through proxies and need no conversion. Images are stored separately in IndexedDB and exchanged over dedicated Trystero channels.

### Action System (Command Pattern)

All state mutations go through `ACTION_REGISTRY` — a map of `"domain:action"` keys to handlers with role-based permissions. `ActionService.execute()` dispatches locally for the DM or sends a request to the DM for players. This pattern enables permission checks, logging, and network serialization in one place.

Action handlers mutate the campaign **in place** through the Valtio proxy (`contextStore`), and Valtio's proxy-based tracking re-renders exactly the components that read the changed paths — no manual reference-bumping is required (the former `ActionService.bumpCampaignRefs()` was removed with the Valtio migration). The one case Valtio cannot see is data that lives **outside** the proxy — notably terrain voxel payloads stored in OPFS, where only a stub sits on the campaign; after such a change call `forceContextRerender()` so map consumers re-mesh.

### State Sync

`StateSync` broadcasts campaign state to peers using delta patches (fast-json-patch) with compression via `StateUpdateCompression`. A full-state fallback fires periodically or on desync detection. The DM's secret `Campaign.Id` is replaced with the public `RoomCode` before broadcast to players.

Players apply each update by diffing a private clone into the existing `ActiveCampaign` proxy (`compare` + `applyPatch` in `ActionService.applyPlayerStateUpdate`), never by replacing it: replacing re-proxies the whole tree and caused 200-750ms GC pauses. Never put objects StateSync still holds (its patched-in-place baseline) into the store: Valtio 2's `proxy()` adopts an object as its backing target, so later in-place edits to it bypass Valtio and the UI silently goes stale. `test-kit/scenarios/player-sync.mjs` guards convergence; `lag-spikes.mjs` measures the pauses.

### Migration System

Versioned migrations in `src/migrations/` transform saved Context objects across schema changes. On migration failure, backups are written to localStorage.

## Project Structure

```
src/
├── components/         # Reusable UI components
│   ├── Form/           # FormWrapper, FormContext (CRUD forms)
│   ├── IndexView/      # Paginated table/list with search, folders, tags
│   ├── CollectionView/ # Grid/list display for items, skills, etc.
│   ├── Map/            # Three.js 3D voxel map (MapScene, MapModeController, layer subdirs, terrain, first-person)
│   ├── Dice/           # Dice roller UI
│   ├── ui/             # Presentational primitives (Modal, SectionCard, EmptyState, etc.)
│   ├── widgets/        # Actor-data display widgets (StatBar, ActionBubbles, AttributesSection)
│   ├── effects/        # Decorative visual/text effects (ASCIIText, CircularText, PixelBlast, TextType, Waves)
│   ├── pickers/        # Modal selectors (ImagePicker, ObjectPicker, ActorPicker, UserPicker, ImpersonationPicker, TerrainPicker, StickerPicker)
│   └── editors/        # Controlled value/field editors (TagEditor, ScriptingFields, stat/action/attribute definition + cost editors, VoxelTerrainEditor, etc.)
├── domains/            # Feature domains (model + actions + UI per domain)
├── services/           # Actions/, StateSync, ImageService, SoundEffectService,
│                       #   TerrainStorageService, ImageGenerationService, etc.
├── hooks/              # usePeerTracking and reusable UI hooks
├── utils/              # DiceUtils, FolderUtils, terrain/, Audio/, LocalStorageUtilities, etc.
├── migrations/         # Version migration scripts
├── data/               # Static data (defaultVoxelStamps.ts)
└── App.tsx / index.tsx / version.ts
```

## Domains

Each domain typically has a model file (`Domain.ts`), an actions file (`DomainActions.ts`), and optional UI components (Edit, Index, Display, Modal). Key domains include:

- **Campaign** — Root container; holds roster, templates, game state, settings, logs. `Campaign.Id` is the DM's private GUID; `Campaign.RoomCode` is the public join code (max 32 chars).
- **Actor / Character / Entity** — Characters are player-controlled actors; Entities are NPCs/enemies. Both extend the Actor base (stats, actions, attributes, inventory, equipment, skills, statuses, position, color, size). `Character` additionally has `Notes: Note[]` and `CritMessage?`. **Owned actors:** any actor (character or entity) can have `OwnerId` pointing at a Character; that character's player controls it (map moves, Inspector editing, item/skill use -- not first person), it fights on the party side, and the owner always sees it. Rules (only characters own, one level deep, DM-assigned) live in `Actor/ActorOwnershipUtils.ts`; check control with `userControlsActor`/`userControlsActorId` and combat sides with `CombatUtils.getSideActors`, never by comparing `SelectedCharacters` or by "character = party, entity = enemy".
- **GameState** — Live session state: active characters/entities, combat state, scene, audio list, volume, calendar day, remaining short rests. Terrain is no longer tracked here — each actor's `Position.terrainId` determines which terrain it occupies (multi-terrain worlds).
- **Item / Skill / Status** — Templates stored on the campaign; instances slotted onto actors.
- **VoxelTerrain** — 3D voxel grid encoded as a **binary Sparse Voxel Octree (SVO)** (raw `Uint8Array` bytes; the wire, WASM codec, and storage all use bytes); voxel positions are implicit in the octree structure and colors are stored as a parallel byte stream. Supports configurable resolution (1–3 voxels per tactical unit). Has `Lighting` and `Background` properties. Large terrain voxel data is offloaded to OPFS via `TerrainStorageService` (which delegates the actual file I/O to the generic `OpfsUtilities` + a dedicated worker); the `Voxels` field may be a stub until hydrated. `Campaign.VoxelTerrains[]` holds all terrains; `GameState.VoxelTerrainId` points to the active one.
- **Terrain** — UI wrapper (Edit/Index/Display) for creating and managing VoxelTerrains.
- **Scene** — Environment and focus images for the current encounter.
- **Image** — Metadata in campaign, binary data in IndexedDB via ImageService.
- **Audio** — Background music and sound effects.
- **Log** — Categorized activity journal with visibility levels (dm/player/owner/all).
- **CampaignSetting** — Configurable stat definitions, action definitions, attribute definitions, initiative settings, calendar, rest rules, movement costs, shared inventories, terrain environment presets.
- **Combat** — Turn-based battle management. `CombatState` tracks `currentRound`, `initiativeSide` ("party" | "enemies"), and `RoundCompleted[]`. Supports party mode (sides alternate) and individual mode (every actor in one order), configured via `InitiativeSettings`.
- **Calendar** — In-world date/time tracking.
- **Scenario** — Pre-built encounters.
- **Note** — Character-level private notes (stored on `Character`, not as a standalone collection).
- **Ping** — Ephemeral animated ping markers on the map.
- **Sticker** — Emoji stickers placed on terrain surfaces.
- **SharedInventory** — Shared inventory pools accessible by multiple actors.
- **AppSetting** — User-facing app preferences (stored in `Context.AppSettings`).
- **Room** — Trystero connection wrapper (`Room` type = `ReturnType<typeof joinRoom>`).
- **Context / User** — Global app state and current user session.

## Key Components

### Map (`src/components/Map/`)

3D voxel renderer built on Three.js. `MapScene.tsx` is the root component; it owns ONE persistent scene (via `useMapSceneCore`) shared by every camera mode, so switching modes swaps only the camera/input/mode-specific layers instead of rebuilding the WebGL stack.

The five user-facing camera modes — first person, follow, isometric (`ortho`), perspective, freecam — are defined once in `src/utils/camera/CameraModes.ts`, which also owns the narrower unions each subsystem accepts (`RigCameraMode`, `ActorCameraMode`, `ActorlessRigCameraMode`), the ordered lists the UI renders, and `getCameraModeDisabledReason` — the single answer to "can this mode be selected right now, and why not", used by the dropdown, the player mobile menu, and `Main`'s fallback effect alike. The persisted setting is `AppSettings.cameraMode`.

`MapModeController.ts` hosts both camera systems (the ortho/perspective/freecam/follow `CameraRig` and a first-person eye `PerspectiveCamera`), tweens between them, and owns actor look state plus pointer-lock/keyboard input. `ActorCamera/ControlledActorLocomotion.tsx` holds the capsule-walking sim shared by first person and follow; it owns no camera and consumes a camera-relative movement yaw. Follow's orbit boom lives in `CameraRig` as a `THREE.Spherical` anchored to the followed token's rendered `THREE.Group`, which `ThreeDActorLayer` registers via `TrackedActorVisual`.

A separate `MapInteractionMode` (`world-pointer` | `actor-look`) governs pointer behaviour, because follow renders the world but takes the pointer while right click is held. Map input layers gate on that, not on the camera mode, and stay mounted either way.

The world view sets up an orthographic camera with isometric framing, OrbitControls (pan/zoom/rotate), PCFSoft shadows, post-processing effects, and custom DDA raycasting (Amanatides & Woo algorithm — no external BVH library). Map state is provided by `MapStateProvider.tsx`. The voxel terrain editor preview also renders `MapScene` (world mode, no actors). Key sub-directories:

- **Actors3D/** (`ThreeDActorLayer.tsx`) — Renders actor standees (cutout images) with selection highlights and height-dragging for Z placement.
- **Movement3D/** (`ThreeDMovementLayer.tsx`) — Movement range highlighting via shader-patched MeshStandardMaterial, Dijkstra pathfinding for movement costs, raycasting for tile selection.
- **Stickers3D/** (`ThreeDStickerLayer.tsx`) — Emoji stickers placed on terrain surfaces.
- **Pings3D/** (`ThreeDPingLayer.tsx`) — Animated ping markers.
- **Fire3D/** (`ThreeDFireLayer.tsx`) — Draws fire voxels (palette 253, whose own cube faces render invisibly) as camera-facing flame cards, with a contact glow, GPU embers and a fixed pool of flickering point lights.
- **Terrain/** — Voxel terrain geometry (`VoxelTerrainGeometryUtils.ts`, web worker `voxelGeometryWorker.ts`), named palette materials (one `MeshStandardMaterial` per special palette index: `stoneBricks240`, `water241`, `grass242`, `light243`, `wood244`, `lava245`, `glass246`, `gold247`, `silver248`, `ironBars249`, `flesh250`, `fog251` (volumetric, no surface mesh), `leaves252`, `fire253` (drawn by `Fire3D/`), plus `defaultMaterial`), and AO shader (`voxelAoShader.ts`).
- **ActorCamera/** — The controlled-actor camera modes (first person + follow): capsule controller, movement rules, pose sync, and the shared HUD. Symbols prefixed `ACTOR_`/`Actor` are shared by both modes; `FIRST_PERSON_CAMERA` is the eye camera specifically.

Supporting files: `terrainEnvironment.ts` (apply lighting/background to scene), `shadowCameraBounds.ts`, `mapPostProcessing.ts`, `threeDMapConstants.ts` (camera, lighting, shadow, controls, and material tuning constants).

Supporting utilities in `src/utils/terrain/`:
- `data/` — `VoxelDataUtils` (SVO encode/decode entry points), `voxelCodecWasm` (accessor for the WASM SVO codec; the single source of truth lives in `wasm/voxel-mesher/src/svo.rs` — there is no JS fallback, and `initVoxelCodec()` is awaited at app startup in `index.tsx`), `VoxelTerrainIndex` (spatial index, coordinate primitives — the canonical `tileKey`/`tileHeightKey` string keys and `inVoxelBounds`). The generic packed-bit helpers are in `src/utils/BitsetUtils.ts`; the draft edit-grid bounds test is `inGridBounds` in `editor/EditGridUtils.ts`.
- `editor/` — `VoxelTerrainEditorUtils`, `VoxelStampUtils`, `VoxelTerrainSelectionUtils`
- `import/` — `VoxImportUtils`
- `materials/` — `terrainMaterialRules.ts` (data-layer material rules — passability + editor swatch colors, fed by the renderer via DI at startup)
- `palette/` — `TerrainPaletteUtils` (240-color OKLch palette)
- `raycast/` — `VoxelRaycast` (Amanatides & Woo DDA, reads from occupancy bitset or `VoxelTerrainIndex`)

Movement and terrain queries live in `src/domains/VoxelTerrain/`:
- `VoxelMovementUtilities.ts` — Dijkstra movement-range pathing, standing authority (`canStandVoxel`)
- `VoxelMovementAdjacency.ts` — per-revision surface adjacency graph (pairs with the above)
- `VoxelTerrainQueries.ts` — campaign-level terrain lookup and spawn-position helpers

### FormWrapper (`src/components/Form/`)

Generic CRUD form container. Detects mode (create/edit/view) from route context, provides `FormContext` with readOnly state and dirty tracking, and renders Save/Cancel/Clone/Delete controls based on the user's role permissions.

### IndexView (`src/components/IndexView/`)

Paginated table/list for browsing domain collections. Supports search, folder navigation (via tag-based paths), bulk tag operations, selection actions, and per-item action menus. View mode persists to localStorage.

### CollectionView (`src/components/CollectionView/`)

Grid/list toggle for displaying rich items (with images, badges, descriptions, action menus). Used for inventory, skills, statuses, equipment, and similar slot-based collections.

### Pickers (`src/components/pickers/`)

Modal selectors: `ImagePicker`, `ObjectPicker`, `ActorPicker`, `UserPicker`, `ImpersonationPicker`, `TerrainPicker`, `StickerPicker`.

### Editors (`src/components/editors/`)

Controlled value/field editors (value-in / onChange-out — no direct action dispatch): `TagEditor`, `SecretModeToggle`, `ImageUpload`, `ImageGenerator` (AI image generation), `ScriptingFields` / `ScriptEditor` / `ParametersEditor`, `StatDefinitionEditor`, `StatCostEditor`, `StatOverridesEditor`, `ActionDefinitionEditor`, `ActionCostEditor`, `AttributeDefinitionEditor`, `AttributeEditor`, `InitiativeSettingsEditor`, `CalendarConfigEditor`, `MovementSettingsEditor`, `RestoreRuleEditor`, `SharedInventoriesEditor`, `OwnerEditor` (Actor.OwnerId), `VoxelTerrainEditor`.

`VoxelTerrainEditor` has two modes: **Normal** (tactical-tile paint/raise/lower/set via a 2D orthographic grid view) and **Sculpt** (voxel-level brush with shape, size, and depth range controls); supports 50-step undo history.

## Networking Details

Trystero strategy: **Nostr** (root `trystero` package defaults to Nostr in 0.24+). App ID: `'quest-net'`. Room codes are max 32 characters; anything longer is treated as a DM GUID. Action name limit: **32 bytes** (increased from 12 in pre-0.23).

Trystero channels: `actionReq`, `stateSync`, `actorPose`, `terrainDelta` (message actions), the `user` user-state slot (`room.makeUserState`), plus `imgFetch`, `imgUpload`, `terrainFetch` (`kind: "request"` request/response actions — the player's `request()` targets the DM's peerId, resolved via `ActionService.getDmPeerId()`, and the DM serves the response from its `onRequest` handler). Trystero owns request/response correlation, per-request timeouts, and binary chunking.

`terrainDelta` is the **bandwidth-optimization** counterpart to `terrainFetch`, and both live in the same `TerrainTransferService`: on a terrain voxel edit the DM broadcasts only the changed voxels, and players holding the matching base payload reconstruct the new SVO locally instead of re-pulling the full multi-MB payload. Both paths send **raw binary** rather than base64 strings (Trystero serializes/chunks `TypedArray`s natively, cutting ~33% off the wire size): `terrainFetch` responds with the SVO as a `Uint8Array` and the player re-encodes to base64 for storage + re-derives the `ContentHash` from the bytes; `terrainDelta` sends the binary delta as the top-level payload with `{ terrainId, baseHash, newHash }` riding in the action's `metadata` field (binary must be the top-level payload, so scalars travel as metadata). Delta codec entry points are `encodeDeltaBytes`/`decodeDeltaBytes`. It is purely additive — a missing, inapplicable, or hash-mismatched delta falls through to the always-correct `terrainFetch` full fetch. Both halves install hooks on the networking-free `TerrainStorageService` (`setNetworkProvider` / `setDeltaBroadcaster` / `setDeltaWaiter`); a short grace window (`setDeltaWaiter`) lets an in-flight delta beat the `ContentHash` state-sync patch before a full fetch is issued. Codec: `src/utils/terrain/data/VoxelTerrainDeltaUtils.ts`.

Peer `User` payloads live in Trystero's per-user state (`room.makeUserState("user")` in `ActionService`): each peer publishes its own User (`broadcastSelf`, deduped) and reads others with `getPeerUser(peerId)`. Trystero signs each record with the writer's verified `userId`, hands every slot to late joiners, and clears a user's slot when they leave. Trystero 0.27 removed `onPeerHandshake`; listeners are `room.onX(fn)` methods that return an unsubscribe, room errors arrive on `room.onError`, and binary payloads arrive as `Uint8Array`.

Connection recovery belongs to Trystero rather than an application watchdog — peer liveness comes from `onPeerJoin`/`onPeerLeave`/`getPeers()`, and relay sockets reconnect and re-subscribe on their own. Quest-Net does not recycle a mounted room based on peer count, elapsed time, browser wake, relay state, or application pings. The 20-second player join deadline changes UI feedback only. Pings are display-only. `usePeerTracking` may surface incomplete metadata, but never acts on it. Ping-based eviction, `useRelayWatchdog`, `useAutoReconnect`, and player-side "DM unreachable" recycling were all removed — each force-closed connections that were merely slow, which on a weak link degraded into teardown loops. See `src/DEVELOPMENT_NOTES.md` before adding any new automatic teardown.

See `src/DEVELOPMENT_NOTES.md` for full networking constraints and implementation details.

## Services (`src/services/`)

- **Actions/** — `ActionRegistry.ts`, `ActionService.ts`, `ActionServiceProvider.tsx` — the action dispatch system
- **StateSync.ts** — delta/full-state broadcast to peers
- **ImageService.ts** — IndexedDB image storage and peer transfer
- **ImageGenerationService.ts** + `imageGenerationProviders/` — AI image generation (Google Gemini Flash, OpenAI GPT-Image, Flux2Pro, Kling)
- **TerrainStorageService.ts** — stores large voxel data blobs in OPFS (via the generic `OpfsUtilities` in `src/utils/`, which runs a dedicated worker) separately from the campaign object; networking-free (transfer hooks installed by `TerrainTransferService`)
- **ActorPoseService.ts** — live actor pose overrides (synced via `actorPose` channel)
- **CampaignLoadingService.ts** — campaign load/save orchestration
- **SoundEffectService.ts** — sound effect playback

## Build & Deploy

```bash
npm run dev       # Local dev server (port 3000)
npm run build     # tsc && vite build -> build/
npm run preview   # Preview the production build locally
npm run deploy    # GitHub Pages (master branch)
npm run deploy:beta
npm run deploy:2.0
```

## Conventions

- Domain files live together: model, actions, and UI components for each domain
- All state mutations flow through the action registry — never mutate campaign state directly in components
- Mutate campaign state through the Valtio `contextStore` proxy (directly or via action handlers); never write to the readonly `useSnapshot`/`useQuestContext` value. Valtio re-renders proxy readers automatically — call `forceContextRerender()` only for out-of-proxy data (e.g. OPFS terrain payloads). Run proxy-backed data through `toPlain()` before any structured-clone boundary (workers, IndexedDB, `structuredClone`)
- Role permissions are checked via `canPerformAction(user, actionKey)`
- Images are always metadata-in-campaign, binary-in-IndexedDB
- Large terrain voxel data is always stored in OPFS via `TerrainStorageService`; never embed large `Voxels` byte blobs directly in the campaign object or localStorage
- Tags double as folder paths for hierarchical organization (via FolderUtils)
- Dice notation follows D&D conventions: `2d6`, `1d20+5`, `2d20kh1` (keep highest), etc.

## File Placement

Keep these rules consistent — splitting a concept across folders is what breeds duplicated/colliding helpers.

**Naming by responsibility** (within a domain folder):
- `XxxActions.ts` — ONLY registered `ACTION_REGISTRY` handlers (what the action system / scripting engine dispatches). No plain helpers live here.
- `XxxUtils.ts` — pure helpers/math used by actions or UI.
- `XxxService.ts` — stateful/side-effecting lifecycle (load/save/connect/join), not registry handlers.

**Utils — decide by dependency direction:**
- Imports a domain model (`Actor`, `Campaign`, `CampaignSetting`, `VoxelTerrain`, …) and is only meaningful for that domain → `src/domains/<Domain>/`.
- Pure/generic with zero domain imports (base64, IndexedDB, localStorage, URL, folders, dice, compression, camera math, color) → `src/utils/`.

**UI:**
- Whole pages/layouts/views for a single domain (`Edit`, `Index`, `Display`, `Collection`, the `Main/*` panels) → `src/domains/<Domain>/`.
- Reusable, presentation-only, or used by 2+ domains (the `ui/` primitives, `pickers/` selectors, `editors/` field editors, `widgets/` display widgets, `effects/`, `IndexView`/`CollectionView` shells) → `src/components/`. Tiebreaker: dispatches actions / bound to one domain → domain page; takes props and renders → reusable component.

Avoid duplicate/colliding filenames across folders (e.g. two `VoxelTerrainUtils.ts`) — they make imports ambiguous and invite copy-paste drift. The wiki (pure documentation) lives at `src/wiki/`, not under `src/domains/`.
