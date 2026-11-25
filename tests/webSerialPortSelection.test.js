import test from "node:test";
import assert from "node:assert/strict";

// requestPort must be invoked synchronously in the click path; waiting for getPorts()
// first can let the browser's transient user activation expire.
test("serial picker is requested without awaiting getPorts first", async () => {
  let requested = false;
  const port = { id: "mock-port" };
  const serial = {
    getPorts: () => new Promise(() => {}),
    requestPort: () => { requested = true; return Promise.resolve(port); },
    addEventListener: () => {},
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serial },
  });
  const { getOrRequestSerialPort } = await import(`../src/firmware/serialTransport.js?serial-test=${Date.now()}`);
  const pending = getOrRequestSerialPort();
  assert.equal(requested, true, "requestPort must be called before awaiting a permissions query");
  assert.equal(await pending, port);
});
