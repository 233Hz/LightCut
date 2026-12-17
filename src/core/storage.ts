import type { Asset, MediaFolder, Project } from './types';

const DB_NAME = 'lightcut-db';
const DB_VERSION = 1;
const STORE = 'kv';
const SNAPSHOT_KEY = 'editor-snapshot-v1';

export interface EditorSnapshot {
  project: Project;
  assets: Asset[];
  /** Added after v1 shipped; older snapshots omit it and load as an empty library tree. */
  folders?: MediaFolder[];
  version: 1;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

export async function idbGet<T>(key: string): Promise<T | undefined> {
  try {
    const db = await openDb();
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    return undefined;
  }
}

export async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
  db.close();
}

export async function idbDelete(key: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // best effort
  }
}

export async function saveSnapshot(snapshot: EditorSnapshot): Promise<void> {
  await idbSet(SNAPSHOT_KEY, snapshot);
}

export async function loadSnapshot(): Promise<EditorSnapshot | undefined> {
  return idbGet<EditorSnapshot>(SNAPSHOT_KEY);
}

type DirHandle = FileSystemDirectoryHandle;

async function rootDirectory(): Promise<DirHandle | null> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.getDirectory) {
      return await navigator.storage.getDirectory();
    }
  } catch {
    // OPFs can be unavailable (private browsing, older browsers)
  }
  return null;
}

async function subdirectory(name: string, create = true): Promise<DirHandle | null> {
  const root = await rootDirectory();
  if (!root) return null;
  try {
    return await root.getDirectoryHandle(name, { create });
  } catch {
    return null;
  }
}

function fileKey(assetId: string): string {
  return `file:${assetId}`;
}

export async function saveAssetFile(assetId: string, file: File | Blob): Promise<'opfs' | 'idb'> {
  const dir = await subdirectory('assets');
  if (dir) {
    try {
      const handle = await dir.getFileHandle(`${assetId}.bin`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(file);
      await writable.close();
      return 'opfs';
    } catch {
      // Quota or OPFS failure → fall through to IndexedDB
    }
  }
  await idbSet(fileKey(assetId), file);
  return 'idb';
}

export async function loadAssetFile(assetId: string): Promise<File | Blob | undefined> {
  const dir = await subdirectory('assets', false);
  if (dir) {
    try {
      const handle = await dir.getFileHandle(`${assetId}.bin`);
      return await handle.getFile();
    } catch {
      // not in OPFS; try IndexedDB fallback
    }
  }
  return idbGet<File | Blob>(fileKey(assetId));
}

export async function deleteAssetFile(assetId: string): Promise<void> {
  const dir = await subdirectory('assets', false);
  if (dir) {
    try {
      await dir.removeEntry(`${assetId}.bin`);
    } catch {
      // ignore missing file
    }
  }
  await idbDelete(fileKey(assetId));
}

export async function saveExportToOpfs(fileName: string, blob: Blob): Promise<void> {
  const dir = await subdirectory('exports');
  if (!dir) return;
  try {
    const handle = await dir.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
  } catch {
    // Downloads still work if OPFS staging fails.
  }
}

export async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch {
    // optional
  }
}

export async function clearStoredData(): Promise<void> {
  await idbDelete(SNAPSHOT_KEY);
}
