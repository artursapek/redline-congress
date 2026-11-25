import { REVISE_SDK_BUILD } from "revise/version";

/**
 * Browser cache of the editor's converted documents (Yjs state), so reopening
 * a comparison skips the Revise SDK's .docx import, which dominates load time
 * on large bills (several seconds for H.R. 1 in the 119th).
 *
 * Keys include the SDK build and CACHE_VERSION: bump CACHE_VERSION whenever
 * the diff or .docx writer changes what a comparison produces.
 */
const CACHE_VERSION = 5;
const DB_NAME = "rc-doc-cache";
const STORE = "docs";
const MAX_ENTRIES = 20;
/** Total compressed bytes kept (H.R. 1's redline is ~15MB raw, a few MB gzipped). */
const MAX_BYTES = 100 * 1024 * 1024;

interface Entry {
  key: string;
  /** gzip-compressed Yjs update. */
  state: Uint8Array;
  bytes: number;
  savedAt: number;
}

const KEY_PREFIX = `${CACHE_VERSION}:${REVISE_SDK_BUILD}:`;

export function docCacheKey(docKey: string): string {
  return KEY_PREFIX + docKey;
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  dbPromise ??= new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: "key" });
      store.createIndex("savedAt", "savedAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null); // private mode / blocked: just don't cache
  });
  return dbPromise;
}

export async function getCachedDoc(key: string): Promise<Uint8Array | null> {
  const db = await openDb();
  if (!db) return null;
  const entry = await new Promise<Entry | undefined>((resolve) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as Entry | undefined);
    req.onerror = () => resolve(undefined);
  });
  if (!entry) return null;
  try {
    return await gunzip(entry.state);
  } catch {
    return null; // corrupt or from an older format: treat as a miss
  }
}

/**
 * Shared, memoized lookup: the page starts it as soon as it knows which
 * comparison it will show (before fetching/diffing), and the editor reuses
 * the same read instead of opening IndexedDB again.
 */
const inflight = new Map<string, Promise<Uint8Array | null>>();
export function prefetchCachedDoc(key: string): Promise<Uint8Array | null> {
  let p = inflight.get(key);
  if (!p) {
    p = getCachedDoc(key).catch(() => null);
    inflight.set(key, p);
    // Short-lived: just long enough for the page and the editor to share it.
    void p.finally(() => setTimeout(() => inflight.delete(key), 10_000));
  }
  return p;
}

export async function putCachedDoc(key: string, raw: Uint8Array): Promise<void> {
  inflight.delete(key);
  const db = await openDb();
  if (!db) return;
  const state = await gzip(raw);
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    store.put({ key, state, bytes: state.byteLength, savedAt: Date.now() } satisfies Entry);
    // Walk newest → oldest: drop entries from other cache versions / SDK builds,
    // and anything beyond the entry or byte budget.
    let count = 0;
    let total = 0;
    store.index("savedAt").openCursor(null, "prev").onsuccess = (e) => {
      const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (!cursor) return;
      const entry = cursor.value as Partial<Entry> & { key: string };
      const size = entry.bytes ?? entry.state?.byteLength ?? 0;
      const current = entry.key.startsWith(KEY_PREFIX) && entry.bytes !== undefined;
      if (!current || count >= MAX_ENTRIES || total + size > MAX_BYTES) {
        cursor.delete();
      } else {
        count++;
        total += size;
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
  });
}

/**
 * Compare results (the diffed ParsedBill) are cached too: a comparison between
 * two published versions never changes, so a repeat visit skips the XML
 * download, both parses, the diff and the .docx build entirely.
 */
export function diffCacheKey(docKey: string): string {
  return `${KEY_PREFIX}diff:${docKey}`;
}

export async function getCachedJson<T>(key: string): Promise<T | null> {
  const bytes = await prefetchCachedDoc(key);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

export async function putCachedJson(key: string, value: unknown): Promise<void> {
  await putCachedDoc(key, new TextEncoder().encode(JSON.stringify(value)));
}
