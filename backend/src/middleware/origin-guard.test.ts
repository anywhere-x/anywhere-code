/**Origin guard middleware unit tests: writes only pass for same-origin/local Origins or Origin-less clients. */

import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import {
  originGuard,
  isAllowedOrigin,
  corsOriginFilter,
  hostGuard,
  buildAllowedHostHeaders,
  buildAllowedOrigins,
  isAllowedHostHeader,
} from "./origin-guard";

function makeApp(): express.Express {
  const app = express();
  app.use(hostGuard());
  app.use(originGuard());
  app.use(express.json());
  app.post("/write", (_req, res) => res.json({ ok: true }));
  app.get("/read", (_req, res) => res.json({ ok: true }));
  return app;
}

/** LAN shape simulation: hostGuard and originGuard share the same NIC IPs (IPv6 included),
  * and the Origin extension set's port matches the listening port 9001. */
function makeLanApp(lanHosts: string[] = ["192.0.2.5", "[2001:db8::1]"]): express.Express {
  const app = express();
  app.use(hostGuard(buildAllowedHostHeaders(lanHosts)));
  app.use(originGuard(buildAllowedOrigins(lanHosts, 9001)));
  app.use(express.json());
  app.post("/write", (_req, res) => res.json({ ok: true }));
  app.get("/read", (_req, res) => res.json({ ok: true }));
  return app;
}

describe("originGuard", () => {
  it("an Origin-less write (curl / engine callback) passes", async () => {
    const res = await request(makeApp()).post("/write").send({});
    expect(res.status).toBe(200);
  });

  it("localhost / 127.0.0.1 Origins pass", async () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]) {
      const res = await request(makeApp()).post("/write").set("Origin", origin).send({});
      expect(res.status).toBe(200);
    }
  });

  it("a non-local Origin is rejected even when it matches the Host header (against DNS rebinding)", async () => {
        // Host uses a local value to get past hostGuard (tested separately), focusing on originGuard's
        // Origin verdict — under rebinding a non-whitelisted Origin domain is still rejected.
    const res = await request(makeApp()).post("/write").set("Host", "127.0.0.1:9001").set("Origin", "http://192.0.2.5:9001").send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("an external Origin write returns 403", async () => {
    const res = await request(makeApp())
      .post("/write")
      .set("Origin", "http://evil.example.com")
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("reads are not constrained by Origin", async () => {
    const res = await request(makeApp()).get("/read").set("Origin", "http://evil.example.com");
    expect(res.status).toBe(200);
  });

  it("non-http(s) Origins such as file:// are rejected", async () => {
    const res = await request(makeApp()).post("/write").set("Origin", "file:///etc").send({});
    expect(res.status).toBe(403);
  });
});

describe("isAllowedOrigin", () => {
  it("a malformed URL returns false", () => {
    expect(isAllowedOrigin("not a url")).toBe(false);
  });
});

describe("corsOriginFilter", () => {
  it("a local Origin passes while an external one gets no CORS headers", async () => {
    const filter = corsOriginFilter();
    filter("http://localhost:5173", (_err, allow) => expect(allow).toBe(true));
    filter("http://evil.example.com", (_err, allow) => expect(allow).toBe(false));
    filter(undefined, (_err, allow) => expect(allow).toBe(true));
  });
});


describe("hostGuard (the DNS rebinding defense)", () => {
  it("a local Host (any port/IPv6) passes", async () => {
    for (const host of ["127.0.0.1", "127.0.0.1:9001", "localhost:5173", "[::1]:9001"]) {
      const res = await request(makeApp()).get("/read").set("Host", host);
      expect(res.status).toBe(200);
    }
  });

  it("an external domain Host (rebinding shape) is 403 — GETs included (same-origin reads are the exploit surface)", async () => {
    const res = await request(makeApp()).get("/read").set("Host", "evil.example.com:9001");
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("HOST_NOT_ALLOWED");
        // Writes are blocked too
    const res2 = await request(makeApp()).post("/write").set("Host", "evil.example.com").send({});
    expect(res2.status).toBe(403);
    expect(res2.body.error.code).toBe("HOST_NOT_ALLOWED");
  });

  it("a missing Host header is rejected (fail-closed)", async () => {
    const res = await request(makeApp()).get("/read").set("Host", "");
    expect(res.status).toBe(403);
  });
});


describe("hostGuard LAN whitelist (buildAllowedHostHeaders)", () => {
  it("local NIC IPs pass (any port) while external domains are still rejected", async () => {
    const allowed = buildAllowedHostHeaders(["192.0.2.5", "[2001:db8::1]"]);
    expect(isAllowedHostHeader("192.0.2.5:9001", allowed)).toBe(true);
    expect(isAllowedHostHeader("[2001:db8::1]:9001", allowed)).toBe(true);
    expect(isAllowedHostHeader("evil.example.com:9001", allowed)).toBe(false);
  });

  it("bare IPv6 ::1 no longer has its port stripped by mistake (F2 regression)", async () => {
    expect(isAllowedHostHeader("::1")).toBe(true);
    expect(isAllowedHostHeader("[::1]:9001")).toBe(true);
  });
});

describe("LAN same-origin Origin extension (originGuard + corsOriginFilter share the allowed set)", () => {
  it("LAN on: a same-origin Origin of NIC IP + listening port passes for writes (IPv6 included)", async () => {
    for (const origin of ["http://192.0.2.5:9001", "http://[2001:db8::1]:9001"]) {
      const res = await request(makeLanApp()).post("/write").set("Origin", origin).send({});
      expect(res.status).toBe(200);
    }
  });

  it("LAN on: the same NIC IP with a port not matching the listening port is still 403", async () => {
    const res = await request(makeLanApp())
      .post("/write")
      .set("Host", "192.0.2.5:8080")
      .set("Origin", "http://192.0.2.5:8080")
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("LAN on: the https form of a NIC IP and external-domain Origins are still 403", async () => {
    for (const origin of ["https://192.0.2.5:9001", "http://evil.example.com"]) {
      const res = await request(makeLanApp())
        .post("/write")
        .set("Origin", origin)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("ORIGIN_NOT_ALLOWED");
    }
  });

  it("non-LAN shape (no extension set): a same-origin NIC IP Origin is still 403 — zero change to default behavior", async () => {
    const res = await request(makeApp())
      .post("/write")
      .set("Host", "127.0.0.1:9001")
      .set("Origin", "http://192.0.2.5:9001")
      .send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("LAN on: loopback Origins pass as is (regression lock)", async () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173"]) {
      const res = await request(makeLanApp()).post("/write").set("Origin", origin).send({});
      expect(res.status).toBe(200);
    }
  });

  it("LAN on: an Origin-less write (curl / engine callback) passes as is", async () => {
    const res = await request(makeLanApp()).post("/write").send({});
    expect(res.status).toBe(200);
  });

  it("corsOriginFilter follows the LAN extension: same-origin NIC IPs pass while mismatched ports/external Origins get no CORS headers", () => {
    const filter = corsOriginFilter(buildAllowedOrigins(["192.0.2.5"], 9001));
    filter("http://192.0.2.5:9001", (_err, allow) => expect(allow).toBe(true));
    filter("http://192.0.2.5:8080", (_err, allow) => expect(allow).toBe(false));
    filter("http://evil.example.com", (_err, allow) => expect(allow).toBe(false));
  });
});
