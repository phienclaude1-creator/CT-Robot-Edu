import test from "node:test";
import assert from "node:assert/strict";
import { compileSketch } from "../src/compiler.js";
import { saveCachedBuild, clearBuildCache } from "../src/firmware/buildCache.js";

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalFetch = globalThis.fetch;
function setNavigator(value) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value });
}

test("production compile uses exact cached artifact when browser is offline", async () => {
  await clearBuildCache();
  const code = "void setup(){} void loop(){}";
  const fqbn = "arduino:avr:nano:cpu=atmega328";
  const artifact = { format: "hex", artifact: ":00000001FF", fileName: "ct_robot.ino.hex" };
  await saveCachedBuild(code, fqbn, artifact);
  setNavigator({ onLine: false });
  const logs = [];
  try {
    const result = await compileSketch(code, line => logs.push(line), fqbn);
    assert.equal(result.artifact, artifact.artifact);
    assert.equal(result.fromCache, true);
    assert.ok(logs.some(line => line.includes("Đang ngoại tuyến")));
  } finally {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
    await clearBuildCache();
  }
});

test("production compile falls back to an exact cached artifact when build API is unreachable", async () => {
  await clearBuildCache();
  const code = "void setup(){pinMode(13, OUTPUT);} void loop(){}";
  const fqbn = "arduino:avr:uno";
  const artifact = { format: "hex", artifact: ":00000001FF", fileName: "ct_robot.ino.hex" };
  await saveCachedBuild(code, fqbn, artifact);
  setNavigator({ onLine: true });
  globalThis.fetch = async () => { throw new Error("network unavailable"); };
  try {
    const result = await compileSketch(code, () => {}, fqbn);
    assert.equal(result.artifact, artifact.artifact);
    assert.equal(result.fromCache, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
    await clearBuildCache();
  }
});
