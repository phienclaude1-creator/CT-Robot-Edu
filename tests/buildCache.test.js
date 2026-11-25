import test from "node:test";
import assert from "node:assert/strict";
import { createBuildCacheKey, getCachedBuild, saveCachedBuild, clearBuildCache } from "../src/firmware/buildCache.js";

test("build cache key is stable and board-specific", async () => {
  const a = await createBuildCacheKey("void setup(){}", "arduino:avr:nano:cpu=atmega328");
  const b = await createBuildCacheKey("void setup(){}", "arduino:avr:nano:cpu=atmega328");
  const c = await createBuildCacheKey("void setup(){}", "arduino:avr:uno");
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("offline build cache returns only the exact source and FQBN artifact", async () => {
  await clearBuildCache();
  const code = "void setup(){} void loop(){}";
  const build = { format: "hex", artifact: ":00000001FF", fileName: "firmware.hex" };
  assert.equal(await saveCachedBuild(code, "arduino:avr:nano:cpu=atmega328", build), true);
  assert.deepEqual(await getCachedBuild(code, "arduino:avr:nano:cpu=atmega328"), build);
  assert.equal(await getCachedBuild(`${code} `, "arduino:avr:nano:cpu=atmega328"), null);
  assert.equal(await getCachedBuild(code, "arduino:avr:uno"), null);
});
