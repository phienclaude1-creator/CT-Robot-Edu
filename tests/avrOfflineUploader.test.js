import test from "node:test";
import assert from "node:assert/strict";
import { uploadHex, parseIntelHex } from "../src/uploader.js";

function makeRecord(address, type, data = []) {
  const bytes = [data.length, (address >>> 8) & 0xff, address & 0xff, type, ...data];
  const checksum = (-bytes.reduce((sum, value) => sum + value, 0)) & 0xff;
  return `:${[...bytes, checksum].map(value => value.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}
const sampleHex = [makeRecord(0, 0, [0x11, 0x22, 0x33, 0x44]), makeRecord(0, 1)].join("\n");

class MockAvrPort {
  constructor({ autoResetSignal = "dtr" } = {}) {
    this.autoResetSignal = autoResetSignal;
    this.ready = false;
    this.flash = new Uint8Array(32 * 1024).fill(0xff);
    this.wordAddress = 0;
    this.openCount = 0;
    this.signalCalls = [];
    this.baudRates = [];
  }

  async open(options) {
    this.openCount += 1;
    this.baudRates.push(options.baudRate);
    this.ready = false;
    let controller;
    this.readable = new ReadableStream({ start(c) { controller = c; } });
    this.writable = new WritableStream({
      write: chunk => this.handle(Array.from(chunk), controller),
    });
  }

  async close() {
    this.readable = null;
    this.writable = null;
  }

  async setSignals(signals) {
    this.signalCalls.push({ ...signals });
    const active = this.autoResetSignal === "dtr"
      ? signals.dataTerminalReady === true && signals.requestToSend === false
      : signals.requestToSend === true && signals.dataTerminalReady === false;
    if (active) this.ready = true;
  }

  getInfo() { return { usbVendorId: 0x1a86, usbProductId: 0x7523 }; }

  handle(bytes, controller) {
    const command = bytes[0];
    if (!this.ready) return;
    const reply = data => controller.enqueue(Uint8Array.from(data));
    if (command === 0x30) reply([0x14, 0x10]); // GET_SYNC
    else if (command === 0x75) reply([0x14, 0x1e, 0x95, 0x0f, 0x10]); // READ_SIGNATURE
    else if (command === 0x50 || command === 0x51) reply([0x14, 0x10]); // ENTER/LEAVE
    else if (command === 0x55) {
      this.wordAddress = bytes[1] | (bytes[2] << 8);
      reply([0x14, 0x10]);
    } else if (command === 0x64) {
      const size = (bytes[1] << 8) | bytes[2];
      const address = this.wordAddress * 2;
      this.flash.set(bytes.slice(4, 4 + size), address);
      reply([0x14, 0x10]);
    } else if (command === 0x74) {
      const size = (bytes[1] << 8) | bytes[2];
      const address = this.wordAddress * 2;
      reply([0x14, ...this.flash.slice(address, address + size), 0x10]);
    }
  }
}

test("Intel HEX rejects checksum errors and missing EOF", () => {
  assert.throws(() => parseIntelHex(`${makeRecord(0, 0, [1, 2]).slice(0, -2)}00\n${makeRecord(0, 1)}`), /checksum/);
  assert.throws(() => parseIntelHex(makeRecord(0, 0, [1, 2])), /EOF/);
});

test("Nano AVR uploader sends a clean DTR reset pulse and verifies Flash", async () => {
  const port = new MockAvrPort({ autoResetSignal: "dtr" });
  const logs = [];
  await uploadHex(port, sampleHex, line => logs.push(line), "nano");
  assert.equal(port.flash[0], 0x11);
  assert.equal(port.flash[1], 0x22);
  assert.equal(port.flash[2], 0x33);
  assert.equal(port.flash[3], 0x44);
  assert.deepEqual(port.baudRates, [115200]);
  assert.ok(port.signalCalls.some(item => item.dataTerminalReady === true && item.requestToSend === false));
  assert.ok(logs.some(line => line.includes("đọc lại và xác minh")));
});

test("Nano AVR uploader falls back from DTR to RTS Auto Reset", async () => {
  const port = new MockAvrPort({ autoResetSignal: "rts" });
  await uploadHex(port, sampleHex, () => {}, "nano");
  assert.equal(port.flash[0], 0x11);
  assert.equal(port.openCount, 2);
  assert.deepEqual(port.baudRates, [115200, 115200]);
  assert.ok(port.signalCalls.some(item => item.requestToSend === true && item.dataTerminalReady === false));
});

test("Nano old bootloader uses 57600 baud first and reserves 2 KB bootloader", async () => {
  const port = new MockAvrPort({ autoResetSignal: "dtr" });
  await uploadHex(port, sampleHex, () => {}, "nano-old");
  assert.equal(port.baudRates[0], 57600);
  assert.equal(port.flash[0], 0x11);
  const atOldBootStart = [makeRecord(0x7800, 0, [1]), makeRecord(0, 1)].join("\n");
  await assert.rejects(uploadHex(port, atOldBootStart, () => {}, "nano-old"), /bootloader/);
});
