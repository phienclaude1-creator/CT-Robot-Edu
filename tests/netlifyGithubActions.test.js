import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deflateRawSync, gunzipSync } from "node:zlib";
import compile, { extractZipEntry } from "../netlify/functions/compile.mjs";

function makeZip(fileName, content) {
  const name = Buffer.from(fileName, "utf8");
  const raw = Buffer.from(content, "utf8");
  const compressed = deflateRawSync(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  const localPart = Buffer.concat([local, name, compressed]);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralPart = Buffer.concat([central, name]);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralPart.length, 12);
  eocd.writeUInt32LE(localPart.length, 16);
  return Buffer.concat([localPart, centralPart, eocd]);
}

function setBuildEnv() {
  const keys = ["GH_ACTIONS_TOKEN", "GH_OWNER", "GH_REPO", "GH_WORKFLOW_FILE", "GH_REF", "CT_BUILD_ALLOWED_ORIGIN"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.GH_ACTIONS_TOKEN = "test-token";
  process.env.GH_OWNER = "example-owner";
  process.env.GH_REPO = "CT-ROBOT-EDU";
  process.env.GH_WORKFLOW_FILE = "ct-robot-build.yml";
  process.env.GH_REF = "main";
  delete process.env.CT_BUILD_ALLOWED_ORIGIN;
  return () => {
    for (const key of keys) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
}

test("artifact ZIP reader extracts a deflated build-result.json", () => {
  const expected = JSON.stringify({ result: { format: "hex", artifact: ":00000001FF" } });
  const zip = makeZip("build-result.json", expected);
  assert.equal(extractZipEntry(zip, "build-result.json").toString("utf8"), expected);
  assert.throws(() => extractZipEntry(zip, "missing.json"), /Không tìm thấy/);
});

test("Netlify compile function dispatches compressed code and returns GitHub build result", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  const source = "void setup() { pinMode(13, OUTPUT); }\nvoid loop() { digitalWrite(13, HIGH); }";
  const result = { format: "hex", encoding: "utf8", artifact: ":00000001FF", fileName: "ct_robot.ino.hex" };
  const archive = makeZip("build-result.json", JSON.stringify({ result, logs: ["Arduino compile ok"] }));
  const calls = [];

  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || "GET";
    calls.push({ url, method, options });
    if (url.includes("/actions/workflows/ct-robot-build.yml/runs?")) {
      return Response.json({ workflow_runs: [] });
    }
    if (url.endsWith("/actions/workflows/ct-robot-build.yml/dispatches")) {
      const body = JSON.parse(options.body);
      assert.equal(body.ref, "main");
      assert.equal(body.inputs.fqbn, "arduino:avr:uno");
      assert.equal(gunzipSync(Buffer.from(body.inputs.code_gzip_b64, "base64")).toString("utf8"), source);
      return Response.json({ workflow_run_id: 12345, html_url: "https://github.com/example-owner/CT-ROBOT-EDU/actions/runs/12345" });
    }
    if (url.endsWith("/actions/runs/12345")) {
      return Response.json({
        id: 12345,
        workflow_id: 777,
        event: "workflow_dispatch",
        path: "ct-robot-build.yml@refs/heads/main",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/example-owner/CT-ROBOT-EDU/actions/runs/12345",
      });
    }
    if (url.endsWith("/actions/workflows/ct-robot-build.yml")) {
      return Response.json({ id: 777, path: ".github/workflows/ct-robot-build.yml", state: "active" });
    }
    if (url.endsWith("/actions/runs/12345/artifacts?per_page=20")) {
      return Response.json({ artifacts: [{ id: 77, name: "ct-build-result", size_in_bytes: archive.length, expired: false }] });
    }
    if (url.endsWith("/actions/artifacts/77/zip")) return new Response(archive);
    if (url.endsWith("/actions/artifacts/77" ) && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected mock request: ${method} ${url}`);
  };

  try {
    const post = await compile(new Request("https://site.example/.netlify/functions/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: source, fqbn: "arduino:avr:uno" }),
    }));
    assert.equal(post.status, 202);
    const started = await post.json();
    assert.match(started.jobId, /^12345\.[A-Za-z0-9_-]{43}$/);
    assert.match(started.runUrl, /actions\/runs\/12345/);

    const rejectedPoll = await compile(new Request("https://site.example/.netlify/functions/compile?id=12345&after=0"));
    assert.equal(rejectedPoll.status, 403);

    const poll = await compile(new Request(`https://site.example/.netlify/functions/compile?id=${encodeURIComponent(started.jobId)}&after=0`));
    assert.equal(poll.status, 200);
    const state = await poll.json();
    assert.equal(state.status, "completed");
    assert.deepEqual(state.result, result);
    assert.ok(state.logs.includes("Arduino compile ok"));
    assert.ok(calls.some(call => call.method === "DELETE" && call.url.endsWith("/actions/artifacts/77")));
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});


test("Netlify compile rejects a run that belongs to a different workflow", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.endsWith("/actions/runs/12345")) {
      return Response.json({
        id: 12345,
        workflow_id: 999,
        event: "workflow_dispatch",
        path: ".github/workflows/other.yml@refs/heads/main",
        status: "in_progress",
      });
    }
    if (url.endsWith("/actions/workflows/ct-robot-build.yml")) {
      return Response.json({ id: 777, path: ".github/workflows/ct-robot-build.yml", state: "active" });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  try {
    // Use a signed run ID generated with the configured token.
    const { createHmac } = await import("node:crypto");
    const signature = createHmac("sha256", "test-token").update("ct-robot-build:12345").digest("base64url");
    const response = await compile(new Request(`https://site.example/.netlify/functions/compile?id=12345.${signature}`));
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /không khớp workflow/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("Netlify compile rejects unsupported FQBN before dispatch", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("GitHub should not be called"); };
  try {
    const response = await compile(new Request("https://site.example/.netlify/functions/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "void setup(){}", fqbn: "unknown:board" }),
    }));
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /không nằm trong danh sách/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("Netlify compile dispatches a new build even when another GitHub run is active", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    calls.push({ url, method: options.method || "GET" });
    if (url.endsWith("/actions/workflows/ct-robot-build.yml/dispatches")) {
      const body = JSON.parse(options.body);
      assert.equal(body.inputs.fqbn, "arduino:avr:uno");
      return Response.json({ workflow_run_id: 24680, html_url: "https://github.com/example-owner/CT-ROBOT-EDU/actions/runs/24680" });
    }
    throw new Error(`Unexpected mock request: ${options.method || "GET"} ${url}`);
  };
  try {
    const response = await compile(new Request("https://site.example/.netlify/functions/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "void setup(){}", fqbn: "arduino:avr:uno" }),
    }));
    assert.equal(response.status, 202);
    const started = await response.json();
    assert.match(started.jobId, /^24680\.[A-Za-z0-9_-]{43}$/);
    assert.ok(calls.some(call => call.method === "POST" && call.url.endsWith("/dispatches")));
    assert.ok(!calls.some(call => call.url.includes("/runs?status=")), "must not reject based on a preflight active-run scan");
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});


test("workflow has no shared concurrency group so GitHub can run builds in parallel", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ct-robot-build.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^concurrency\s*:/m, "a workflow-level concurrency group would serialize/cancel requests");
  assert.doesNotMatch(workflow, /^\s+concurrency\s*:/m, "a job-level concurrency group would constrain parallel jobs");
});

test("Netlify dispatches simultaneous build requests as independent GitHub runs", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  const dispatched = [];
  let nextRunId = 31000;

  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    assert.ok(url.endsWith("/actions/workflows/ct-robot-build.yml/dispatches"));
    const body = JSON.parse(options.body);
    dispatched.push(body);
    const workflow_run_id = nextRunId++;
    return Response.json({
      workflow_run_id,
      html_url: `https://github.com/example-owner/CT-ROBOT-EDU/actions/runs/${workflow_run_id}`,
    });
  };

  try {
    const makeRequest = (code, fqbn) => new Request("https://site.example/.netlify/functions/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, fqbn }),
    });
    const [firstResponse, secondResponse] = await Promise.all([
      compile(makeRequest("void setup(){ pinMode(13, OUTPUT); }", "arduino:avr:uno")),
      compile(makeRequest("void setup(){ pinMode(2, OUTPUT); }", "arduino:avr:nano:cpu=atmega328")),
    ]);

    assert.equal(firstResponse.status, 202);
    assert.equal(secondResponse.status, 202);
    const [first, second] = await Promise.all([firstResponse.json(), secondResponse.json()]);
    assert.notEqual(first.jobId, second.jobId);
    assert.match(first.runUrl, /31000$/);
    assert.match(second.runUrl, /31001$/);
    assert.equal(dispatched.length, 2);
    assert.notEqual(dispatched[0].inputs.request_id, dispatched[1].inputs.request_id);
    assert.notEqual(dispatched[0].inputs.fqbn, dispatched[1].inputs.fqbn);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});

test("parallel polls return artifacts belonging only to their own GitHub run", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  const { createHmac } = await import("node:crypto");
  const buildA = { format: "hex", encoding: "utf8", artifact: ":00000001AA", fileName: "nano-a.hex" };
  const buildB = { format: "hex", encoding: "utf8", artifact: ":00000001BB", fileName: "nano-b.hex" };
  const archives = new Map([
    [701, makeZip("build-result.json", JSON.stringify({ result: buildA, logs: ["Build A"] }))],
    [702, makeZip("build-result.json", JSON.stringify({ result: buildB, logs: ["Build B"] }))],
  ]);
  const runToArtifact = new Map([[41001, 701], [41002, 702]]);
  const signature = id => createHmac("sha256", "test-token").update(`ct-robot-build:${id}`).digest("base64url");

  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    const method = options.method || "GET";
    const runMatch = url.match(/\/actions\/runs\/(\d+)(?:\?|$)/);
    if (runMatch) {
      const id = Number(runMatch[1]);
      return Response.json({
        id,
        workflow_id: 777,
        event: "workflow_dispatch",
        path: "ct-robot-build.yml@refs/heads/main",
        status: "completed",
        conclusion: "success",
        html_url: `https://github.com/example-owner/CT-ROBOT-EDU/actions/runs/${id}`,
      });
    }
    if (url.endsWith("/actions/workflows/ct-robot-build.yml")) {
      return Response.json({ id: 777, path: ".github/workflows/ct-robot-build.yml", state: "active" });
    }
    const artifactsMatch = url.match(/\/actions\/runs\/(\d+)\/artifacts\?per_page=20$/);
    if (artifactsMatch) {
      const artifactId = runToArtifact.get(Number(artifactsMatch[1]));
      const archive = archives.get(artifactId);
      return Response.json({ artifacts: [{ id: artifactId, name: "ct-build-result", size_in_bytes: archive.length, expired: false }] });
    }
    const zipMatch = url.match(/\/actions\/artifacts\/(\d+)\/zip$/);
    if (zipMatch) return new Response(archives.get(Number(zipMatch[1])));
    const deleteMatch = url.match(/\/actions\/artifacts\/(\d+)$/);
    if (deleteMatch && method === "DELETE") return new Response(null, { status: 204 });
    throw new Error(`Unexpected mock request: ${method} ${url}`);
  };

  try {
    const [responseA, responseB] = await Promise.all([
      compile(new Request(`https://site.example/.netlify/functions/compile?id=41001.${signature(41001)}&after=0`)),
      compile(new Request(`https://site.example/.netlify/functions/compile?id=41002.${signature(41002)}&after=0`)),
    ]);
    assert.equal(responseA.status, 200);
    assert.equal(responseB.status, 200);
    const [stateA, stateB] = await Promise.all([responseA.json(), responseB.json()]);
    assert.deepEqual(stateA.result, buildA);
    assert.deepEqual(stateB.result, buildB);
    assert.notDeepEqual(stateA.result, stateB.result);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});
