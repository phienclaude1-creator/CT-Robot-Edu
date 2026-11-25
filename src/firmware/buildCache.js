/**
 * Cache successful compiler artifacts in IndexedDB so the same Blockly program
 * can still be uploaded over USB when the network/GitHub Actions is unavailable.
 * Cache key includes the exact generated source and board FQBN.
 */
const DB_NAME = "ct-robot-edu-build-cache";
const DB_VERSION = 1;
const STORE_NAME = "artifacts";
const MAX_ENTRIES = 12;
const MAX_ENTRY_CHARS = 18 * 1024 * 1024;
const memoryCache = new Map();

function getCrypto() {
  return globalThis.crypto?.subtle ? globalThis.crypto : null;
}

export async function createBuildCacheKey(code, fqbn) {
  if (typeof code !== "string" || typeof fqbn !== "string" || !fqbn) {
    throw new Error("Không thể tạo khóa cache cho chương trình/board không hợp lệ.");
  }
  const cryptoApi = getCrypto();
  if (!cryptoApi) throw new Error("Trình duyệt không hỗ trợ SHA-256 để lưu cache build an toàn.");
  const bytes = new TextEncoder().encode(`${fqbn}\0${code}`);
  const digest = await cryptoApi.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.resolve(null);
  return new Promise(resolve => {
    let request;
    try { request = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (_) { resolve(null); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
        store.createIndex("savedAt", "savedAt", { unique: false });
        store.createIndex("fqbn", "fqbn", { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

export async function saveCachedBuild(code, fqbn, build) {
  try {
    if (!build || (!build.artifact && !build.artifacts?.length)) return false;
    const serializedLength = JSON.stringify(build).length;
    if (serializedLength > MAX_ENTRY_CHARS) return false;
    const key = await createBuildCacheKey(code, fqbn);
    const record = { key, fqbn, build, savedAt: Date.now(), size: serializedLength };
    const db = await openDatabase();
    if (!db) {
      memoryCache.set(key, record);
      while (memoryCache.size > MAX_ENTRIES) memoryCache.delete(memoryCache.keys().next().value);
      return true;
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      const allRequest = store.getAll();
      allRequest.onsuccess = () => {
        const records = (allRequest.result || []).sort((a, b) => b.savedAt - a.savedAt);
        for (const stale of records.slice(MAX_ENTRIES)) store.delete(stale.key);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Không lưu được cache build."));
      tx.onabort = () => reject(tx.error || new Error("Giao dịch cache build bị hủy."));
    });
    db.close();
    return true;
  } catch (_) {
    return false;
  }
}

export async function getCachedBuild(code, fqbn) {
  try {
    const key = await createBuildCacheKey(code, fqbn);
    const db = await openDatabase();
    if (!db) return memoryCache.get(key)?.build || null;
    const tx = db.transaction(STORE_NAME, "readonly");
    const record = await requestResult(tx.objectStore(STORE_NAME).get(key));
    db.close();
    return record?.build || null;
  } catch (_) {
    return null;
  }
}

export async function clearBuildCache() {
  memoryCache.clear();
  const db = await openDatabase();
  if (!db) return;
  await new Promise(resolve => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = tx.onerror = tx.onabort = resolve;
  });
  db.close();
}
