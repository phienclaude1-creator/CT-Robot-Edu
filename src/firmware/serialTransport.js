/** Shared Web Serial transport for factory ROM bootloaders. */
export class SerialByteQueue {
  constructor() {
    this.bytes = [];
    this.waiters = [];
  }

  push(chunk) {
    for (const byte of chunk) this.bytes.push(byte);
    const waiters = this.waiters.splice(0);
    waiters.forEach(resolve => resolve());
  }

  clear() { this.bytes.length = 0; }

  async readByte(timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.bytes.length) {
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await new Promise(resolve => {
        let timer;
        const wake = () => { clearTimeout(timer); resolve(); };
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter(item => item !== wake);
          resolve();
        }, left);
        this.waiters.push(wake);
      });
    }
    return this.bytes.shift();
  }

  async readBytes(count, timeoutMs = 1000) {
    const result = [];
    const deadline = Date.now() + timeoutMs;
    for (let i = 0; i < count; i += 1) {
      const byte = await this.readByte(Math.max(0, deadline - Date.now()));
      if (byte === null) throw new Error(`Thiếu dữ liệu phản hồi (${i}/${count} byte).`);
      result.push(byte);
    }
    return Uint8Array.from(result);
  }
}

export class WebSerialTransport {
  constructor(port) {
    this.port = port;
    this.queue = new SerialByteQueue();
    this.reader = null;
    this.writer = null;
    this.closed = false;
  }

  async open(options = {}) {
    await this.port.open({ bufferSize: 4096, ...options });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.pumpPromise = (async () => {
      try {
        while (!this.closed) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value?.length) this.queue.push(value);
        }
      } catch (_) {
        // Port removal or reader cancellation is surfaced by the next protocol timeout.
      }
    })();
    return this;
  }

  async write(data) {
    if (!this.writer) throw new Error("Cổng serial chưa được mở.");
    await this.writer.write(data instanceof Uint8Array ? data : Uint8Array.from(data));
  }

  async setSignals(signals) {
    if (typeof this.port.setSignals !== "function") return false;
    await this.port.setSignals(signals);
    return true;
  }

  async close() {
    this.closed = true;
    try { await this.reader?.cancel(); } catch (_) {}
    try { await this.pumpPromise; } catch (_) {}
    try { this.reader?.releaseLock(); } catch (_) {}
    try { this.writer?.releaseLock(); } catch (_) {}
    this.reader = null;
    this.writer = null;
    try { if (this.port.readable || this.port.writable) await this.port.close(); } catch (_) {}
  }
}

export function webSerialAvailable() {
  return typeof navigator !== "undefined" && !!navigator.serial;
}

// Prime the permission cache while the page is idle. Do not await getPorts() inside
// the click handler before requestPort(): requestPort must be invoked while the
// user's transient activation from the Nạp button is still available.
let authorizedPortCache = [];
let authorizedPortCacheReady = false;
async function refreshAuthorizedPortCache() {
  if (!webSerialAvailable()) return;
  try {
    authorizedPortCache = await navigator.serial.getPorts();
    authorizedPortCacheReady = true;
  } catch (_) {
    authorizedPortCacheReady = false;
  }
}
if (webSerialAvailable()) {
  void refreshAuthorizedPortCache();
  navigator.serial.addEventListener?.("connect", () => { void refreshAuthorizedPortCache(); });
  navigator.serial.addEventListener?.("disconnect", () => { void refreshAuthorizedPortCache(); });
}

/** Reuse one previously authorized port when it is unambiguous; otherwise open the picker. */
export async function getOrRequestSerialPort({ filters = [] } = {}) {
  if (!webSerialAvailable()) {
    throw new Error("Trình duyệt không hỗ trợ Web Serial. Hãy dùng Chrome hoặc Edge trên máy tính và mở website bằng HTTPS.");
  }
  if (authorizedPortCacheReady && authorizedPortCache.length === 1) return authorizedPortCache[0];

  // This call is intentionally made before any awaited operation in this click path.
  const port = await navigator.serial.requestPort(filters.length ? { filters } : undefined);
  void refreshAuthorizedPortCache();
  return port;
}

export function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
