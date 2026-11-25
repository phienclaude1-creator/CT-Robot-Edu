import { resolveBuildApiUrl, BUILD_API_MISSING_MESSAGE } from "./apiBase.js";
import { getCachedBuild, saveCachedBuild } from "./firmware/buildCache.js";

/* =====================================================
   BIÊN DỊCH SKETCH
   - Development: Vite local API trả NDJSON, cần Arduino CLI trên máy phát triển.
   - Production: Netlify Function dispatch GitHub Actions và polling run/artifact.
     Không cần máy chủ Docker luôn bật; GitHub runner chỉ chạy khi có yêu cầu build.
===================================================== */

async function responseError(response) {
  let detail = "";
  try {
    const raw = (await response.text()).trim();
    if (raw) {
      try {
        const payload = JSON.parse(raw);
        detail = String(payload?.error || payload?.message || raw);
      } catch (_) { detail = raw; }
    }
  } catch (_) {}
  return new Error(detail || `Máy chủ biên dịch lỗi (HTTP ${response.status})`);
}

/** Đọc các bản tin NDJSON từ một Response trong môi trường phát triển. */
export async function readBuildResponse(response, onLog, { requireArtifact = true } = {}) {
  if (!response?.ok || !response.body) throw await responseError(response);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  let result = null;

  const consumeLine = raw => {
    const line = raw.trim();
    if (!line) return;
    let message;
    try { message = JSON.parse(line); }
    catch (_) { throw new Error(`Phản hồi biên dịch không hợp lệ: ${line.slice(0, 300)}`); }
    if (message.log) onLog?.(String(message.log));
    if (message.error) throw new Error(String(message.error));
    if (message.done) {
      done = true;
      result = {
        artifact: message.artifact ?? message.hex ?? message.bin ?? null,
        artifacts: Array.isArray(message.artifacts) ? message.artifacts : null,
        format: message.format || (message.bin ? "bin" : message.hex ? "hex" : null),
        encoding: message.encoding || (message.bin ? "base64" : "utf8"),
        address: message.address == null ? null : Number(message.address),
        flashSizeBytes: message.flashSizeBytes == null ? null : Number(message.flashSizeBytes),
        fileName: message.fileName || null,
      };
    }
  };

  try {
    while (true) {
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        consumeLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeLine(buffer);
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }

  if (!done) throw new Error("Máy chủ kết thúc nhưng không xác nhận biên dịch hoàn tất.");
  if (requireArtifact && !result?.artifact && !result?.artifacts?.length) {
    throw new Error("Biên dịch không trả về file đầu ra (.hex hoặc .bin).");
  }
  return result || { artifact: null, artifacts: null, format: null, encoding: null, address: null, fileName: null };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function compileThroughJobApi(url, code, fqbn, onLog) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, fqbn }),
    });
  } catch (_) {
    throw new Error(BUILD_API_MISSING_MESSAGE);
  }
  if (!response.ok) throw await responseError(response);

  let started;
  try { started = await response.json(); }
  catch (_) { throw new Error("Dịch vụ build không trả về mã tác vụ hợp lệ."); }
  const jobId = started?.jobId;
  if (typeof jobId !== "string" || !jobId) {
    throw new Error(started?.error || "Dịch vụ build không tạo được tác vụ biên dịch.");
  }

  onLog?.(`▶ Đã gửi tác vụ biên dịch tới GitHub Actions (${jobId}).`);
  if (started.runUrl) onLog?.(`↗ Theo dõi build: ${started.runUrl}`);
  onLog?.("ℹ Runner miễn phí có thể mất thêm thời gian ở lần đầu cài toolchain của từng họ board.");
  let cursor = 0;
  const deadline = Date.now() + 1_800_000;
  while (Date.now() < deadline) {
    await wait(3000);
    let poll;
    try {
      poll = await fetch(`${url}?id=${encodeURIComponent(jobId)}&after=${cursor}`, {
        method: "GET",
        cache: "no-store",
      });
    } catch (_) {
      throw new Error("Mất kết nối khi đang theo dõi quá trình biên dịch. Hãy thử nạp lại.");
    }
    if (!poll.ok) throw await responseError(poll);

    let state;
    try { state = await poll.json(); }
    catch (_) { throw new Error("Trạng thái build trả về không hợp lệ."); }
    for (const line of state.logs || []) onLog?.(String(line));
    cursor = Number.isFinite(state.cursor) ? state.cursor : cursor;

    if (state.status === "failed") throw new Error(state.error || "Biên dịch thất bại.");
    if (state.status === "completed") {
      const result = state.result;
      if (!result?.artifact && !result?.artifacts?.length) {
        throw new Error("Tác vụ hoàn tất nhưng không có file chương trình.");
      }
      onLog?.("✅ Dịch vụ build đã hoàn tất và trả file chương trình.");
      return result;
    }
    if (!['queued', 'running'].includes(state.status)) {
      throw new Error(`Trạng thái tác vụ không xác định: ${state.status || "trống"}.`);
    }
  }

  throw new Error("Biên dịch vượt quá thời gian chờ 30 phút. Hãy kiểm tra trạng thái GitHub Actions rồi thử lại.");
}

export async function compileSketch(code, onLog, fqbn) {
  if (typeof code !== "string" || !code.trim()) throw new Error("Chưa có mã Arduino để biên dịch.");
  if (!fqbn) throw new Error("Chưa chọn cấu hình board/FQBN để biên dịch.");

  const cachedBuild = await getCachedBuild(code, fqbn);
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  const localDevelopment = Boolean(import.meta.env?.DEV);

  // In local development, /api/compile is served by the local Vite middleware.
  // It must still be tried while the Internet is offline: Arduino CLI/toolchains
  // may already be installed on this computer and can compile without Internet.
  if (!localDevelopment && offline) {
    if (!cachedBuild) {
      throw new Error("Đang ngoại tuyến và chưa có bản build đã lưu cho đúng chương trình/board này. Hãy kết nối Internet một lần, biên dịch thành công rồi mới có thể nạp lại offline.");
    }
    onLog?.("📦 Đang ngoại tuyến: sử dụng file firmware đã lưu trong bộ nhớ trình duyệt (đúng mã nguồn và board).");
    return { ...cachedBuild, fromCache: true };
  }

  const url = resolveBuildApiUrl();
  try {
    let result;
    if (localDevelopment) {
      let response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, fqbn }),
        });
      } catch (_) { throw new Error("Không kết nối được bộ biên dịch cục bộ. Kiểm tra CHAY_CT_ROBOT_EDU đang chạy và Arduino CLI/toolchain đã được cài."); }
      result = await readBuildResponse(response, onLog, { requireArtifact: true });
    } else {
      result = await compileThroughJobApi(url, code, fqbn, onLog);
    }
    const cached = await saveCachedBuild(code, fqbn, result);
    if (cached) onLog?.("💾 Đã lưu bản firmware vào bộ nhớ trình duyệt để có thể nạp lại khi offline.");
    return result;
  } catch (error) {
    if (cachedBuild) {
      onLog?.(`⚠ Không thể build bằng ${localDevelopment ? "Arduino CLI cục bộ" : "dịch vụ trực tuyến"} (${error.message || error}). Dùng artifact đã lưu trước đó vì mã nguồn và board khớp chính xác.`);
      return { ...cachedBuild, fromCache: true };
    }
    throw error;
  }
}
