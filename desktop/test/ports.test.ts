import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { isPortFree, randomFreePort } from "../src/ports";

for (const host of ["127.0.0.1", "0.0.0.0"]) {
  test(`desktop port probes reject a listener on ${host} and release their own sockets`, async () => {
    const listener = net.createServer();
    listener.listen(0, host);
    await once(listener, "listening");
    const { port } = listener.address() as net.AddressInfo;
    try {
      assert.equal(await isPortFree(port), false);
    } finally {
      await new Promise<void>(resolve => listener.close(() => resolve()));
    }
    assert.equal(await isPortFree(port), true);
    assert.equal(await isPortFree(port), true);
  });
}

test("the desktop can allocate a backend port on a dual-stack host", async () => {
  const port = await randomFreePort();
  assert.ok(port >= 25000 && port < 45000);
  assert.equal(await isPortFree(port), true);
});
