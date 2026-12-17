import { describe, expect, test } from "bun:test";
import { endpointUsable } from "../oidc";

describe("endpointUsable", () => {
  const remote = "https://id.decky.win";
  const local = "http://127.0.0.1:1411";

  test("takes https endpoints, with a query but no fragment or user name", () => {
    expect(endpointUsable("https://id.decky.win/api/oidc/token", remote)).toBe(true);
    expect(endpointUsable("https://id.decky.win/authorize?tenant=a", remote)).toBe(true);
    expect(endpointUsable("https://id.decky.win/authorize#x", remote)).toBe(false);
    expect(endpointUsable("https://u:p@id.decky.win/token", remote)).toBe(false);
    expect(endpointUsable(42, remote)).toBe(false);
  });

  test("refuses plain http from an https provider, loopback included", () => {
    expect(endpointUsable("http://127.0.0.1/token", remote)).toBe(false);
    expect(endpointUsable("http://localhost/jwks", remote)).toBe(false);
    expect(endpointUsable("http://id.decky.win/token", remote)).toBe(false);
  });

  test("takes plain http to this machine from a provider run on this machine", () => {
    expect(endpointUsable("http://127.0.0.1:1411/token", local)).toBe(true);
    expect(endpointUsable("http://id.decky.win/token", local)).toBe(false);
  });
});
