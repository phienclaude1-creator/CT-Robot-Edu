import test from "node:test";
import assert from "node:assert/strict";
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

test("Netlify compile refuses a new build while a GitHub runner is busy", async () => {
  const restoreEnv = setBuildEnv();
  const originalFetch = globalThis.fetch;
  const called = [];
  globalThis.fetch = async input => {
    called.push(String(input));
    return Response.json({ workflow_runs: [{ id: 99, status: "in_progress" }] });
  };
  try {
    const response = await compile(new Request("https://site.example/.netlify/functions/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "void setup(){}", fqbn: "arduino:avr:uno" }),
    }));
    assert.equal(response.status, 429);
    assert.match((await response.json()).error, /đang xử lý/);
    assert.equal(called.length, 1);
    assert.ok(!called.some(url => url.endsWith("/dispatches")));
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv();
  }
});
