import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const OUTPUT = path.join(ROOT, "build-result.json");
const INPUT = path.join(ROOT, "build-input", "ct_robot.ino");
const FQBN = String(process.env.FQBN || "").trim();
const PORT = Number(process.env.CT_LOCAL_BUILD_PORT || 18787);
const TOKEN = randomBytes(32).toString("hex");
const logs = [];

function log(message) {
  const line = String(message).slice(0, 2000);
  logs.push(line);
  process.stdout.write(`${line}\n`);
}

async function writeResult(payload) {
  await fs.writeFile(OUTPUT, JSON.stringify({ ...payload, logs }, null, 2), "utf8");
}

async function waitForService(child) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`Build service thoát sớm với mã ${child.exitCode}.`);
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Không khởi động được build service nội bộ: ${lastError?.message || "timeout"}`);
}

async function main() {
  let child;
  try {
    if (!FQBN) throw new Error("Thiếu FQBN đầu vào cho GitHub Actions.");
    const code = await fs.readFile(INPUT, "utf8");
    if (!code.trim()) throw new Error("Sketch đầu vào rỗng.");

    log(`▶ Build runner nhận yêu cầu cho ${FQBN}.`);
    log("▶ Khởi chạy Arduino CLI service nội bộ trên runner GitHub.");
    child = spawn(process.execPath, [path.join(ROOT, "server", "buildService.js")], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        BUILD_SERVICE_TOKEN: TOKEN,
        ARDUINO_DIRECTORIES_DATA: process.env.ARDUINO_DIRECTORIES_DATA || path.join(process.env.HOME || ROOT, ".arduino15"),
        ARDUINO_DIRECTORIES_DOWNLOADS: process.env.ARDUINO_DIRECTORIES_DOWNLOADS || path.join(process.env.HOME || ROOT, ".arduino15", "staging"),
        ARDUINO_DIRECTORIES_USER: process.env.ARDUINO_DIRECTORIES_USER || path.join(process.env.HOME || ROOT, "Arduino"),
      },
      stdio: "ignore",
    });

    await waitForService(child);
    log("✅ Arduino CLI service đã sẵn sàng.");
    const base = `http://127.0.0.1:${PORT}/api/jobs`;
    const startResponse = await fetch(base, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ code, fqbn: FQBN }),
      signal: AbortSignal.timeout(15_000),
    });
    const started = await startResponse.json().catch(() => ({}));
    if (!startResponse.ok || !started.jobId) throw new Error(started.error || `Không tạo được build job (HTTP ${startResponse.status}).`);

    let cursor = 0;
    const deadline = Date.now() + 4 * 60_000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 700));
      const poll = await fetch(`${base}?id=${encodeURIComponent(started.jobId)}&after=${cursor}`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      });
      const state = await poll.json().catch(() => ({}));
      if (!poll.ok) throw new Error(state.error || `Không đọc được trạng thái build (HTTP ${poll.status}).`);
      for (const line of state.logs || []) log(line);
      cursor = Number.isFinite(state.cursor) ? state.cursor : cursor;
      if (state.status === "completed") {
        await writeResult({ result: state.result });
        log("✅ Đã tạo artifact chương trình.");
        return;
      }
      if (state.status === "failed") throw new Error(state.error || "Arduino CLI báo biên dịch thất bại.");
      if (!(["queued", "running"].includes(state.status))) throw new Error(`Trạng thái build không xác định: ${state.status || "trống"}.`);
    }
    throw new Error("Biên dịch vượt quá thời gian chờ 4 phút.");
  } catch (error) {
    const message = error?.message || String(error);
    log(`❌ ${message}`);
    await writeResult({ error: message });
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode == null) {
      child.kill("SIGTERM");
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      if (child.exitCode == null) child.kill("SIGKILL");
    }
  }
}

await main();
