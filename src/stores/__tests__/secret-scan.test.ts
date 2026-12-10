import { describe, expect, spyOn, test } from "bun:test";
import { ExactDelete } from "../../services/exact-delete";
import { SecretStore } from "../secret-store";
import { historyFixture } from "./history-fixture";

const j = (...parts: string[]) => parts.join("");
const GH = j("ghp_", "R2kkVxN31PiqsJYXFmTIBmOu5a9gM0042muH");
const NPM = j("npm_", "pNNwXXu7s1RPi3w5b9kyJPmuiWGrQx3LqWQN");
const T0 = Date.UTC(2026, 0, 1);

function db() {
  return historyFixture(
    [
      { id: "g1", at: T0, command: `git clone https://${GH}@github.com/o/r`, hostname: "a:u" },
      { id: "g2", at: T0 + 10, command: `git clone https://${GH}@github.com/o/r`, hostname: "b:u" },
      { id: "n1", at: T0 + 20, command: `npm publish --//registry.npmjs.org/:_authToken=${NPM}` },
      { id: "d1", at: T0 + 30, command: `echo ${NPM}`, deleted: true },
      { id: "p1", at: T0 + 40, command: "ls -la" },
      { id: "p2", at: T0 + 50, command: "echo $AWS_SECRET_ACCESS_KEY" },
    ],
    true
  );
}

describe("SecretStore.scan", () => {
  test("groups distinct live commands by the pattern they match", async () => {
    const scan = await SecretStore.scan(db());
    expect(scan.scannedCommands).toBe(4);
    expect(scan.findingCount).toBe(2);
    const byPattern = Object.fromEntries(scan.groups.map((g) => [g.pattern, g]));
    expect(byPattern["GitHub PAT (old)"]?.commands).toBe(1);
    expect(byPattern["GitHub PAT (old)"]?.occurrences).toBe(2);
    expect(byPattern["GitHub PAT (old)"]?.findings[0]?.hosts).toBe(2);
    expect(byPattern["npm token"]?.commands).toBe(1);
  });

  test("never returns a raw secret, anywhere in the payload", async () => {
    const payload = JSON.stringify(await SecretStore.scan(db()));
    expect(payload).not.toContain(GH);
    expect(payload).not.toContain(NPM);
    // Not even a recognisable fragment of either token.
    expect(payload).not.toContain("R2kkVxN31Pi");
    expect(payload).not.toContain("pNNwXXu7s1");
    expect(payload).toContain('"masked":"git clone https://****"');
  });

  test("ids are history entry ids, resolvable only while they hold a secret", async () => {
    const fixture = db();
    const scan = await SecretStore.scan(fixture);
    const ids = scan.groups.flatMap((g) => g.findings.map((f) => f.id));
    expect(ids.sort()).toEqual(["g1", "n1"]);

    // A secret-free command, a deleted one and an unknown id do not resolve:
    // this is not a general delete-by-id path.
    const { found, missing } = await SecretStore.resolve(["g1", "p1", "d1", "zz", "g1"], fixture);
    expect(found.map((f) => f.id)).toEqual(["g1"]);
    expect(missing.sort()).toEqual(["d1", "p1", "zz"]);
  });

  test("two different credentials in one command are both masked, in scan and preview", async () => {
    // Built from parts so neither token is a contiguous literal in this file.
    const gh = "ghp_" + "A".repeat(36);
    const aws = "AKIA" + "A".repeat(16);
    const fixture = historyFixture(
      [{ id: "m1", at: T0, command: `git push https://${gh}@x && aws --key ${aws}` }],
      true
    );

    const scan = await SecretStore.scan(fixture);
    const finding = scan.groups.flatMap((g) => g.findings)[0];
    expect(finding?.patterns).toEqual(["AWS Access Key ID", "GitHub PAT (old)"]);
    const scanJson = JSON.stringify(scan);

    const { preview } = await SecretStore.preview(["m1"], fixture);
    const previewJson = JSON.stringify(preview);

    for (const payload of [scanJson, previewJson]) {
      expect(payload).not.toContain(gh);
      expect(payload).not.toContain(aws);
      // Masked from the first credential on, which hides the second as well.
      expect(payload).toContain('"masked":"git push https://****"');
    }
  });

  test("caps the findings it returns and says so", async () => {
    const scan = await SecretStore.scan(db(), 1);
    expect(scan.findingCount).toBe(2);
    expect(scan.truncated).toBe(true);
    expect(scan.groups.flatMap((g) => g.findings)).toHaveLength(1);
  });
});

describe("SecretStore.preview fingerprint", () => {
  // Two secret commands, one copy each. Which of them is blocked by a longer
  // command decides the fingerprint; the totals cannot tell the two apart.
  const a = `export AWS_SESSION_TOKEN=${"A".repeat(12)}`;
  const b = `export AWS_SESSION_TOKEN=${"B".repeat(12)}`;
  const fixture = (blocked: string) =>
    historyFixture(
      [
        { id: "a1", at: T0, command: a },
        { id: "b1", at: T0 + 1, command: b },
        { id: "x1", at: T0 + 2, command: `${blocked} && echo more` },
      ],
      true
    );

  test("a swap between a deletable and a blocked command changes it, though the totals match", async () => {
    const before = (await SecretStore.preview(["a1", "b1"], fixture(b))).preview;
    const after = (await SecretStore.preview(["a1", "b1"], fixture(a))).preview;
    expect([before.total, before.deletable]).toEqual([after.total, after.deletable]);
    expect(before.fingerprint).not.toBe(after.fingerprint);
  });

  test("is stable for the same scope and carries no command text", async () => {
    const one = (await SecretStore.preview(["a1", "b1"], fixture(b))).preview;
    const two = (await SecretStore.preview(["b1", "a1"], fixture(b))).preview;
    expect(one.fingerprint).toBe(two.fingerprint);
    expect(one.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("SecretStore.preview, a command that cannot be counted", () => {
  // Past SQLite's default LIKE pattern limit (50,000 bytes), so the scope
  // query itself fails: the prefix delete's reach for it cannot be known.
  const token = j("ghp_", "Z".repeat(36));
  const long = `curl -H "Authorization: token ${token}" -d '${"x".repeat(60_000)}' https://api`;
  const fixture = () =>
    historyFixture(
      [
        { id: "l1", at: T0, command: long },
        { id: "g1", at: T0 + 1, command: `git clone https://${GH}@github.com/o/r` },
        { id: "g2", at: T0 + 2, command: `git clone https://${GH}@github.com/o/r` },
      ],
      true
    );

  test("is refused on its own, and the rest of the preview stands", async () => {
    const { preview, deletable } = await SecretStore.preview(["l1", "g1"], fixture());
    expect(preview.total).toBe(2);
    expect(preview.deletable).toBe(1);
    expect(deletable.map((d) => d.matched)).toEqual([2]);
    const refused = preview.items.find((i) => i.id === "l1");
    expect(refused?.refusal).toMatch(/could not count/i);
    expect(preview.items.find((i) => i.id === "g1")?.refusal).toBeUndefined();
  });

  test("the refusal is masked and carries no part of the credential", async () => {
    const { preview } = await SecretStore.preview(["l1", "g1"], fixture());
    const payload = JSON.stringify(preview);
    expect(payload).not.toContain(token);
    expect(payload).not.toContain("ZZZZZZZZZZ");
    expect(preview.items.find((i) => i.id === "l1")?.masked).toBe('curl -H "Authorization: token ****');
  });

  test("counts as blocked in the fingerprint, not as deletable", async () => {
    const withLong = (await SecretStore.preview(["l1", "g1"], fixture())).preview;
    const without = (await SecretStore.preview(["g1"], fixture())).preview;
    // Same deletable scope, but the confirmation still binds the refused id.
    expect([withLong.total, withLong.deletable]).toEqual([without.total, without.deletable]);
    expect(withLong.fingerprint).not.toBe(without.fingerprint);
  });
});

describe("SecretStore.preview, a command gone between resolving and counting it", () => {
  test("is reported missing, not offered for deletion", async () => {
    // A sync removes the last copy after resolve() found it live and before
    // its scope is counted: nothing is left to delete.
    const scope = spyOn(ExactDelete, "scope").mockImplementation(async () => ({
      matched: 0,
      overmatches: 0,
    }));
    try {
      const { preview, deletable } = await SecretStore.preview(["n1"], db());
      expect(deletable).toEqual([]);
      expect(preview.deletable).toBe(0);
      expect(preview.items).toEqual([]);
      expect(preview.missing).toEqual(["n1"]);
    } finally {
      scope.mockRestore();
    }
  });
});
