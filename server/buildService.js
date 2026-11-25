/**
 * Temporary local build API used inside a GitHub Actions runner.
 * It never accesses a user's USB/serial port. The runner starts this process for one
 * sketch build, polls its job, stores the result as an Actions artifact, then exits.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import http from "node:http";
import { DEFAULT_FQBN, resolveFqbn } from "../src/boardTargets.js";
import { handleCompile } from "./buildServer.js";

const PORT = Number(process.env.PORT || process.env.CT_BUILD_SERVICE_PORT || 8787);
const TOKEN = String(process.env.BUILD_SERVICE_TOKEN || "").trim();
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_JOBS = 2;
const JOB_TTL_MS = 30 * 60 * 1000;
const jobs = new Map();

if (!TOKEN) {
  console.error("BUILD_SERVICE_TOKEN must be configured before starting the build service.");
  process.exit(1);
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Sketch vượt quá dung lượng cho phép (4 MB)."), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (_) { reject(Object.assign(new Error("JSON yêu cầu không hợp lệ."), { statusCode: 400 })); }
    });
    req.on("error", reject);
  });
}

function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.createdAt > JOB_TTL_MS && job.status !== "running") jobs.delete(id);
  }
}

class JobResponse extends EventEmitter {
  constructor(job) {
    super();
    this.job = job;
    this.headers = {};
    this.statusCode = 200;
    this.destroyed = false;
    this.writableEnded = false;
    this.buffer = "";
  }

  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
  }

  write(chunk) {
    if (this.writableEnded) return false;
    this.buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      this.consume(line);
    }
    return true;
  }

  consume(line) {
    if (!line) return;
    let message;
    try { message = JSON.parse(line); }
    catch (_) {
      this.job.status = "failed";
      this.job.error = `Dịch vụ biên dịch trả về dữ liệu không hợp lệ: ${line.slice(0, 300)}`;
      return;
    }
    if (message.log) {
      this.job.logs.push(String(message.log));
      if (this.job.logs.length > 500) this.job.logs.splice(0, this.job.logs.length - 500);
    }
    if (message.done) {
      const result = {
        artifact: message.artifact ?? message.hex ?? message.bin ?? null,
        artifacts: Array.isArray(message.artifacts) ? message.artifacts : null,
        format: message.format || (message.bin ? "bin" : message.hex ? "hex" : null),
        encoding: message.encoding || (message.bin ? "base64" : "utf8"),
        address: message.address == null ? null : Number(message.address),
        flashSizeBytes: message.flashSizeBytes == null ? null : Number(message.flashSizeBytes),
        fileName: message.fileName || null,
      };
      if (Buffer.byteLength(JSON.stringify(result), "utf8") > 4 * 1024 * 1024) {
        this.job.status = "failed";
        this.job.error = "File build vượt giới hạn 4 MB của API. Hãy giảm kích thước chương trình hoặc dùng profile Flash phù hợp.";
      } else {
        this.job.result = result;
        this.job.status = "completed";
      }
    }
    if (message.error) {
      this.job.error = String(message.error);
      this.job.status = "failed";
    }
    this.job.updatedAt = Date.now();
  }

  end(chunk) {
    if (chunk != null) this.write(chunk);
    if (this.buffer.trim()) this.consume(this.buffer.trim());
    this.buffer = "";
    this.writableEnded = true;
    if (this.job.status === "running") {
      this.job.status = "failed";
      this.job.error = this.statusCode >= 400
        ? "Dịch vụ build từ chối yêu cầu."
        : "Tiến trình build kết thúc nhưng không trả về kết quả.";
    }
    this.job.updatedAt = Date.now();
    this.emit("finish");
  }
}

function launchBuild(job, code, fqbn) {
  job.status = "running";
  job.updatedAt = Date.now();
  job.logs.push(`Đang biên dịch cho ${fqbn}...`);

  const body = Buffer.from(JSON.stringify({ code, fqbn }), "utf8");
  const req = Readable.from([body]);
  req.method = "POST";
  req.headers = { "content-length": String(body.length) };
  const res = new JobResponse(job);
  handleCompile(req, res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, { ok: true, service: "ct-robot-edu-build", jobs: jobs.size });
    return;
  }

  if (pathname !== "/api/jobs") {
    sendJson(res, 404, { error: "Not Found" });
    return;
  }

  const auth = String(req.headers.authorization || "");
  if (auth !== `Bearer ${TOKEN}`) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  pruneJobs();

  if (req.method === "POST") {
    let payload;
    try { payload = await readJson(req); }
    catch (error) {
      sendJson(res, error.statusCode || 400, { error: error.message || "Yêu cầu không hợp lệ." });
      return;
    }

    const code = payload?.code;
    const fqbn = resolveFqbn(payload?.fqbn || DEFAULT_FQBN);
    if (typeof code !== "string" || !code.trim()) {
      sendJson(res, 400, { error: "Không có mã chương trình để biên dịch." });
      return;
    }
    if (!fqbn) {
      sendJson(res, 400, { error: "FQBN không được hỗ trợ." });
      return;
    }

    const active = [...jobs.values()].filter(job => job.status === "queued" || job.status === "running").length;
    if (active >= MAX_ACTIVE_JOBS) {
      sendJson(res, 429, { error: "Dịch vụ đang biên dịch đủ số tác vụ cho phép. Hãy thử lại sau." });
      return;
    }

    const id = randomUUID();
    const job = {
      id,
      status: "queued",
      logs: [],
      result: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    jobs.set(id, job);
    setImmediate(() => launchBuild(job, code, fqbn));
    sendJson(res, 202, { jobId: id, status: job.status });
    return;
  }

  if (req.method === "GET") {
    const id = url.searchParams.get("id") || "";
    const after = Math.max(0, Number(url.searchParams.get("after") || 0));
    const job = jobs.get(id);
    if (!job) {
      sendJson(res, 404, { error: "Không tìm thấy tác vụ build hoặc tác vụ đã hết hạn." });
      return;
    }
    const logs = job.logs.slice(after);
    const nextCursor = Math.min(job.logs.length, after + logs.length);
    sendJson(res, 200, {
      jobId: id,
      status: job.status,
      logs,
      cursor: nextCursor,
      result: job.status === "completed" ? job.result : null,
      error: job.status === "failed" ? job.error : null,
    });
    return;
  }

  res.setHeader("Allow", "GET, POST");
  sendJson(res, 405, { error: "Method Not Allowed" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`CT ROBOT EDU asynchronous build service listening on ${PORT}`);
});
