import {
  DEFAULT_GLOBAL_TAGS,
  DEFAULT_DOMAIN_LAYER_FOLDERS,
  DEFAULT_ORGANIZATION_CONFIG,
  DomainLayer,
  FileNode,
  FolderRule,
  OllamaConfig,
  OperationJournalEntry,
  OrganizationConfig,
  ScanCheckpoint,
  ThemeMode,
  WORKSPACE_SCHEMA_VERSION,
  WorkspacePersistedState,
} from '../types/graph';
import {
  detectSchemaVersion,
  MigrationRecoveryRecord,
  migrateWorkspaceState,
  serializeWorkspaceForExport,
  validateRawWorkspacePayload,
} from './migrations';
import { sanitizeImportedOperationPlans } from './operationPlanner';
import { sanitizeImportedRelationships } from './relationshipEngine';
import { sanitizeImportedReviewTasks } from './reviewQueue';

const DB_NAME = 'braun_graph_01_db';
const DB_VERSION = 3;
const STORE_NAME = 'workspace';
const HANDLE_STORE_NAME = 'handles';
const CHECKPOINT_STORE_NAME = 'checkpoints';
const JOURNAL_STORE_NAME = 'journal';

// Legacy v1/v2.0 single-vault keys (migrated automatically on first load)
const LEGACY_RECORD_KEY = 'active_state_v1';
const LEGACY_HANDLE_KEY = 'last_dir_handle';
const LEGACY_LS_KEY = 'braun_graph_01_state_v1';

// Multi-vault v2.1+ keys
const VAULT_REGISTRY_KEY = 'vault_registry_v1';
const ACTIVE_VAULT_KEY = 'active_vault_name_v1';
const LS_REGISTRY_KEY = 'braun_graph_01_registry_v1';
const LS_ACTIVE_VAULT_KEY = 'braun_graph_01_active_vault_v1';
const LS_VAULT_PREFIX = 'braun_graph_01_vault_v1::';
const LS_RECOVERY_PREFIX = 'braun_graph_01_recovery_v1::';
const LS_CHECKPOINT_PREFIX = 'braun_graph_01_checkpoint_v1::';
const LS_JOURNAL_PREFIX = 'braun_graph_01_journal_v1::';

const MAX_JOURNAL_ENTRIES = 1000;

export const UNMOUNTED_WORKSPACE = 'UNMOUNTED';

export interface VaultRegistryEntry {
  name: string;
  updatedAt: number;
  fileCount: number;
}

export const DEFAULT_OLLAMA_CONFIG: OllamaConfig = {
  enabled: false,
  endpoint: 'http://127.0.0.1:11434/api/generate',
  model: 'qwen3.5:9b',
};

function workspaceKey(vaultName: string): string {
  return `workspace::${vaultName}`;
}

function handleKey(vaultName: string): string {
  return `handle::${vaultName}`;
}

function recoveryKey(vaultName: string): string {
  return `recovery::${vaultName}`;
}

function checkpointKey(vaultName: string): string {
  return `checkpoint::${vaultName}`;
}

function journalKey(vaultName: string): string {
  return `journal::${vaultName}`;
}

/**
 * Strictly validates that an Ollama endpoint targets loopback HTTP only
 * (`http://127.0.0.1` or `http://localhost`). Blocks external hosts, LAN IPs,
 * non-HTTP schemes, and malformed URLs.
 */
export function isSafeLoopbackOllamaUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr.trim());
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}

/**
 * Strips ASCII control characters (\x00-\x1F, \x7F), trims whitespace, and caps length.
 */
export function sanitizeShortText(value: unknown, maxLen = 48): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
      if (!db.objectStoreNames.contains(HANDLE_STORE_NAME)) {
        db.createObjectStore(HANDLE_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(CHECKPOINT_STORE_NAME)) {
        db.createObjectStore(CHECKPOINT_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(JOURNAL_STORE_NAME)) {
        db.createObjectStore(JOURNAL_STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | undefined> {
  const db = await openDatabase();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function idbPut(storeName: string, key: string, value: unknown): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

let migrationPromise: Promise<void> | null = null;

/**
 * Resets the in-memory legacy migration latch (intended for isolated test runs).
 */
export function resetStorageMigrationLatchForTests(): void {
  migrationPromise = null;
}

async function ensureLegacyMigrated(): Promise<void> {
  if (migrationPromise) return migrationPromise;
  migrationPromise = (async () => {
    try {
      let legacyState: unknown;
      try {
        legacyState = await idbGet<unknown>(STORE_NAME, LEGACY_RECORD_KEY);
      } catch {
        // fallback to localStorage below
      }
      if (!legacyState) {
        try {
          const raw = localStorage.getItem(LEGACY_LS_KEY);
          if (raw) {
            legacyState = JSON.parse(raw);
          }
        } catch {
          // ignore
        }
      }

      if (!legacyState) return;

      const validation = validateRawWorkspacePayload(legacyState);
      if (!validation.valid) return;

      const rawObj = legacyState as Record<string, unknown>;
      const rawName = sanitizeShortText(rawObj.workspaceName, 64) || UNMOUNTED_WORKSPACE;
      const isLegacyDemo =
        rawName === 'Demo_Studio_Vault' ||
        rawName === UNMOUNTED_WORKSPACE ||
        (Array.isArray(rawObj.nodes) && rawObj.nodes.length === 0);

      if (!isLegacyDemo) {
        await saveMigrationRecoverySnapshot(rawName, legacyState, validation.detectedVersion);
        const migrated = migrateWorkspaceState(legacyState);
        const hydrated = hydrateStateDefaults(migrated.state);
        const existingRegistry = await readRegistryRaw();
        const name = hydrated.workspaceName;
        await writeVaultPayload(hydrated);

        // Migrate legacy directory handle if present
        try {
          const legacyHandle = await idbGet<unknown>(HANDLE_STORE_NAME, LEGACY_HANDLE_KEY);
          if (legacyHandle) {
            await idbPut(HANDLE_STORE_NAME, handleKey(name), legacyHandle);
          }
        } catch {
          // ignore
        }

        const nextRegistry = upsertRegistry(existingRegistry, {
          name,
          updatedAt: hydrated.updatedAt || Date.now(),
          fileCount: hydrated.nodes.length,
        });
        await writeRegistryRaw(nextRegistry);
        await setActiveVaultName(name);
      }

      // Clean up legacy single-vault keys so migration runs once
      try {
        await idbDelete(STORE_NAME, LEGACY_RECORD_KEY);
      } catch {
        // ignore
      }
      try {
        await idbDelete(HANDLE_STORE_NAME, LEGACY_HANDLE_KEY);
      } catch {
        // ignore
      }
      try {
        localStorage.removeItem(LEGACY_LS_KEY);
      } catch {
        // ignore
      }
    } catch {
      // ignore migration failure; legacy payload remains untouched for recovery
    }
  })();
  return migrationPromise;
}

function normalizeRegistry(entries: unknown): VaultRegistryEntry[] {
  if (!Array.isArray(entries)) return [];
  const dedup = new Map<string, VaultRegistryEntry>();
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<VaultRegistryEntry>;
    const name = sanitizeShortText(raw.name, 64);
    if (!name || name === UNMOUNTED_WORKSPACE || name === 'Demo_Studio_Vault') continue;
    dedup.set(name, {
      name,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
      fileCount: typeof raw.fileCount === 'number' ? Math.max(0, Math.floor(raw.fileCount)) : 0,
    });
  }
  return Array.from(dedup.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

function upsertRegistry(
  current: VaultRegistryEntry[],
  entry: VaultRegistryEntry
): VaultRegistryEntry[] {
  const filtered = current.filter((v) => v.name !== entry.name);
  return [entry, ...filtered].sort((a, b) => b.updatedAt - a.updatedAt);
}

async function readRegistryRaw(): Promise<VaultRegistryEntry[]> {
  try {
    const idbVal = await idbGet<VaultRegistryEntry[]>(STORE_NAME, VAULT_REGISTRY_KEY);
    if (Array.isArray(idbVal)) {
      return normalizeRegistry(idbVal);
    }
  } catch {
    // fallback to localStorage
  }
  try {
    const raw = localStorage.getItem(LS_REGISTRY_KEY);
    if (raw) {
      return normalizeRegistry(JSON.parse(raw));
    }
  } catch {
    // ignore
  }
  return [];
}

async function writeRegistryRaw(entries: VaultRegistryEntry[]): Promise<void> {
  const normalized = normalizeRegistry(entries);
  try {
    localStorage.setItem(LS_REGISTRY_KEY, JSON.stringify(normalized));
  } catch {
    // ignore quota errors
  }
  try {
    await idbPut(STORE_NAME, VAULT_REGISTRY_KEY, normalized);
  } catch {
    // ignore
  }
}

async function writeVaultPayload(state: WorkspacePersistedState): Promise<void> {
  const key = workspaceKey(state.workspaceName);
  try {
    localStorage.setItem(`${LS_VAULT_PREFIX}${state.workspaceName}`, JSON.stringify(state));
  } catch {
    // ignore quota errors; IndexedDB stores full payload
  }
  try {
    await idbPut(STORE_NAME, key, state);
  } catch {
    // ignore
  }
}

// ============================================================================
// MIGRATION RECOVERY SNAPSHOTS (SAFE ROLLBACK POINT BEFORE SCHEMA UPGRADES)
// ============================================================================

export async function saveMigrationRecoverySnapshot(
  vaultName: string,
  rawPayload: unknown,
  fromVersion?: number
): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  const record: MigrationRecoveryRecord = {
    vaultName,
    capturedAt: Date.now(),
    fromVersion:
      fromVersion ??
      (rawPayload && typeof rawPayload === 'object'
        ? detectSchemaVersion(rawPayload as Record<string, unknown>)
        : 1),
    rawPayload,
  };
  try {
    localStorage.setItem(`${LS_RECOVERY_PREFIX}${vaultName}`, JSON.stringify(record));
  } catch {
    // ignore quota errors
  }
  try {
    await idbPut(STORE_NAME, recoveryKey(vaultName), record);
  } catch {
    // ignore
  }
}

export async function loadMigrationRecoverySnapshot(
  vaultName: string
): Promise<MigrationRecoveryRecord | null> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return null;
  try {
    const idbRec = await idbGet<MigrationRecoveryRecord>(STORE_NAME, recoveryKey(vaultName));
    if (idbRec && idbRec.vaultName) return idbRec;
  } catch {
    // fallback to localStorage
  }
  try {
    const raw = localStorage.getItem(`${LS_RECOVERY_PREFIX}${vaultName}`);
    if (raw) {
      const parsed = JSON.parse(raw) as MigrationRecoveryRecord;
      if (parsed && parsed.vaultName) return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function deleteMigrationRecoverySnapshot(vaultName: string): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  try {
    localStorage.removeItem(`${LS_RECOVERY_PREFIX}${vaultName}`);
  } catch {
    // ignore
  }
  try {
    await idbDelete(STORE_NAME, recoveryKey(vaultName));
  } catch {
    // ignore
  }
}

/**
 * Restores a previously captured pre-migration snapshot back into the vault slot
 * (leaving the payload readable as-is for rollback/recovery).
 */
export async function restoreMigrationRecoverySnapshot(
  vaultName: string
): Promise<WorkspacePersistedState | null> {
  const snapshot = await loadMigrationRecoverySnapshot(vaultName);
  if (!snapshot) return null;
  const validation = validateRawWorkspacePayload(snapshot.rawPayload);
  if (!validation.valid) return null;

  const rawState = snapshot.rawPayload as WorkspacePersistedState;
  await writeVaultPayload(rawState);
  return rawState;
}

// ============================================================================
// MULTI-VAULT REGISTRY, HANDLES & VERSIONED LOAD/SAVE
// ============================================================================

export async function listSavedVaults(): Promise<VaultRegistryEntry[]> {
  await ensureLegacyMigrated();
  return readRegistryRaw();
}

export async function loadActiveVaultName(): Promise<string | null> {
  await ensureLegacyMigrated();
  try {
    const name = await idbGet<string>(STORE_NAME, ACTIVE_VAULT_KEY);
    if (typeof name === 'string' && name && name !== UNMOUNTED_WORKSPACE) {
      return name;
    }
  } catch {
    // fallback to localStorage
  }
  try {
    const lsName = localStorage.getItem(LS_ACTIVE_VAULT_KEY);
    if (lsName && lsName !== UNMOUNTED_WORKSPACE) {
      return lsName;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function setActiveVaultName(name: string | null): Promise<void> {
  const clean = name && name !== UNMOUNTED_WORKSPACE ? sanitizeShortText(name, 64) : null;
  try {
    if (clean) {
      localStorage.setItem(LS_ACTIVE_VAULT_KEY, clean);
    } else {
      localStorage.removeItem(LS_ACTIVE_VAULT_KEY);
    }
  } catch {
    // ignore
  }
  try {
    if (clean) {
      await idbPut(STORE_NAME, ACTIVE_VAULT_KEY, clean);
    } else {
      await idbDelete(STORE_NAME, ACTIVE_VAULT_KEY);
    }
  } catch {
    // ignore
  }
}

export async function saveDirectoryHandle(vaultName: string, handle: unknown): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  try {
    await idbPut(HANDLE_STORE_NAME, handleKey(vaultName), handle);
  } catch {
    // Environments without structured-clone handle support fail silently
  }
}

export async function loadDirectoryHandle<T = unknown>(vaultName: string): Promise<T | null> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return null;
  await ensureLegacyMigrated();
  try {
    const result = await idbGet<T>(HANDLE_STORE_NAME, handleKey(vaultName));
    return result ?? null;
  } catch {
    return null;
  }
}

export async function clearDirectoryHandle(vaultName: string): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  try {
    await idbDelete(HANDLE_STORE_NAME, handleKey(vaultName));
  } catch {
    // ignore
  }
}

// ============================================================================
// V01.16 PERSISTENT SCAN CHECKPOINTS, ATOMIC BATCH COMMIT & OPERATION JOURNAL
// ============================================================================

export type StoragePersistenceErrorCode =
  | 'QUOTA_EXCEEDED'
  | 'IDB_ABORT'
  | 'STORAGE_UNAVAILABLE'
  | 'WRITE_FAILED';

export class StoragePersistenceError extends Error {
  readonly code: StoragePersistenceErrorCode;
  readonly causeError?: unknown;

  constructor(code: StoragePersistenceErrorCode, message: string, causeError?: unknown) {
    super(message);
    this.name = 'StoragePersistenceError';
    this.code = code;
    this.causeError = causeError;
  }
}

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    (typeof e.message === 'string' && /quota/i.test(e.message))
  );
}

export interface AtomicScanBatchCommitInput {
  workspaceState: WorkspacePersistedState;
  /** Durable checkpoint to persist atomically with workspaceState, or null to clear checkpoint */
  checkpoint: ScanCheckpoint | null;
  /**
   * Optional hook invoked strictly AFTER durable persistence succeeds and BEFORE
   * returning acknowledgement to the scan loop (used for Scenario C crash tests).
   */
  onAfterDurableCommitBeforeAck?: () => Promise<void> | void;
}

export interface AtomicScanBatchCommitResult {
  registry: VaultRegistryEntry[];
  checkpoint: ScanCheckpoint | null;
  persistedVia: 'indexeddb' | 'localstorage';
  committedAt: number;
}

/**
 * Atomically persists processed workspace nodes, scan session state, vault registry,
 * and scan checkpoint together so a crash or quota error can never leave a checkpoint
 * ahead of persisted workspace data.
 *
 * - In IndexedDB environments, executes a single multi-store `readwrite` transaction
 *   across `workspace` and `checkpoints` (all-or-nothing commit or full rollback).
 * - When IndexedDB is unavailable, performs an ordered `localStorage` commit with
 *   best-effort rollback on failure and NEVER writes the checkpoint before workspace data.
 * - Throws `StoragePersistenceError` explicitly on storage/quota failures.
 */
export async function commitScanBatchAtomically(
  input: AtomicScanBatchCommitInput
): Promise<AtomicScanBatchCommitResult> {
  await ensureLegacyMigrated();
  const committedAt = Date.now();
  const normalized = hydrateStateDefaults({
    ...input.workspaceState,
    updatedAt: committedAt,
    activeScanCheckpoint: input.checkpoint ?? undefined,
  });

  if (!normalized.workspaceName || normalized.workspaceName === UNMOUNTED_WORKSPACE) {
    throw new StoragePersistenceError(
      'WRITE_FAILED',
      'Cannot commit scan batch for an unmounted workspace.'
    );
  }

  const currentRegistry = await readRegistryRaw();
  const nextRegistry = upsertRegistry(currentRegistry, {
    name: normalized.workspaceName,
    updatedAt: committedAt,
    fileCount: normalized.nodes.length,
  });

  const wsKey = workspaceKey(normalized.workspaceName);
  const ckptKey = checkpointKey(normalized.workspaceName);

  // 1. Primary path: single multi-store IndexedDB transaction (strictly atomic)
  let idbUnavailable = typeof indexedDB === 'undefined';
  if (!idbUnavailable) {
    let db: IDBDatabase | null = null;
    try {
      db = await openDatabase();
    } catch {
      idbUnavailable = true;
    }

    if (db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db!.transaction([STORE_NAME, CHECKPOINT_STORE_NAME], 'readwrite');
          const wsStore = tx.objectStore(STORE_NAME);
          const ckptStore = tx.objectStore(CHECKPOINT_STORE_NAME);

          wsStore.put(normalized, wsKey);
          wsStore.put(nextRegistry, VAULT_REGISTRY_KEY);
          wsStore.put(normalized.workspaceName, ACTIVE_VAULT_KEY);

          if (input.checkpoint) {
            ckptStore.put(input.checkpoint, ckptKey);
          } else {
            ckptStore.delete(ckptKey);
          }

          tx.oncomplete = () => resolve();
          tx.onabort = () =>
            reject(tx.error || new Error('IndexedDB batch commit transaction aborted.'));
          tx.onerror = () =>
            reject(tx.error || new Error('IndexedDB batch commit transaction failed.'));
        });
      } catch (err) {
        const code: StoragePersistenceErrorCode = isQuotaExceededError(err)
          ? 'QUOTA_EXCEEDED'
          : 'IDB_ABORT';
        const msg =
          code === 'QUOTA_EXCEEDED'
            ? 'Browser storage quota exceeded during atomic scan batch commit.'
            : err instanceof Error
              ? err.message
              : 'IndexedDB atomic batch commit aborted.';
        throw new StoragePersistenceError(code, msg, err);
      } finally {
        db.close();
      }

      // Best-effort localStorage mirror after IDB durability is already guaranteed
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(
            `${LS_VAULT_PREFIX}${normalized.workspaceName}`,
            JSON.stringify(normalized)
          );
          if (input.checkpoint) {
            localStorage.setItem(
              `${LS_CHECKPOINT_PREFIX}${normalized.workspaceName}`,
              JSON.stringify(input.checkpoint)
            );
          } else {
            localStorage.removeItem(`${LS_CHECKPOINT_PREFIX}${normalized.workspaceName}`);
          }
          localStorage.setItem(LS_REGISTRY_KEY, JSON.stringify(nextRegistry));
          localStorage.setItem(LS_ACTIVE_VAULT_KEY, normalized.workspaceName);
        }
      } catch {
        // IndexedDB transaction already durably committed; ignore mirror quota failure
      }

      if (input.onAfterDurableCommitBeforeAck) {
        await input.onAfterDurableCommitBeforeAck();
      }

      return {
        registry: nextRegistry,
        checkpoint: input.checkpoint,
        persistedVia: 'indexeddb',
        committedAt,
      };
    }
  }

  // 2. Fallback path (e.g. Node/sandboxed runtime without IndexedDB): strict ordered localStorage commit with rollback
  if (typeof localStorage === 'undefined') {
    throw new StoragePersistenceError(
      'STORAGE_UNAVAILABLE',
      'No durable storage backend (IndexedDB or localStorage) is available to commit scan batch.'
    );
  }

  const lsVaultKey = `${LS_VAULT_PREFIX}${normalized.workspaceName}`;
  const lsCkptKey = `${LS_CHECKPOINT_PREFIX}${normalized.workspaceName}`;
  const prevVault = localStorage.getItem(lsVaultKey);
  const prevCkpt = localStorage.getItem(lsCkptKey);
  const prevReg = localStorage.getItem(LS_REGISTRY_KEY);
  const prevActive = localStorage.getItem(LS_ACTIVE_VAULT_KEY);

  try {
    // Write workspace payload (with embedded activeScanCheckpoint) FIRST
    localStorage.setItem(lsVaultKey, JSON.stringify(normalized));
    // Only update dedicated checkpoint key AFTER workspace payload succeeded
    if (input.checkpoint) {
      localStorage.setItem(lsCkptKey, JSON.stringify(input.checkpoint));
    } else {
      localStorage.removeItem(lsCkptKey);
    }
    localStorage.setItem(LS_REGISTRY_KEY, JSON.stringify(nextRegistry));
    localStorage.setItem(LS_ACTIVE_VAULT_KEY, normalized.workspaceName);
  } catch (err) {
    // Roll back partial localStorage writes so workspace + checkpoint remain consistent
    try {
      if (prevVault === null) localStorage.removeItem(lsVaultKey);
      else localStorage.setItem(lsVaultKey, prevVault);
      if (prevCkpt === null) localStorage.removeItem(lsCkptKey);
      else localStorage.setItem(lsCkptKey, prevCkpt);
      if (prevReg === null) localStorage.removeItem(LS_REGISTRY_KEY);
      else localStorage.setItem(LS_REGISTRY_KEY, prevReg);
      if (prevActive === null) localStorage.removeItem(LS_ACTIVE_VAULT_KEY);
      else localStorage.setItem(LS_ACTIVE_VAULT_KEY, prevActive);
    } catch {
      // Best-effort rollback if quota prevented restore
    }

    const code: StoragePersistenceErrorCode = isQuotaExceededError(err)
      ? 'QUOTA_EXCEEDED'
      : 'WRITE_FAILED';
    const msg =
      code === 'QUOTA_EXCEEDED'
        ? 'Storage quota exceeded while committing scan batch.'
        : err instanceof Error
          ? err.message
          : 'Failed to persist scan batch to storage.';
    throw new StoragePersistenceError(code, msg, err);
  }

  if (input.onAfterDurableCommitBeforeAck) {
    await input.onAfterDurableCommitBeforeAck();
  }

  return {
    registry: nextRegistry,
    checkpoint: input.checkpoint,
    persistedVia: 'localstorage',
    committedAt,
  };
}

export async function saveScanCheckpoint(checkpoint: ScanCheckpoint): Promise<void> {
  if (!checkpoint.workspaceName || checkpoint.workspaceName === UNMOUNTED_WORKSPACE) return;
  let persisted = false;
  let lastError: unknown = null;

  try {
    await idbPut(CHECKPOINT_STORE_NAME, checkpointKey(checkpoint.workspaceName), checkpoint);
    persisted = true;
  } catch (err) {
    lastError = err;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        `${LS_CHECKPOINT_PREFIX}${checkpoint.workspaceName}`,
        JSON.stringify(checkpoint)
      );
      persisted = true;
    }
  } catch (err) {
    if (!persisted) {
      lastError = err;
    }
  }

  if (!persisted) {
    const code: StoragePersistenceErrorCode = isQuotaExceededError(lastError)
      ? 'QUOTA_EXCEEDED'
      : 'WRITE_FAILED';
    throw new StoragePersistenceError(
      code,
      lastError instanceof Error ? lastError.message : 'Failed to save scan checkpoint.',
      lastError
    );
  }
}

export async function loadScanCheckpoint(vaultName: string): Promise<ScanCheckpoint | null> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return null;
  try {
    const idbVal = await idbGet<ScanCheckpoint>(CHECKPOINT_STORE_NAME, checkpointKey(vaultName));
    if (idbVal && typeof idbVal.sessionId === 'string') {
      return idbVal;
    }
  } catch {
    // fallback to localStorage
  }
  try {
    const raw = localStorage.getItem(`${LS_CHECKPOINT_PREFIX}${vaultName}`);
    if (raw) {
      const parsed = JSON.parse(raw) as ScanCheckpoint;
      if (parsed && typeof parsed.sessionId === 'string') return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export async function clearScanCheckpoint(vaultName: string): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  try {
    await idbDelete(CHECKPOINT_STORE_NAME, checkpointKey(vaultName));
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(`${LS_CHECKPOINT_PREFIX}${vaultName}`);
  } catch {
    // ignore
  }
}

export async function loadOperationJournal(vaultName: string): Promise<OperationJournalEntry[]> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return [];
  try {
    const idbVal = await idbGet<OperationJournalEntry[]>(JOURNAL_STORE_NAME, journalKey(vaultName));
    if (Array.isArray(idbVal)) return idbVal;
  } catch {
    // fallback to localStorage
  }
  try {
    const raw = localStorage.getItem(`${LS_JOURNAL_PREFIX}${vaultName}`);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as OperationJournalEntry[];
    }
  } catch {
    // ignore
  }
  return [];
}

export async function saveOperationJournal(
  vaultName: string,
  entries: OperationJournalEntry[]
): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  const bounded = entries.slice(-MAX_JOURNAL_ENTRIES);
  try {
    await idbPut(JOURNAL_STORE_NAME, journalKey(vaultName), bounded);
  } catch {
    // ignore
  }
  try {
    localStorage.setItem(`${LS_JOURNAL_PREFIX}${vaultName}`, JSON.stringify(bounded));
  } catch {
    // ignore quota errors
  }
}

export async function appendOperationJournalEntries(
  vaultName: string,
  entries: OperationJournalEntry[]
): Promise<OperationJournalEntry[]> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return [];
  const existing = await loadOperationJournal(vaultName);
  const byId = new Map<string, OperationJournalEntry>();
  for (const e of existing) byId.set(e.id, e);
  for (const e of entries) byId.set(e.id, e);
  const merged = Array.from(byId.values())
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(-MAX_JOURNAL_ENTRIES);
  await saveOperationJournal(vaultName, merged);
  return merged;
}

export async function clearOperationJournal(vaultName: string): Promise<void> {
  if (!vaultName || vaultName === UNMOUNTED_WORKSPACE) return;
  try {
    await idbDelete(JOURNAL_STORE_NAME, journalKey(vaultName));
  } catch {
    // ignore
  }
  try {
    localStorage.removeItem(`${LS_JOURNAL_PREFIX}${vaultName}`);
  } catch {
    // ignore
  }
}

function sanitizeSafeSubpath(raw: unknown, fallback: string, allowEmpty = false): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = sanitizeShortText(raw, 120).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return allowEmpty ? '' : fallback;
  if (
    cleaned.includes('..') ||
    cleaned.includes('//') ||
    /^[a-zA-Z]:/.test(cleaned) ||
    /[<>:"|?*]/.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

export function sanitizeOrganizationConfig(
  raw: unknown,
  options?: { forceAutoOff?: boolean }
): OrganizationConfig {
  const src = raw && typeof raw === 'object' ? (raw as Partial<OrganizationConfig>) : {};
  const rawFolders =
    src.layerFolders && typeof src.layerFolders === 'object'
      ? (src.layerFolders as Partial<Record<DomainLayer, unknown>>)
      : {};

  const layers: DomainLayer[] = [
    'FILES_ASSETS',
    'KNOWLEDGE',
    'TASKS_PROJECTS',
    'TOOLS_SYSTEMS',
    'ARCHIVE_BACKUP',
  ];
  const layerFolders = { ...DEFAULT_DOMAIN_LAYER_FOLDERS };
  for (const layer of layers) {
    layerFolders[layer] = sanitizeSafeSubpath(
      rawFolders[layer],
      DEFAULT_DOMAIN_LAYER_FOLDERS[layer],
      false
    );
  }

  return {
    organizationRootSubpath: sanitizeSafeSubpath(
      src.organizationRootSubpath,
      DEFAULT_ORGANIZATION_CONFIG.organizationRootSubpath,
      true
    ),
    layerFolders,
    trashFolder: sanitizeSafeSubpath(src.trashFolder, DEFAULT_ORGANIZATION_CONFIG.trashFolder, false),
    autoOrganizeEnabled: options?.forceAutoOff ? false : Boolean(src.autoOrganizeEnabled),
    requireApprovalForAutoOrganize:
      src.requireApprovalForAutoOrganize === undefined
        ? true
        : Boolean(src.requireApprovalForAutoOrganize),
  };
}

export async function saveWorkspaceState(
  state: WorkspacePersistedState
): Promise<VaultRegistryEntry[]> {
  await ensureLegacyMigrated();
  const currentRegistry = await readRegistryRaw();

  if (!state.workspaceName || state.workspaceName === UNMOUNTED_WORKSPACE) {
    return currentRegistry;
  }

  const normalized = hydrateStateDefaults(state);
  await writeVaultPayload(normalized);
  const nextRegistry = upsertRegistry(currentRegistry, {
    name: normalized.workspaceName,
    updatedAt: normalized.updatedAt || Date.now(),
    fileCount: normalized.nodes.length,
  });
  await writeRegistryRaw(nextRegistry);
  await setActiveVaultName(normalized.workspaceName);
  return nextRegistry;
}

async function readRawVaultPayload(targetName: string): Promise<unknown> {
  try {
    const result = await idbGet<unknown>(STORE_NAME, workspaceKey(targetName));
    if (result !== undefined) {
      return result;
    }
  } catch {
    // Fall through to localStorage
  }

  try {
    const raw = localStorage.getItem(`${LS_VAULT_PREFIX}${targetName}`);
    if (raw) {
      return JSON.parse(raw);
    }
  } catch {
    // Ignore parse error
  }

  return null;
}

export async function loadWorkspaceState(
  vaultName?: string
): Promise<WorkspacePersistedState | null> {
  await ensureLegacyMigrated();
  const targetName = vaultName || (await loadActiveVaultName());
  if (!targetName || targetName === UNMOUNTED_WORKSPACE) return null;

  const rawPayload = await readRawVaultPayload(targetName);
  if (!rawPayload) return null;

  const validation = validateRawWorkspacePayload(rawPayload);
  if (!validation.valid) return null;

  // Capture a recovery snapshot before upgrading an older schema version on disk
  if (validation.detectedVersion < WORKSPACE_SCHEMA_VERSION) {
    await saveMigrationRecoverySnapshot(targetName, rawPayload, validation.detectedVersion);
  }

  try {
    const migrated = migrateWorkspaceState(rawPayload);
    const hydrated = hydrateStateDefaults(migrated.state);
    if (migrated.migrated) {
      await writeVaultPayload(hydrated);
    }
    return hydrated;
  } catch {
    return null;
  }
}

export async function deleteVault(vaultName: string): Promise<VaultRegistryEntry[]> {
  await ensureLegacyMigrated();
  const target = sanitizeShortText(vaultName, 64);
  if (!target || target === UNMOUNTED_WORKSPACE) {
    return readRegistryRaw();
  }

  try {
    localStorage.removeItem(`${LS_VAULT_PREFIX}${target}`);
  } catch {
    // ignore
  }
  try {
    await idbDelete(STORE_NAME, workspaceKey(target));
  } catch {
    // ignore
  }
  await clearDirectoryHandle(target);
  await deleteMigrationRecoverySnapshot(target);
  await clearScanCheckpoint(target);
  await clearOperationJournal(target);

  const current = await readRegistryRaw();
  const next = current.filter((v) => v.name !== target);
  await writeRegistryRaw(next);

  const activeName = await loadActiveVaultName();
  if (activeName === target) {
    await setActiveVaultName(null);
  }
  return next;
}

export async function clearWorkspaceState(vaultName?: string): Promise<VaultRegistryEntry[]> {
  const target = vaultName || (await loadActiveVaultName());
  if (target && target !== UNMOUNTED_WORKSPACE) {
    return deleteVault(target);
  }
  await setActiveVaultName(null);
  return readRegistryRaw();
}

export function hydrateStateDefaults(
  input: Partial<WorkspacePersistedState>
): WorkspacePersistedState {
  const theme: ThemeMode = input.theme === 'crt80' ? 'crt80' : 'rams';
  const tags = new Set<string>(DEFAULT_GLOBAL_TAGS);
  if (Array.isArray(input.globalTags)) {
    input.globalTags.forEach((t) => {
      const clean = sanitizeShortText(t, 48);
      if (clean) tags.add(clean);
    });
  }
  if (Array.isArray(input.nodes)) {
    input.nodes.forEach((n) =>
      n.tags?.forEach((t) => {
        const clean = sanitizeShortText(t, 48);
        if (clean) tags.add(clean);
      })
    );
  }

  const rawEndpoint =
    typeof input.ollama?.endpoint === 'string'
      ? input.ollama.endpoint.trim()
      : DEFAULT_OLLAMA_CONFIG.endpoint;
  const safeEndpoint = isSafeLoopbackOllamaUrl(rawEndpoint)
    ? rawEndpoint
    : DEFAULT_OLLAMA_CONFIG.endpoint;

  const cleanName = sanitizeShortText(input.workspaceName, 64) || UNMOUNTED_WORKSPACE;
  const nodes = Array.isArray(input.nodes) ? input.nodes : [];

  return {
    version: WORKSPACE_SCHEMA_VERSION,
    schemaVersion: Math.max(
      WORKSPACE_SCHEMA_VERSION,
      typeof input.schemaVersion === 'number' ? input.schemaVersion : WORKSPACE_SCHEMA_VERSION
    ),
    workspaceName: cleanName,
    nodes,
    manualLinks: Array.isArray(input.manualLinks) ? input.manualLinks : [],
    folderRules: Array.isArray(input.folderRules) ? input.folderRules : [],
    globalTags: Array.from(tags),
    theme,
    ollama: {
      enabled: Boolean(input.ollama?.enabled) && isSafeLoopbackOllamaUrl(rawEndpoint),
      endpoint: safeEndpoint,
      model: sanitizeShortText(input.ollama?.model, 64) || DEFAULT_OLLAMA_CONFIG.model,
    },
    updatedAt: typeof input.updatedAt === 'number' ? input.updatedAt : Date.now(),
    workspaceState:
      input.workspaceState ?? (nodes.length > 0 && cleanName !== UNMOUNTED_WORKSPACE ? 'READY' : 'UNMOUNTED'),
    relationships: Array.isArray(input.relationships) ? input.relationships : [],
    scanSessions: Array.isArray(input.scanSessions) ? input.scanSessions.slice(-20) : [],
    reviewTasks: Array.isArray(input.reviewTasks) ? input.reviewTasks : [],
    operationPlans: Array.isArray(input.operationPlans) ? input.operationPlans : [],
    auditLog: Array.isArray(input.auditLog) ? input.auditLog.slice(-200) : [],
    operationJournal: Array.isArray(input.operationJournal)
      ? input.operationJournal.slice(-MAX_JOURNAL_ENTRIES)
      : [],
    organizationConfig: sanitizeOrganizationConfig(input.organizationConfig),
    ...(input.activeScanCheckpoint ? { activeScanCheckpoint: input.activeScanCheckpoint } : {}),
    ...(input.preservedUnknownFields && Object.keys(input.preservedUnknownFields).length > 0
      ? { preservedUnknownFields: input.preservedUnknownFields }
      : {}),
  };
}

export function exportWorkspaceToJson(state: WorkspacePersistedState): void {
  const portable = serializeWorkspaceForExport(state);
  const blob = new Blob([JSON.stringify(portable, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = state.workspaceName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const stamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `braun-graph-01_${safeName}_${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function sanitizeImportedNode(node: FileNode): FileNode {
  const cleanTags = Array.isArray(node.tags)
    ? Array.from(new Set(node.tags.map((t) => sanitizeShortText(t, 48)).filter(Boolean)))
    : [];

  const cleanRepresentations = Array.isArray(node.representations)
    ? node.representations
        .filter((r) => Boolean(r && typeof r === 'object' && typeof r.id === 'string'))
        .slice(0, 8)
        .map((r) => ({
          ...r,
          id: sanitizeShortText(r.id, 64) || r.id,
          fileId: sanitizeShortText(r.fileId, 240) || node.id,
          mimeOrExt: sanitizeShortText(r.mimeOrExt, 32) || node.ext,
          summary: r.summary ? sanitizeShortText(r.summary, 280) : undefined,
          errorMessage: r.errorMessage ? sanitizeShortText(r.errorMessage, 160) : undefined,
        }))
    : undefined;

  const cleanFacts = Array.isArray(node.facts)
    ? node.facts
        .filter((f) => Boolean(f && typeof f === 'object' && typeof f.id === 'string'))
        .slice(0, 40)
        .map((f) => ({
          ...f,
          id: sanitizeShortText(f.id, 64) || f.id,
          fileId: sanitizeShortText(f.fileId, 240) || node.id,
          key: sanitizeShortText(f.key, 48) || f.key,
          value: sanitizeShortText(f.value, 140),
        }))
        .filter((f) => f.value.length > 0)
    : undefined;

  const cleanHistory = Array.isArray(node.classificationHistory)
    ? node.classificationHistory
        .filter((d) => Boolean(d && typeof d === 'object' && typeof d.id === 'string'))
        .slice(-16)
        .map((d) => ({
          ...d,
          id: sanitizeShortText(d.id, 80) || d.id,
          fileId: sanitizeShortText(d.fileId, 240) || node.id,
          proposedValue: sanitizeShortText(d.proposedValue, 120),
          reason: sanitizeShortText(d.reason, 180) || 'Imported decision',
          supportingFactIds: Array.isArray(d.supportingFactIds)
            ? d.supportingFactIds.map((fid) => sanitizeShortText(fid, 80)).filter(Boolean).slice(0, 12)
            : [],
          conflictingWithIds: Array.isArray(d.conflictingWithIds)
            ? d.conflictingWithIds.map((cid) => sanitizeShortText(cid, 80)).filter(Boolean).slice(0, 8)
            : undefined,
        }))
    : undefined;

  return {
    ...node,
    name: sanitizeShortText(node.name, 180) || node.name,
    rootName: sanitizeShortText(node.rootName, 64) || node.rootName,
    johnnyDecimal: node.johnnyDecimal ? sanitizeShortText(node.johnnyDecimal, 48) || null : null,
    suggestedJd: sanitizeShortText(node.suggestedJd, 48),
    projectRef: node.projectRef ? sanitizeShortText(node.projectRef, 48) || undefined : undefined,
    confidenceReason: sanitizeShortText(node.confidenceReason, 120) || 'Imported metadata',
    tags: cleanTags,
    damMeta: node.damMeta
      ? {
          ...node.damMeta,
          brandContext: sanitizeShortText(node.damMeta.brandContext, 48),
        }
      : undefined,
    ...(cleanRepresentations ? { representations: cleanRepresentations } : {}),
    ...(cleanFacts ? { facts: cleanFacts } : {}),
    ...(cleanHistory ? { classificationHistory: cleanHistory } : {}),
    ...(node.lastError ? { lastError: sanitizeShortText(node.lastError, 160) } : {}),
  };
}

function sanitizeImportedFolderRule(rule: FolderRule): FolderRule {
  return {
    ...rule,
    id: sanitizeShortText(rule.id, 64) || `rule-${Date.now()}`,
    folderPath: sanitizeShortText(rule.folderPath, 240),
    extPattern: sanitizeShortText(rule.extPattern, 48) || '*',
    tags: Array.isArray(rule.tags)
      ? Array.from(new Set(rule.tags.map((t) => sanitizeShortText(t, 48)).filter(Boolean)))
      : [],
  };
}

export function parseImportedWorkspaceJson(text: string): WorkspacePersistedState {
  const parsed = JSON.parse(text) as unknown;
  const validation = validateRawWorkspacePayload(parsed);
  if (!validation.valid) {
    throw new Error(validation.errors.join(' '));
  }

  const migrated = migrateWorkspaceState(parsed).state;

  const sanitizedNodes = migrated.nodes
    .filter((n): n is FileNode => Boolean(n && typeof n === 'object' && typeof n.id === 'string'))
    .map(sanitizeImportedNode);

  const sanitizedRules = Array.isArray(migrated.folderRules)
    ? migrated.folderRules
        .filter((r): r is FolderRule => Boolean(r && typeof r === 'object'))
        .map(sanitizeImportedFolderRule)
    : [];

  const sanitizedGlobalTags = Array.isArray(migrated.globalTags)
    ? migrated.globalTags.map((t) => sanitizeShortText(t, 48)).filter(Boolean)
    : [];

  const sanitizedRelationships = sanitizeImportedRelationships(migrated.relationships);
  const sanitizedReviewTasks = sanitizeImportedReviewTasks(migrated.reviewTasks);
  const sanitizedOperationPlans = sanitizeImportedOperationPlans(migrated.operationPlans);

  const rawEndpoint =
    typeof migrated.ollama?.endpoint === 'string' ? migrated.ollama.endpoint.trim() : '';
  const safeEndpoint = isSafeLoopbackOllamaUrl(rawEndpoint)
    ? rawEndpoint
    : DEFAULT_OLLAMA_CONFIG.endpoint;

  const hydrated = hydrateStateDefaults({
    ...migrated,
    workspaceName: sanitizeShortText(migrated.workspaceName, 64) || 'Imported_Vault',
    nodes: sanitizedNodes,
    folderRules: sanitizedRules,
    globalTags: sanitizedGlobalTags,
    relationships: sanitizedRelationships,
    reviewTasks: sanitizedReviewTasks,
    operationPlans: sanitizedOperationPlans,
    organizationConfig: sanitizeOrganizationConfig(migrated.organizationConfig, {
      forceAutoOff: true,
    }),
    ollama: {
      // Never auto-enable local AI endpoints from untrusted imported JSON
      enabled: false,
      endpoint: safeEndpoint,
      model: sanitizeShortText(migrated.ollama?.model, 64) || DEFAULT_OLLAMA_CONFIG.model,
    },
  });

  // Explicitly ensure imported configs never auto-enable Ollama or autoOrganizeEnabled
  return {
    ...hydrated,
    organizationConfig: {
      ...(hydrated.organizationConfig ?? DEFAULT_ORGANIZATION_CONFIG),
      autoOrganizeEnabled: false,
    },
    ollama: {
      ...hydrated.ollama,
      enabled: false,
    },
  };
}
