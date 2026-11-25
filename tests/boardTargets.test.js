import test from "node:test";
import assert from "node:assert/strict";
import { SUPPORTED_FQBNS, resolveFqbn } from "../src/boardTargets.js";

test("build API allowlist contains supported AVR, ESP32 and STM32 targets", () => {
  for (const fqbn of [
    "arduino:avr:uno",
    "arduino:avr:nano:cpu=atmega328",
    "arduino:avr:nano:cpu=atmega328old",
    "esp32:esp32:esp32",
    "esp32:esp32:esp32s3",
    "STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8",
    "STMicroelectronics:stm32:GenF4:pnum=BLACKPILL_F411CE",
    "STMicroelectronics:stm32:Nucleo_64:pnum=NUCLEO_F401RE",
  ]) {
    assert.ok(SUPPORTED_FQBNS.has(fqbn), fqbn);
    assert.equal(resolveFqbn(fqbn), fqbn);
  }
});

test("build API rejects unlisted FQBNs", () => {
  assert.equal(resolveFqbn("arduino:avr:mega"), null);
  assert.equal(resolveFqbn("custom:unknown:board"), null);
});
