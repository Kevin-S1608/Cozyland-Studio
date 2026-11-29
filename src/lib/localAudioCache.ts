export type CachedAudioKind = 'episode' | 'lab-original' | 'lab-generated';

interface CachedAudioEntry {
  cacheKey: string;
  uid: string;
  kind: CachedAudioKind;
  assetId: string;
  mimeType: string;
  blob: Blob;
  sizeBytes: number;
  updatedAt: number;
}

const DB_NAME = 'cozyland_free_audio_cache_v1';
const STORE_NAME = 'audio_blobs';
const MAX_ENTRIES_PER_USER = 24;

function makeKey(uid: string, kind: CachedAudioKind, assetId: string): string {
  return `${uid}::${kind}::${assetId}`;
}

function openAudioDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'cacheKey' });
          store.createIndex('by_uid', 'uid', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getCachedAudioBlob(
  uid: string | undefined,
  kind: CachedAudioKind,
  assetId: string
): Promise<Blob | null> {
  if (!uid || !assetId) return null;
  const db = await openAudioDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(makeKey(uid, kind, assetId));
      req.onsuccess = () => {
        const entry = req.result as CachedAudioEntry | undefined;
        resolve(entry && entry.uid === uid && entry.blob ? entry.blob : null);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function putCachedAudioBlob(
  uid: string | undefined,
  kind: CachedAudioKind,
  assetId: string,
  blob: Blob
): Promise<void> {
  if (!uid || !assetId || !blob || blob.size === 0 || blob.size > 40 * 1024 * 1024) return;
  const db = await openAudioDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const entry: CachedAudioEntry = {
        cacheKey: makeKey(uid, kind, assetId),
        uid,
        kind,
        assetId,
        mimeType: blob.type || 'audio/wav',
        blob,
        sizeBytes: blob.size,
        updatedAt: Date.now(),
      };
      store.put(entry);

      // Keep per-user IndexedDB bounded cleanly
      const idx = store.index('by_uid');
      const allReq = idx.getAll(uid);
      allReq.onsuccess = () => {
        const list = (allReq.result as CachedAudioEntry[]) || [];
        if (list.length > MAX_ENTRIES_PER_USER) {
          list.sort((a, b) => a.updatedAt - b.updatedAt);
          const toDelete = list.slice(0, list.length - MAX_ENTRIES_PER_USER);
          for (const old of toDelete) {
            store.delete(old.cacheKey);
          }
        }
      };

      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function deleteCachedAudioBlob(
  uid: string | undefined,
  kind: CachedAudioKind,
  assetId: string
): Promise<void> {
  if (!uid || !assetId) return;
  const db = await openAudioDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(makeKey(uid, kind, assetId));
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
