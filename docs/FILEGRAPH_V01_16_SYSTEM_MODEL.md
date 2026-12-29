# FILEGRAPH V01.16 — System Modeling & Engineering Architecture

> **Status**: Authoritative engineering specification for Filegraph V01.16 (BRAUN // GRAPH-01).
> **Design Principle**: Classification is not organization. A plan is not execution. Execution is not success until verified. A graph node is not the physical file.

---

## 0. Repository Audit & Preservation Baseline (V01_15 → V01_16)

### Existing Capabilities Preserved
- **Stack**: React 19, TypeScript, Vite 8 (`"type": "module"`), Tailwind CSS 4, HTML5 2D `<canvas>`.
- **Visual System**: Dieter Rams (`RAMS`) and 1980s Phosphor (`CRT-80`) themes, floating `ControlPanel`, right `NodeInspector`, bottom-left `ClarificationDeck`, `HandOrganizeArena` (with offline glass marble Web Audio), and `SettingsModal`.
- **Classification Dimensions**: Orthogonal 5 `DomainLayer` values (`FILES_ASSETS`, `KNOWLEDGE`, `TASKS_PROJECTS`, `TOOLS_SYSTEMS`, `ARCHIVE_BACKUP`), PARA spine (`PROJECT | AREA | RESOURCE | ARCHIVE`), GTD states, Johnny Decimal codes, DAM metadata, tags, and learned `FolderRule`s.
- **Persistence**: Multi-vault IndexedDB (`braun_graph_01_db`) with `localStorage` fallback, `handles` store for `FileSystemDirectoryHandle`, migration recovery snapshots, JSON import/export, and `.braun-graph.json` sidecar backup.
- **Security**: Strict offline CSP, loopback-only Ollama (`http://127.0.0.1` / `http://localhost`), untrusted JSON sanitization, human-lock immutability.

### V01_15 Gaps Addressed in V01_16
1. **Vite ESM Compatibility**: `vite.config.ts` used CommonJS `__dirname` inside an ESM package (`"type": "module"`).
2. **Unbounded Persistent Resumable Scanning**: Fixed `MAX_SCAN_FILES = 2500` ceiling replaced by batched, checkpointed, IndexedDB-backed incremental scanning with pause, resume, cancel, and post-reload recovery.
3. **Bounded Five-Layer Graph Geometry & Large-Graph Rendering**: `ForceGraphSimulation` had unbounded density-scaled repulsion causing coordinate divergence at high node counts; `GraphCanvas` lacked viewport frustum culling, edge budgeting/aggregation, and stable wide-range zoom bounds (`0.05`–`5.0`).
4. **Real Five-Layer Physical Organization**: `DomainLayer` values mapped to explicit, user-configurable physical destination folders under a user-selected organization root, wired to validated operation plans, real filesystem execution, post-move verification, graph path updates, and persistent operation journals.
5. **Explicit Deletion & Trash Semantics**: Separated **Remove from Graph** (metadata-only, file remains on disk), **Move to Vault Trash (`.braun-trash`)** (physical reversible move with honest disclosure that browsers cannot access the native OS Recycle Bin), and **Delete Permanently** (explicit confirmation, physical removal, verified non-existence, non-reversible).
6. **In-App Operation Execution, Verification, Rollback & Recovery**: Connected `operationPlanner.ts` to a real File System Access API executor (`filesystemOps.ts`), operation journal, LIFO verified rollback, and post-restart idempotent recovery.
7. **Component Orchestration Cleanup**: Extracted pure viewport math (`viewportMath.ts`), filesystem execution/verification/rollback (`filesystemOps.ts`), and scan/operation recovery (`scanRecovery.ts`) out of oversized React components.

---

## 2.1 Process Modeling

### Complete 20-Stage Operational Lifecycle

| # | Stage | Inputs | Outputs | Decision / Failure / Recovery Path |
|---|-------|--------|---------|------------------------------------|
| 1 | Workspace Selection | User vault selection or directory mount | Active `Workspace` / `Vault` | Missing vault → clean `UNMOUNTED` screen |
| 2 | Folder Permission Acquisition | `FileSystemDirectoryHandle` | `PermissionState` (`read` / `readwrite`) | `denied` → surface explicit prompt; never simulate success |
| 3 | Initial Scan | Mounted handle, `FolderRule[]`, preserved map | `ScanSession` (`CREATED → RUNNING`), initial `ScanCheckpoint` | Handle invalid → `FAILED` with permission re-acquire |
| 4 | Incremental File Discovery | Directory tree / `FileList`, prior checkpoint | Batched `DiscoveredFileEntry[]` (unbounded) | Ignored dirs skipped; pause/cancel yields cleanly |
| 5 | Metadata Extraction | File handle | `FileMetadata`, content `fingerprint`, `assetId` | Unreadable file → node `FAILED` (session continues) |
| 6 | Content Extraction | Bounded byte slices (`8KB` text, bounded binary headers/XMP) | `ContentRepresentation[]` | Oversize/corrupt → `SKIPPED` or `FAILED` rep; metadata intact |
| 7 | Evidence Collection | Representations + metadata | Provenance-tagged `ExtractedFact[]` | Never promotes inference to observed fact |
| 8 | Classification | Facts, `FolderRule[]`, preserved human locks, optional local Ollama | `ClassificationDecision[]`, `FileProcessingState` | Conflict → `NEEDS_REVIEW`; human lock never overwritten |
| 9 | Five-Layer Assignment | `DomainLayer` + `OrganizationConfig` destination map | Intended physical destination + `organizationStatus` | Already in target folder → `ORGANIZED` (no-op) |
| 10 | Relationship Discovery | Active `FileNode[]`, `ManualLink[]`, existing `SemanticRelationship[]` | Deduplicated typed relationships + anomalies | Contradictory cycles / weak signals → `NEEDS_REVIEW` |
| 11 | Human Review | Prioritized `ReviewTask[]` (`CONFLICT`, `OPERATION`, `CLASSIFICATION`, `RELATIONSHIP`) | Verified classifications, accepted/rejected links | User resolves or dismisses with audit record |
| 12 | Operation Planning | Classified/selected nodes, `OrganizationConfig`, target root | `OperationPlan` (`DRAFT`) + `OperationItem[]` | Zero changes needed → empty summary, no mutation |
| 13 | Operation Validation | `OperationPlan`, live filesystem/workspace state | `VALIDATING → READY` or `DRAFT` with conflicts | Collision, traversal, missing source, lock conflict → `CONFLICT` |
| 14 | Human Approval | Validated zero-conflict `READY` / `AWAITING_APPROVAL` plan | `APPROVED` (`approvedBy: 'HUMAN'`) | AI/SYSTEM approval strictly forbidden |
| 15 | Filesystem Execution | `APPROVED` plan + `readwrite` directory handle | `EXECUTING`, per-item `OperationResult` + `OperationJournalEntry` | Permission lost or mid-batch interruption → recoverable state |
| 16 | Filesystem Verification | Executed destination + source handles | `VERIFYING` (size + fingerprint check at dest, source absence) | Verification mismatch → `FAILED` / `PARTIALLY_COMPLETED` |
| 17 | Operation Completion | Verified results | `COMPLETED`, updated `FileNode` paths, remapped links/rels | Manual links, locks, tags, and `assetId` preserved |
| 18 | Rollback / Conflict Recovery | `OperationJournalEntry[]` (LIFO) | `ROLLING_BACK → ROLLED_BACK` or `ROLLBACK_FAILED` | Original path occupied → abort that item, keep journal |
| 19 | Workspace Persistence | Updated workspace state, checkpoints, journal | IndexedDB (`workspace`, `handles`, `checkpoints`, `journal`) | Fallback to `localStorage` if IndexedDB unavailable |
| 20 | Scan Interruption & Resumption | Reload/restart detection | `RUNNING → INTERRUPTED → RESUMABLE → RUNNING` | Revalidate handle permission before resuming unprocessed paths |

### Process Flow Diagrams

#### 1. Complete Workspace Lifecycle
```mermaid
flowchart TD
    A[UNMOUNTED] -->|Mount Directory / Switch Vault| B[Acquire Read Permission]
    B -->|Granted| C[MOUNTED]
    B -->|Denied| E[ERROR / Prompt Re-Auth]
    C -->|Start Scan / Resume Checkpoint| D[SCANNING]
    D -->|Pause| P[PAUSED + Persist Checkpoint]
    P -->|Resume| D
    D -->|Batch Complete| R[READY]
    R -->|Human Review & Plan| O[Operation Lifecycle]
    O -->|Verified Update| R
    R -->|Persist to IndexedDB| S[(IndexedDB + Optional Sidecar)]
    R -->|Unmount| A
```

#### 2. Scan and Resume Lifecycle
```mermaid
flowchart TD
    S0[CREATED] --> S1[RUNNING]
    S1 --> B[Process Batch N=200]
    B --> CP[(Save ScanCheckpoint to IDB)]
    CP --> Q{Pause / Cancel / Crash?}
    Q -->|Continue & More Files| B
    Q -->|All Files Processed| S2[COMPLETED]
    Q -->|User Pause| S3[PAUSED]
    Q -->|User Cancel| S4[CANCELLED]
    Q -->|Reload / Crash| S5[INTERRUPTED]
    S5 -->|App Reopen + Validate State| S6[RESUMABLE]
    S3 -->|User Resume| PCHK{Permission Valid?}
    S6 -->|User Resume| PCHK
    PCHK -->|Yes| S1
    PCHK -->|Request & Denied| S7[FAILED / Await Permission]
```

#### 3. Classification and Review Lifecycle
```mermaid
flowchart TD
    F0[DISCOVERED] --> F1[METADATA_EXTRACTED]
    F1 --> F2[CONTENT_EXTRACTED]
    F2 --> F3[ANALYZED: Facts & Reps]
    F3 --> C{Evidence Priority Resolution}
    C -->|Locked Human Decision| F6[VERIFIED: Preserve Human]
    C -->|Conflict or Confidence < 0.65| F5[NEEDS_REVIEW + ReviewTask]
    C -->|Unambiguous High Confidence| F4[CLASSIFIED]
    F5 -->|Human Edit / Lock| F6
    F4 -->|Human Lock| F6
    F3 -->|Read Error| F7[FAILED: Isolated]
```

#### 4. File Organization Lifecycle (5-Layer Physical Moves)
```mermaid
flowchart TD
    L0[File Classified to DomainLayer] --> L1[Resolve Target Folder via OrganizationConfig]
    L1 --> L2{Already in Target Folder?}
    L2 -->|Yes| L3[Status: ORGANIZED]
    L2 -->|No| L4[Create OperationPlan: DRAFT]
    L4 --> L5[Validate Paths, Collisions, Permissions]
    L5 -->|Conflicts| L6[Status: CONFLICT / DRAFT]
    L5 -->|Zero Conflicts| L7[READY -> AWAITING_APPROVAL]
    L7 -->|Human Approves| L8[APPROVED]
    L8 --> L9[Execute Physical Move on Disk]
    L9 --> L10[Verify Dest Exists + Fingerprint + Source Gone]
    L10 -->|Verified| L11[Update FileNode Path + Journal + Graph]
    L10 -->|Mismatch / Error| L12[FAILED + Retain Journal for Recovery]
```

#### 5. File Deletion & Trash Lifecycle
```mermaid
flowchart TD
    U[User Action on FileNode] --> M{Chosen Action}
    M -->|Remove from Graph| G1[Remove Node from Workspace Only]
    G1 --> G2[Disk File Untouched + Clear Notice]
    M -->|Move to Vault Trash| T1[Create TRASH Plan -> Validate -> Approve]
    T1 --> T2[Move File to .braun-trash/stamp/path]
    T2 --> T3[Verify Dest in Trash & Source Removed]
    T3 --> T4[Record Recovery Path in Journal -> Restorable]
    M -->|Delete Permanently| D1[Explicit Irreversible Confirmation Modal]
    D1 --> D2[Create DELETE_PERMANENT Plan -> Human Approval]
    D2 --> D3[removeEntry on Disk -> Verify Absence]
    D3 --> D4[Journal: rollbackPossible = false]
```

#### 6. Operation Execution & Rollback Lifecycle
```mermaid
flowchart TD
    P0[DRAFT] --> P1[VALIDATING]
    P1 -->|Conflicts| P0
    P1 -->|Valid| P2[READY]
    P2 --> P3[AWAITING_APPROVAL]
    P3 -->|Human Approval| P4[APPROVED]
    P4 --> P5[EXECUTING]
    P5 --> P6[VERIFYING]
    P6 -->|All Verified| P7[COMPLETED]
    P6 -->|Some Failed| P8[PARTIALLY_COMPLETED]
    P6 -->|All Failed| P9[FAILED]
    P7 -->|User Requests Rollback| RB1[ROLLING_BACK: LIFO]
    P8 -->|User Requests Rollback| RB1
    RB1 -->|All Restored & Verified| RB2[ROLLED_BACK]
    RB1 -->|Collision / Missing Backup| RB3[ROLLBACK_FAILED + Preserve Journal]
```

---

## 2.2 Data Modeling

All entities extend the existing V01_15 structures in `src/types/systemModel.ts` and `src/types/graph.ts` additively (schema v2 compatible, zero breaking renames).

| Entity | Stable ID | Ownership | Persistence | Core Fields & Validation Rules |
|--------|-----------|-----------|-------------|--------------------------------|
| **Workspace** | `workspaceName` | System / User | IDB `workspace` store + `localStorage` | `schemaVersion`, `workspaceState`, `nodes`, `manualLinks`, `relationships`, `folderRules`, `organizationConfig`, `operationPlans`, `operationJournal`, `scanSessions`, `reviewTasks`, `auditLog` |
| **Vault** | `VaultRegistryEntry.name` | User | IDB `vault_registry_v1` | `name`, `updatedAt`, `fileCount`; excludes `UNMOUNTED` |
| **FileNode** | `id` (`relativePath`) + stable `assetId` | System + Human | Inside `Workspace.nodes` | Metadata, 5-layer `domainLayer`, `paraStatus`, `gtdState`, `johnnyDecimal`, `tags`, `confidence`, `locked`, `verified`, `processingState`, `organizationStatus`, `intendedDestinationPath`, `trashedFromPath`, `representations`, `facts`, `classificationHistory` |
| **FileIdentity** | `assetId` (`fp:...` or `path:...`) | System | On `FileNode` + `OperationJournalEntry` | Stable across physical moves/renames via 64-bit FNV-1a content fingerprint (size + 4KB head + 4KB tail) |
| **FileMetadata** | `ExtractedFileMetadata.assetId` | Observed FS | Transient / mapped to `FileNode` | `name`, `ext`, `sizeBytes`, `lastModified`, `relativePath`, `fingerprint` |
| **ExtractedFact** | `fact-{fileId}-{kind}-{key}` | Observed Content | `FileNode.facts` | `kind`, `key`, `value`, `source`, `confidence`, `extractedAt`; sanitized control-char-free |
| **EvidenceRecord** | `RelationshipEvidence` / `ExtractedFact` | System / Content | `SemanticRelationship.evidence` & `FileNode.facts` | Explicit `source` provenance (`HUMAN_VERIFIED` down to `AI_SUGGESTION`) |
| **Classification** | `ClassificationDecision.id` | System / AI / Human | `FileNode.classificationHistory` | `dimension`, `proposedValue`, `source`, `confidence`, `verified`, `reason`, `supportingFactIds`, `conflictingWithIds`, `decidedBy` |
| **DomainLayerAssignment** | `DomainLayer` + `OrganizationConfig` | Human / System | `Workspace.organizationConfig` | Maps all 5 `DomainLayer`s to validated safe relative destination folders (`01_Files_Assets`, `02_Knowledge`, `03_Tasks_Projects`, `04_Tools_Systems`, `05_Archive_Backup`), `trashFolder` (`.braun-trash`), `autoOrganizeEnabled: false` |
| **ManualLink** | `ManualLink.id` | Human | `Workspace.manualLinks` | `sourceId`, `targetId`, `relation`, `createdAt`; remapped on file move/rename |
| **SemanticRelationship** | `SemanticRelationship.id` | System / Human | `Workspace.relationships` | Typed 10-value relation, `state`, `confidence`, `evidence[]`, `locked`; `REJECTED` never re-projected |
| **ReviewTask** | `ReviewTask.id` | System / Human | `Workspace.reviewTasks` | `kind` (`CONFLICT | OPERATION | CLASSIFICATION | RELATIONSHIP`), `targetId`, `priority`, `status` |
| **ScanSession** | `ScanSession.id` | System | `Workspace.scanSessions` | `state`, counts (`discovered`, `processed`, `failed`, `skipped`), `startedAt`, `completedAt`, `checkpointId` |
| **ScanCheckpoint** | `checkpoint::{workspaceName}` | System | IDB `checkpoints` store | `sessionId`, `workspaceName`, `state`, `processedPaths[]`, `failedPaths[]`, `pendingPaths[]`, `discoveredCount`, `processedCount`, `skippedCount`, `updatedAt` |
| **OperationPlan** | `OperationPlan.id` | System / Human | `Workspace.operationPlans` | `workspaceName`, `title`, `state`, `items[]`, `createdAt`, `approvedAt`, `approvedBy: 'HUMAN'`, `executedAt`, `verifiedAt` |
| **Operation** | `OperationItem.id` | System / Human | `OperationPlan.items` | `type` (`MOVE | RENAME | COPY | CREATE_FOLDER | ARCHIVE | DUPLICATE_RESOLUTION | TRASH | DELETE_PERMANENT`), `sourcePath`, `destinationPath`, `status`, `reason`, `conflictDetail`, `rollbackHint`, `targetDomainLayer` |
| **OperationResult** | `OperationResult.itemId` | System | Returned by executor & mirrored to journal | `itemId`, `status`, `verified`, `actualDestinationPath`, `verifiedSizeBytes`, `verifiedFingerprint`, `errorMessage` |
| **OperationJournal** | `OperationJournalEntry.id` | System | IDB `journal` store + `Workspace.operationJournal` | Immutable audit/recovery record: `planId`, `itemId`, `type`, `sourcePath`, `destinationPath`, `originalAssetId`, `originalFingerprint`, `status`, `verified`, `rollbackPossible`, `recoveryPath`, timestamps |
| **FileSystemLocation** | `relativePath` + `rootName` | Observed FS | `FileNode` & `OperationItem` | Confined strictly inside mounted root; normalized POSIX `/` separators |
| **FolderRule** | `FolderRule.id` | Human | `Workspace.folderRules` | `folderPath`, `extPattern`, `domainLayer`, `paraStatus`, `gtdState`, `tags` |
| **PermissionState** | `WorkspacePermissionStatus` | Runtime / Browser | Ephemeral runtime check | `'granted' | 'prompt' | 'denied' | 'unsupported'` for both `read` and `readwrite` |

### Strict Epistemic Boundary
1. **Observed filesystem facts** (`FILE_METADATA`, `PATH_HEURISTIC`) — directly read from OS/browser file handles.
2. **Extracted content facts** (`EXPLICIT_CONTENT`) — parsed offline from frontmatter, wikilinks, headings, binary headers, XMP.
3. **AI-generated inferences** (`AI_SUGGESTION`) — strictly unverified proposals; never promoted to `verified: true` without human action.
4. **System-generated recommendations** (`OperationPlan` in `DRAFT`/`READY`, `SemanticRelationship` in `PROPOSED`) — require validation and human authority.
5. **Human-approved decisions** (`HUMAN_VERIFIED`, `MANUAL_EDIT`, `FOLDER_RULE`, `APPROVED` plans) — immutable against automated rescans and AI suggestions.

---

## 2.3 State Modeling

All state transitions are centralized and validated in `src/engine/stateMachine.ts`. Invalid transitions throw `InvalidStateTransitionError`.

### 1. Workspace Lifecycle State Machine
- **States**: `UNMOUNTED`, `MOUNTED`, `SCANNING`, `PAUSED`, `READY`, `ERROR`.
- **Valid Transitions**:
  - `UNMOUNTED` → `MOUNTED`, `SCANNING`, `ERROR`
  - `MOUNTED` → `SCANNING`, `READY`, `UNMOUNTED`, `ERROR`
  - `SCANNING` → `PAUSED`, `READY`, `MOUNTED`, `UNMOUNTED`, `ERROR`
  - `PAUSED` → `SCANNING`, `READY`, `MOUNTED`, `UNMOUNTED`, `ERROR`
  - `READY` → `SCANNING`, `PAUSED`, `MOUNTED`, `UNMOUNTED`, `ERROR`
  - `ERROR` → `UNMOUNTED`, `MOUNTED`, `SCANNING`, `READY`
- **Restart Recovery**: If persisted state is `SCANNING` on reopen, transition to `PAUSED` (if resumable checkpoint exists) or `MOUNTED`/`READY` without falsely reporting scan completion.

### 2. Scan Session State Machine
- **States**: `CREATED`, `QUEUED` (legacy alias), `RUNNING`, `PAUSED`, `INTERRUPTED`, `RESUMABLE`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `CANCELLED`.
- **Valid Transitions**:
  - `CREATED` / `QUEUED` → `RUNNING`, `CANCELLED`, `FAILED`
  - `RUNNING` → `PAUSED`, `INTERRUPTED`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `CANCELLED`
  - `PAUSED` → `RUNNING`, `RESUMABLE`, `CANCELLED`, `FAILED`
  - `INTERRUPTED` → `RESUMABLE`, `CANCELLED`, `FAILED`
  - `RESUMABLE` → `RUNNING`, `CANCELLED`, `FAILED`
  - Terminal states (`COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `CANCELLED`) → none.
- **Restart Recovery**: Any persisted `RUNNING` session loaded after app restart transitions `RUNNING → INTERRUPTED → RESUMABLE` and prompts the user to revalidate directory permission and resume.

### 3. File Processing State Machine
- **States**: `DISCOVERED`, `METADATA_EXTRACTED`, `CONTENT_EXTRACTED`, `ANALYZED`, `CLASSIFIED`, `NEEDS_REVIEW`, `VERIFIED`, `FAILED`.
- **Independent of**: `DomainLayer`, `ParaStatus`, `GtdState`, and `FileOrganizationStatus`.

### 4. Operation Plan State Machine
- **States**: `DRAFT`, `VALIDATING`, `READY`, `AWAITING_APPROVAL`, `APPROVED`, `EXECUTING`, `VERIFYING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `ROLLING_BACK`, `ROLLED_BACK`, `ROLLBACK_FAILED`, `CANCELLED`.
- **Valid Transitions**:
  - `DRAFT` → `VALIDATING`, `CANCELLED`
  - `VALIDATING` → `READY`, `DRAFT`, `FAILED`, `CANCELLED`
  - `READY` → `AWAITING_APPROVAL`, `APPROVED` (HUMAN only), `DRAFT`, `CANCELLED`
  - `AWAITING_APPROVAL` → `APPROVED` (HUMAN only), `DRAFT`, `CANCELLED`
  - `APPROVED` → `EXECUTING`, `CANCELLED`
  - `EXECUTING` → `VERIFYING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`, `CANCELLED`
  - `VERIFYING` → `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`
  - `COMPLETED` / `PARTIALLY_COMPLETED` / `FAILED` → `ROLLING_BACK`
  - `ROLLING_BACK` → `ROLLED_BACK`, `ROLLBACK_FAILED`
- **Preconditions**: `APPROVED` requires `actor === 'HUMAN'` and zero `CONFLICT`/`PENDING` items. Imported `APPROVED`/`EXECUTING`/`VERIFYING` plans are always downgraded to `DRAFT`.
- **Restart Recovery**: Persisted `EXECUTING` or `VERIFYING` plans are inspected idempotently against the live filesystem via `operationJournal` before offering continuation or rollback.

---

## 2.4 Logic Design (Deterministic Algorithms)

1. **File Identity & Matching**: 64-bit FNV-1a fingerprint of `(sizeBytes, head 4KB, tail 4KB)`. On rescan/move, match first by normalized `rootName::relativePath`, then by unclaimed `fingerprint` (when `sizeBytes > 0`) to preserve `assetId`, human locks, tags, and remap `ManualLink`/`SemanticRelationship` IDs.
2. **Incremental Unbounded Scanning**: Stream/enumerate directory handles without a fixed 2,500 ceiling; process in chunks of `batchSize = 200`, yielding between batches (`setTimeout(0)`), persisting `ScanCheckpoint` to IndexedDB after each batch, and skipping already-completed paths on resume.
3. **Duplicate Prevention**: Maintain a `Set<string>` of normalized lowercase `relativePath`s + claimed `assetId`s across initial scans, resumed batches, and operation updates so no duplicate `FileNode` is ever created.
4. **Classification Precedence**: Strict monotonic ladder: `HUMAN_VERIFIED (100) > MANUAL_EDIT (90) > FOLDER_RULE (80) > EXPLICIT_CONTENT (70) > FILE_METADATA (60) > PATH_HEURISTIC (50) > AI_SUGGESTION (40) > RELATIONSHIP_SIGNAL (30) > MIGRATED_LEGACY (20)`.
5. **Five-Layer Assignment**: Given `node.domainLayer` and `OrganizationConfig.layerFolders`, compute `intendedDestinationPath = "${layerFolder}/${node.name}"`. If `node.relativePath` already resides inside `layerFolder/`, mark `organizationStatus = 'ORGANIZED'`; otherwise mark `'UNORGANIZED'` (or `'READY'` / `'AWAITING_APPROVAL'` when part of an active plan).
6. **Relationship Validation**: Deduplicate canonical pairs `(type, sourceId, targetId)`, sum capped evidence weights, detect contradictory directional cycles (`DERIVED_FROM`, `VERSION_OF`, `CONTAINS`, `PART_OF`), and permanently suppress `REJECTED` edges in graph projection.
7. **Bounded Five-Layer Graph Layout**: Deterministic non-overlapping spatial basins per `DomainLayer` (plus an explicit `UNCLASSIFIED` basin fallback) with radius `R_layer = baseR + k * sqrt(layerCount)` and deterministic golden-angle packing + bounded local relaxation. Every coordinate is validated with `Number.isFinite`, strictly clamped inside its basin (for `FIVE_LAYERS`) and within global finite world bounds (`[-MAX_WORLD, +MAX_WORLD]`), preserving pinned user coordinates.
8. **Viewport, Zoom & Large-Graph Rendering**: Clamped zoom (`0.05`–`5.0`), finite camera math (`viewportMath.ts`), cursor-centered zoom without drift, viewport frustum culling, LOD rendering (simplified dots + layer-level edge aggregation/budgeting at large counts or low zoom while always drawing focused/selected/manual links at full detail).
9. **Operation Planning**: Build deterministic non-destructive plans for 5-layer moves, trash, or explicit permanent deletion. Reject moves outside root, moves of a directory into itself/descendant, and reserved OS names.
10. **Filesystem Conflict Detection**: Validate against live directory handle (when mounted) AND workspace index: source existence, destination collision (never overwrite), active file lock/in-flight collision, read/write permissions, and traversal safety.
11. **Operation Execution & Verification**: For `MOVE`/`ARCHIVE`/`TRASH`/`RENAME`: create target dirs → move natively or copy bytes → verify destination exists with matching `sizeBytes` & `fingerprint` → remove source → verify source absent. For `DELETE_PERMANENT`: verify confirmation flag → remove entry → verify absence. Never mark `COMPLETED` prior to verification.
12. **Operation-Scoped Rollback**: Walk completed journal entries in strict reverse (LIFO) order; skip/report `rollbackPossible === false` entries (e.g. `DELETE_PERMANENT`); verify original path is unoccupied before moving back; verify restoration; preserve journal on `ROLLBACK_FAILED`.
13. **Interrupted Scan & Operation Recovery**: On boot, load `ScanCheckpoint` and non-terminal `OperationPlan`s; verify handle permission; for interrupted operations, inspect disk state (`sourceExists`, `destExists`, `destFingerprintMatches`) to reconcile already-completed items idempotently without duplicating files.
