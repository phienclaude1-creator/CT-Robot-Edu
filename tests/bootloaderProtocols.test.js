import test from "node:test";
import assert from "node:assert/strict";
import { slipEncode, slipDecode, espChecksum, parseEsp32RomResponse } from "../src/firmware/esp32RomUploader.js";
import { parseIntelHex } from "../src/uploader.js";

function hexRecord(address, type, data = []) {
  const bytes = [data.length, (address >>> 8) & 0xff, address & 0xff, type, ...data];
  const checksum = (-bytes.reduce((sum, value) => sum + value, 0)) & 0xff;
  return `:${[...bytes, checksum].map(value => value.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

test("SLIP encoder/decoder preserves reserved bytes and ordinary data", () => {
  const input = Uint8Array.of(0x00, 0xc0, 0xdb, 0x7e, 0xff, 0x01);
  const frame = slipEncode(input);
  assert.equal(frame[0], 0xc0);
  assert.equal(frame.at(-1), 0xc0);
  assert.deepEqual(slipDecode(frame.slice(1, -1)), input);
});

test("ESP32 checksum uses esptool XOR seed 0xEF", () => {
  assert.equal(espChecksum(Uint8Array.of()), 0xef);
  assert.equal(espChecksum(Uint8Array.of(0x01, 0x02, 0x03)), 0xef ^ 0x01 ^ 0x02 ^ 0x03);
});

test("ESP32 ROM response parses four-byte status trailer", () => {
  const data = Uint8Array.of(0x61, 0x62, 0x63, 0x64);
  const payload = Uint8Array.of(...data, 0, 0, 0, 0); // status, error, two reserved bytes
  const response = Uint8Array.of(0x01, 0x13, payload.length, 0, 0, 0, 0, 0, ...payload);
  assert.deepEqual(parseEsp32RomResponse(response, 0x13).payload, data);
});

test("ESP32 ROM response surfaces write errors before reserved status bytes", () => {
  const payload = Uint8Array.of(1, 8, 0, 0);
  const response = Uint8Array.of(0x01, 0x03, payload.length, 0, 0, 0, 0, 0, ...payload);
  assert.throws(() => parseEsp32RomResponse(response, 0x03), /status=1, error=8/);
});

test("AVR Intel HEX parser validates checksum and Optiboot boundary", () => {
  const text = [hexRecord(0x0000, 0x00, [0x01, 0x02, 0x03]), hexRecord(0, 0x01)].join("\n");
  const parsed = parseIntelHex(text);
  assert.equal(parsed.flash[0], 1);
  assert.equal(parsed.length, 3);
  assert.throws(() => parseIntelHex([hexRecord(0x7e00, 0x00, [0x01]), hexRecord(0, 0x01)].join("\n")), /đè lên bootloader/);
});

test("Nano old bootloader reserves 2 KB rather than Optiboot 512 bytes", () => {
  const text = [hexRecord(0x7c00, 0x00, [0x11]), hexRecord(0, 0x01)].join("\n");
  assert.doesNotThrow(() => parseIntelHex(text));
  assert.throws(() => parseIntelHex(text, { bootloaderStart: 0x7800 }), /đè lên bootloader/);
});
