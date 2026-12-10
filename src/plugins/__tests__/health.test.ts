import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { apiPlugin } from "../routeApi";
import { appPlugin } from "../routeApp";
import { probeHost } from "../../services/healthcheck";

/**
 * Composed exactly as server.ts does, and exercised through `handle` so no
 * port is bound. The point is the interaction: the API's token guard must not
 * leak onto the liveness route, and the liveness route must not open the API.
 */
const app = new Elysia().use(apiPlugin).use(appPlugin);

describe("/health", () => {
  test("answers without a token", async () => {
    const res = await app.handle(new Request("http://localhost/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  test("the API stays gated", async () => {
    const res = await app.handle(new Request("http://localhost/api/setup/status"));
    expect(res.status).toBe(401);
  });
});

describe("probeHost", () => {
  test("wildcard binds are probed over loopback", () => {
    expect(probeHost("0.0.0.0")).toBe("127.0.0.1");
    expect(probeHost("::")).toBe("127.0.0.1");
    expect(probeHost("[::]")).toBe("127.0.0.1");
  });

  test("a specific address is dialled as-is", () => {
    expect(probeHost("192.168.1.5")).toBe("192.168.1.5");
    expect(probeHost("::1")).toBe("[::1]");
  });

  test("a name is resolved by the probe, as it was by the listener", () => {
    // Pinning localhost to 127.0.0.1 missed a listener that bound ::1.
    expect(probeHost("localhost")).toBe("localhost");
  });
});
