import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { gzipSync, inflateRawSync } from "node:zlib";
import { resolveFqbn } from "../../src/boardTargets.js";

const GITHUB_API = "https://api.github.com";
const GITHUB_API_VERSION = "2026-03-10";
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_DISPATCH_INPUT_CHARS = 60_000;
const MAX_ARTIFACT_BYTES = 6 * 1024 * 1024;
const ARTIFACT_NAME = "ct-build-result";

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function readConfig() {
  const token = String(process.env.GH_ACTIONS_TOKEN || "").trim();
  const owner = String(process.env.GH_OWNER || "").trim();
  const repo = String(process.env.GH_REPO || "").trim();
  // GitHub's workflow REST endpoints accept the workflow file name, not its
  // repository-relative path. Accept either form in Netlify, then normalize.
  const workflowFileInput = String(process.env.GH_WORKFLOW_FILE || "ct-robot-build.yml").trim();
  const workflowFile = workflowFileInput.replace(/^\.github\/workflows\//, "");
  const ref = String(process.env.GH_REF || "main").trim();
  if (!token || !owner || !repo) {
    throw new Error("GitHub Actions chưa được cấu hình. Quản trị viên cần đặt GH_ACTIONS_TOKEN, GH_OWNER và GH_REPO trong Netlify.");
  }
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
    throw new Error("GH_OWNER hoặc GH_REPO không hợp lệ.");
  }
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(workflowFile) || (!workflowFile.endsWith(".yml") && !workflowFile.endsWith(".yaml"))) {
    throw new Error("GH_WORKFLOW_FILE phải là tên file workflow .yml hoặc .yaml, ví dụ ct-robot-build.yml.");
  }
  if (!/^[A-Za-z0-9_./-]{1,120}$/.test(ref) || ref.includes("..")) {
    throw new Error("GH_REF không hợp lệ.");
  }
  return { token, owner, repo, workflowFile, ref, repositoryUrl: `${GITHUB_API}/repos/${owner}/${repo}` };
}

function makeJobId(runId, token) {
  const signature = createHmac("sha256", token).update(`ct-robot-build:${runId}`).digest("base64url");
  return `${runId}.${signature}`;
}

function verifyJobId(jobId, token) {
  const match = String(jobId || "").match(/^(\d{1,20})\.([A-Za-z0-9_-]{43})$/);
  if (!match) return null;
  const expected = createHmac("sha256", token).update(`ct-robot-build:${match[1]}`).digest();
  const supplied = Buffer.from(match[2], "base64url");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  return match[1];
}

function githubHeaders(token, accept = "application/vnd.github+json") {
  return {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "CT-ROBOT-EDU-Netlify-Compiler",
  };
}

async function githubRequest(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...githubHeaders(token), ...(options.headers || {}) },
    signal: options.signal || AbortSignal.timeout(20_000),
  });
  return response;
}

async function githubError(response, operation) {
  let detail = "";
  try {
    const payload = await response.json();
    detail = String(payload?.message || "");
  } catch (_) {
    try { detail = (await response.text()).slice(0, 400); } catch (_) {}
  }
  if (response.status === 401 || response.status === 403) {
    return new Error(`GitHub từ chối ${operation} (HTTP ${response.status}). Kiểm tra token Fine-grained và quyền Actions Read/Write${detail ? `: ${detail}` : "."}`);
  }
  if (response.status === 404) return new Error(`Không tìm thấy repository/workflow hoặc token không có quyền truy cập khi ${operation}. Kiểm tra GH_OWNER, GH_REPO, GH_WORKFLOW_FILE và nhánh mặc định.`);
  if (response.status === 422) return new Error(`GitHub không chấp nhận yêu cầu ${operation}: ${detail || "workflow_dispatch không hợp lệ"}`);
  return new Error(`Không thể ${operation} trên GitHub (HTTP ${response.status})${detail ? `: ${detail}` : "."}`);
}

async function checkRunnerAvailability(config) {
  const endpoint = `${config.repositoryUrl}/actions/workflows/${encodeURIComponent(config.workflowFile)}/runs`;
  for (const status of ["requested", "queued", "in_progress", "waiting"]) {
    const response = await githubRequest(`${endpoint}?status=${status}&per_page=10&branch=${encodeURIComponent(config.ref)}`, config.token);
    if (!response.ok) throw await githubError(response, "kiểm tra runner");
    const payload = await response.json();
    if ((payload.workflow_runs || []).some(run => run.status !== "completed")) {
      return false;
    }
  }
  return true;
}

// Minimal ZIP reader for the single small JSON file uploaded by actions/upload-artifact.
// GitHub artifacts use standard ZIP/Deflate entries; no third-party runtime dependency is needed.
export function extractZipEntry(input, wantedName) {
  const zip = Buffer.from(input);
  const minEocd = Math.max(0, zip.length - 65_557);
  let eocd = -1;
  for (let offset = zip.length - 22; offset >= minEocd; offset -= 1) {
    if (zip.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error("Artifact GitHub không phải file ZIP hợp lệ.");

  const entries = zip.readUInt16LE(eocd + 10);
  let cursor = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > zip.length || zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Danh mục ZIP của artifact bị hỏng.");
    }
    const method = zip.readUInt16LE(cursor + 10);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const fileNameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const fileName = zip.subarray(cursor + 46, cursor + 46 + fileNameLength).toString("utf8");
    cursor += 46 + fileNameLength + extraLength + commentLength;

    if (fileName !== wantedName && !fileName.endsWith(`/${wantedName}`)) continue;
    if (localOffset + 30 > zip.length || zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("Header file trong artifact ZIP không hợp lệ.");
    }
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = zip.subarray(dataOffset, dataOffset + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_ARTIFACT_BYTES });
    else throw new Error(`Artifact ZIP sử dụng thuật toán nén không hỗ trợ (${method}).`);
    if (data.length !== uncompressedSize) throw new Error("Kích thước file trong artifact ZIP không khớp.");
    return data;
  }
  throw new Error(`Không tìm thấy ${wantedName} trong artifact GitHub.`);
}

async function downloadBuildResult(config, runId) {
  const listUrl = `${config.repositoryUrl}/actions/runs/${runId}/artifacts?per_page=20`;
  const listResponse = await githubRequest(listUrl, config.token);
  if (!listResponse.ok) throw await githubError(listResponse, "đọc artifact biên dịch");
  const list = await listResponse.json();
  const artifact = (list.artifacts || []).find(item => item.name === ARTIFACT_NAME && !item.expired);
  if (!artifact) return null;
  if (Number(artifact.size_in_bytes) > MAX_ARTIFACT_BYTES) throw new Error("Artifact build vượt giới hạn tải về an toàn.");

  const downloadResponse = await githubRequest(`${config.repositoryUrl}/actions/artifacts/${artifact.id}/zip`, config.token, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!downloadResponse.ok) throw await githubError(downloadResponse, "tải artifact biên dịch");
  const archive = Buffer.from(await downloadResponse.arrayBuffer());
  if (archive.length > MAX_ARTIFACT_BYTES) throw new Error("File ZIP kết quả vượt giới hạn tải về an toàn.");
  const jsonBytes = extractZipEntry(archive, "build-result.json");
  const payload = JSON.parse(jsonBytes.toString("utf8"));

  // Remove the short-lived artifact after retrieval to avoid accumulating user sketches.
  try {
    await githubRequest(`${config.repositoryUrl}/actions/artifacts/${artifact.id}`, config.token, {
      method: "DELETE",
      signal: AbortSignal.timeout(5000),
    });
  } catch (_) {
    // The one-day artifact retention remains as a cleanup fallback.
  }
  return payload;
}

async function handlePost(request, config) {
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_REQUEST_BYTES) return jsonResponse(413, { error: "Mã chương trình vượt giới hạn 2 MB." });

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(raw)); }
  catch (_) { return jsonResponse(400, { error: "Dữ liệu yêu cầu biên dịch không phải JSON hợp lệ." }); }

  const code = payload?.code;
  const fqbn = resolveFqbn(payload?.fqbn);
  if (typeof code !== "string" || !code.trim()) return jsonResponse(400, { error: "Chưa có mã chương trình để biên dịch." });
  if (!fqbn) return jsonResponse(400, { error: "Board/FQBN không nằm trong danh sách được hỗ trợ." });

  const codeBytes = Buffer.from(code, "utf8");
  if (codeBytes.length > MAX_REQUEST_BYTES) return jsonResponse(413, { error: "Mã chương trình vượt giới hạn 2 MB." });
  const compressedCode = gzipSync(codeBytes, { level: 9 }).toString("base64");
  if (compressedCode.length > MAX_DISPATCH_INPUT_CHARS) {
    return jsonResponse(413, { error: "Mã chương trình sau khi nén vẫn vượt giới hạn đầu vào GitHub Actions (60.000 ký tự). Hãy giảm kích thước chương trình." });
  }

  const available = await checkRunnerAvailability(config);
  if (!available) {
    return jsonResponse(429, { error: "Bộ biên dịch miễn phí đang xử lý một yêu cầu khác. Vui lòng đợi tác vụ hiện tại hoàn tất rồi thử lại." });
  }

  const requestId = randomUUID();
  const dispatchUrl = `${config.repositoryUrl}/actions/workflows/${encodeURIComponent(config.workflowFile)}/dispatches`;
  const response = await githubRequest(dispatchUrl, config.token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ref: config.ref,
      inputs: { request_id: requestId, fqbn, code_gzip_b64: compressedCode },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw await githubError(response, "khởi chạy workflow biên dịch");
  const dispatch = response.status === 204 ? {} : await response.json().catch(() => ({}));
  const runId = dispatch.workflow_run_id;
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new Error("GitHub đã nhận yêu cầu nhưng không trả workflow_run_id. Hãy kiểm tra phiên bản API hoặc cấu hình workflow_dispatch.");
  }

  return jsonResponse(202, {
    // The browser receives an opaque signed poll id; raw GitHub run ids alone
    // must not allow anonymous visitors to retrieve another user's artifacts.
    jobId: makeJobId(String(runId), config.token),
    status: "queued",
    runUrl: dispatch.html_url || `https://github.com/${config.owner}/${config.repo}/actions/runs/${runId}`,
  });
}

async function handleGet(request, config) {
  const url = new URL(request.url);
  const jobId = url.searchParams.get("id") || "";
  const runId = verifyJobId(jobId, config.token);
  const after = Math.max(0, Math.min(1000, Number(url.searchParams.get("after") || 0)));
  if (!runId) return jsonResponse(403, { error: "Mã theo dõi tác vụ không hợp lệ hoặc đã hết hiệu lực." });

  const response = await githubRequest(`${config.repositoryUrl}/actions/runs/${runId}`, config.token);
  if (!response.ok) throw await githubError(response, "đọc trạng thái workflow");
  const run = await response.json();

  // Verify the run against GitHub's canonical workflow metadata instead of
  // relying only on run.path. GitHub has returned path values with differing
  // ref suffixes across API versions; workflow_id is the stable identity.
  const workflowResponse = await githubRequest(
    `${config.repositoryUrl}/actions/workflows/${encodeURIComponent(config.workflowFile)}`,
    config.token,
  );
  if (!workflowResponse.ok) throw await githubError(workflowResponse, "xác minh workflow biên dịch");
  const workflow = await workflowResponse.json();
  const expectedPath = `.github/workflows/${config.workflowFile}`;
  const canonicalWorkflowPath = String(workflow.path || "").split("@")[0].replace(/^\/+/, "");
  const workflowIdMatches = Number.isSafeInteger(Number(run.workflow_id))
    && Number(run.workflow_id) > 0
    && Number(run.workflow_id) === Number(workflow.id);
  const workflowPathMatches = canonicalWorkflowPath === expectedPath;
  const runPath = String(run.path || "").split("@")[0].replace(/^\/+/, "");
  const runPathMatches = runPath === expectedPath;
  const eventMatches = run.event === "workflow_dispatch";

  // Prefer the stable workflow ID; accept an exact API path match as a
  // compatibility fallback if a GitHub API response omits workflow_id.
  if (!(workflowIdMatches || runPathMatches) || !workflowPathMatches || !eventMatches) {
    return jsonResponse(409, {
      error: `GitHub đã tạo run nhưng run không khớp workflow được cấu hình. `
        + `GH_WORKFLOW_FILE hiện là "${config.workflowFile}"; `
        + `workflow GitHub trả về "${canonicalWorkflowPath || "không có path"}" `
        + `(workflow_id=${workflow.id ?? "?"}); run trả về `
        + `(workflow_id=${run.workflow_id ?? "?"}, event=${run.event ?? "?"}, path=${run.path ?? "?"}). `
        + `Hãy kiểm tra GH_WORKFLOW_FILE và file .github/workflows/${config.workflowFile} trên nhánh ${config.ref}.`,
    });
  }

  const runUrl = run.html_url || `https://github.com/${config.owner}/${config.repo}/actions/runs/${runId}`;
  const timeline = ["✅ GitHub đã nhận yêu cầu biên dịch."];
  if (run.status !== "queued" && run.status !== "requested" && run.status !== "waiting") {
    timeline.push("⚙ GitHub Actions runner đang cài toolchain và biên dịch chương trình.");
  }

  if (run.status !== "completed") {
    const status = ["queued", "requested", "waiting"].includes(run.status) ? "queued" : "running";
    return jsonResponse(200, {
      jobId: runId,
      status,
      logs: timeline.slice(after),
      cursor: timeline.length,
      runUrl,
    });
  }

  const build = await downloadBuildResult(config, runId);
  if (!build) {
    if (run.conclusion === "success") {
      const logs = [...timeline, "⏳ Workflow đã hoàn tất; đang chờ GitHub công bố artifact kết quả."];
      return jsonResponse(200, {
        jobId: runId,
        status: "running",
        logs: logs.slice(after),
        cursor: logs.length,
        runUrl,
      });
    }
    return jsonResponse(200, {
      jobId: runId,
      status: "failed",
      logs: timeline.slice(after),
      cursor: timeline.length,
      error: `GitHub Actions kết thúc với trạng thái ${run.conclusion || "không xác định"} trước khi tạo artifact. Xem nhật ký: ${runUrl}`,
      runUrl,
    });
  }
  const buildLogs = Array.isArray(build.logs) ? build.logs.map(line => String(line).slice(0, 2000)) : [];
  const logs = [...timeline, ...buildLogs];
  if (build.error) {
    return jsonResponse(200, {
      jobId: runId,
      status: "failed",
      logs: logs.slice(after),
      cursor: logs.length,
      error: String(build.error),
      runUrl,
    });
  }
  if (run.conclusion !== "success" || !build.result || typeof build.result !== "object") {
    return jsonResponse(200, {
      jobId: runId,
      status: "failed",
      logs: logs.slice(after),
      cursor: logs.length,
      error: `Workflow biên dịch kết thúc với trạng thái ${run.conclusion || "không xác định"}. Xem nhật ký GitHub Actions: ${runUrl}`,
      runUrl,
    });
  }

  return jsonResponse(200, {
    jobId: runId,
    status: "completed",
    logs: [...logs, "✅ Đã nhận file biên dịch từ GitHub Actions."].slice(after),
    cursor: logs.length + 1,
    result: build.result,
    runUrl,
  });
}

export default async function compile(request) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  const allowedOrigin = String(process.env.CT_BUILD_ALLOWED_ORIGIN || "").trim();
  const requestOrigin = request.headers.get("origin");
  if (allowedOrigin && request.method === "POST") {
    try {
      if (!requestOrigin || new URL(requestOrigin).origin !== new URL(allowedOrigin).origin) {
        return jsonResponse(403, { error: "Nguồn truy cập không được phép gọi dịch vụ biên dịch." });
      }
    } catch (_) {
      return jsonResponse(503, { error: "CT_BUILD_ALLOWED_ORIGIN trong Netlify không phải origin URL hợp lệ." });
    }
  }

  let config;
  try { config = readConfig(); }
  catch (error) { return jsonResponse(503, { error: error.message }); }

  try {
    if (request.method === "POST") return await handlePost(request, config);
    return await handleGet(request, config);
  } catch (error) {
    console.error("CT ROBOT EDU GitHub Actions build API:", error?.message || error);
    return jsonResponse(502, { error: error?.message || "Không thể kết nối GitHub Actions." });
  }
}
