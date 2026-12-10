import { describe, expect, test } from "bun:test";
import { findSecrets, maskSecrets, SECRET_PATTERNS, secretPatternsIn } from "../secrets";
import { redactCommand } from "../../stores/audit-store";

/**
 * Credential-shaped test values are assembled from parts, as upstream's own
 * tests do: a contiguous token of the right shape in this file is exactly what
 * GitHub push protection and other scanners would (rightly) reject.
 */
const j = (...parts: string[]) => parts.join("");

describe("the ported pattern table", () => {
  test("has upstream's 23 core and 68 vendor patterns, all compiled", () => {
    expect(SECRET_PATTERNS.length).toBe(91);
    for (const p of SECRET_PATTERNS) {
      expect(p.regex.flags).toContain("g");
      expect(p.regex.flags).toContain("d");
      // Every pattern must name the span to mask.
      expect(p.regex.source).toContain("(?<secret>");
      expect(p.literals.length).toBeGreaterThan(0);
    }
  });
});

describe("true positives", () => {
  // The whole masked command, not just "contains REDACTED": the text before
  // the credential is kept exactly, and nothing after its start survives.
  const cases: Array<[string, string, string, string]> = [
    ["AWS Access Key ID", j("aws configure set aws_access_key_id ", "AKIA", "IOSFODNN7EXAMPLE"), "AWS Access Key ID", "aws configure set aws_access_key_id ****"],
    ["GitHub PAT (old)", j("git clone https://", "ghp_", "R2kkVxN31PiqsJYXFmTIBmOu5a9gM0042muH", "@github.com/o/r"), "GitHub PAT (old)", "git clone https://****"],
    ["GitLab PAT", j("export GL=", "glpat-", "RkE_BG5p_bbjML21WSfy"), "GitLab PAT", "export GL=****"],
    ["Stripe live key", j("curl -u ", "sk_", "live_", "1234567890abcdefghijklmn", ": https://api.stripe.com"), "Stripe live key", "curl -u ****"],
    ["Slack webhook", j("curl -X POST https://hooks.slack.com/services/", "T00000000/B00000000/", "XXXXXXXXXXXXXXXXXXXXXXXX"), "Slack webhook", "curl -X POST https://hooks.slack.com/services/****"],
    ["npm token", j("npm config set //registry.npmjs.org/:_authToken ", "npm_", "pNNwXXu7s1RPi3w5b9kyJPmuiWGrQx3LqWQN"), "npm token", "npm config set //registry.npmjs.org/:_authToken ****"],
    [
      "Anthropic API key",
      j("ANTHROPIC_API_KEY=", "sk-ant-", "api03-", "3B51gfhrUARY3nyFt9x7rVcfHh9Twq8FEHlqILUEE2C8mhHWGW7N6_yW8wbV7XpfvqFCWf2Fpeqb61yImVhwzL0z02vZmAA", " claude"),
      "Anthropic API key",
      "ANTHROPIC_API_KEY=****",
    ],
    ["Google API key", j("curl 'https://maps.googleapis.com/x?key=", "AIza", "SyA1234567890abcdefghijklmnopqrstuv", "'"), "Google API key", "curl 'https://maps.googleapis.com/x?key=****"],
    ["Hugging Face token", j("huggingface-cli login --token ", "hf_", "abcdefghijklmnopqrstuvwxyzABCDEFGH"), "Hugging Face token", "huggingface-cli login --token ****"],
    ["HashiCorp token variable", "export NOMAD_TOKEN=3f9b2c7e-81d4-4a6f-b0e5-9c2d7a1e4b68", "HashiCorp token variable", "export NOMAD_TOKEN=****"],
    ["HashiCorp header, any case", 'curl -H "X-Vault-Token: s.Kq3vX9ZbT2mLwR8yNc4pHd7J" :8200', "HashiCorp token header", 'curl -H "X-Vault-Token: ****'],
    ["AWS secret assignment", "export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY", "AWS Secret Access Key env var", "export AWS_SECRET_ACCESS_KEY=****"],
    ["atuin login password", "atuin login -u me -p mycoolpassword", "Atuin login password", "atuin login -u me -p ****"],
  ];

  for (const [label, command, pattern, masked] of cases) {
    test(label, () => {
      expect(secretPatternsIn(command)).toContain(pattern);
      expect(maskSecrets(command)).toBe(masked);
    });
  }
});

describe("false-positive guards", () => {
  const benign = [
    "ls -la",
    "git commit -m 'fix the sk- prefix parser'",
    "docker run -p 8080:80 nginx",
    "npm install --save-dev typescript",
    // A mention of the variable, with no value, is not a leaked secret, though
    // atuin would still keep it out of history.
    "echo $AWS_SECRET_ACCESS_KEY",
    "atuin login",
    // Too short to be the token its prefix suggests.
    "grep ghp_ notes.txt",
    "kubectl -n hub create secret generic hub-secret",
    "cd ~/projects/sk-learn-experiments",
    "curl https://example.com/api/v1.2/items",
  ];
  for (const command of benign) {
    test(JSON.stringify(command), () => {
      expect(findSecrets(command)).toEqual([]);
      expect(maskSecrets(command)).toBe(command);
    });
  }
});

describe("maskSecrets", () => {
  test("takes a kubectl patch value from its own command only", () => {
    expect(maskSecrets(`kubectl patch secret s -p '{"data":{"k":"djE="}}'`)).toBe("kubectl patch secret s -p ****");
    // A Secret may be named `kubectl`; only a command separator ends the command.
    expect(maskSecrets(`kubectl patch secret kubectl -p '{"data":{"k":"djE="}}'`)).toBe(
      "kubectl patch secret kubectl -p ****"
    );
    // An escaped subcommand is the same subcommand to the shell.
    expect(maskSecrets(String.raw`kubectl \patch secret s -p x`)).toBe(String.raw`kubectl \patch secret s -p ****`);
    // An escaped `kubectl` value is not the start of another command.
    expect(maskSecrets(String.raw`kubectl --context \kubectl patch secret s -p x`)).toBe(
      String.raw`kubectl --context \kubectl patch secret s -p ****`
    );
    // Neither does an escaped one, nor a quoted argument of any length.
    expect(maskSecrets(String.raw`kubectl --kubeconfig /tmp/a\;b patch secret s -p x`)).toBe(
      String.raw`kubectl --kubeconfig /tmp/a\;b patch secret s -p ****`
    );
    const long = "/tmp/" + "a".repeat(300);
    expect(maskSecrets(`kubectl --kubeconfig '${long}' patch secret s -p x`)).toBe(
      `kubectl --kubeconfig '${long}' patch secret s -p ****`
    );
    // A quoted separator inside an argument does not end the command.
    expect(maskSecrets(`kubectl --kubeconfig '/tmp/a;b' patch secret s -p '{"data":{"k":"djE="}}'`)).toBe(
      "kubectl --kubeconfig '/tmp/a;b' patch secret s -p ****"
    );
    // A later, unrelated kubectl command's -p is not the secret's patch.
    expect(maskSecrets("kubectl create secret generic s && kubectl get pods -p x")).toBe(
      "kubectl create secret generic s && kubectl get pods -p x"
    );
  });

  test("keeps the command up to its first credential and hides the rest", () => {
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo && echo done")).toBe("export AWS_SESSION_TOKEN=****");
    expect(maskSecrets("atuin login -u me -p hunter22 --verbose")).toBe("atuin login -u me -p ****");
    expect(maskSecrets("ls -la")).toBe("ls -la");
  });

  test("hides every shell form of a value, whatever its quoting", () => {
    // The cases the earlier word-boundary masking leaked, one rule each.
    const leaks = [
      ["escaped spaces", String.raw`export AWS_SESSION_TOKEN=demo\ phrase && echo done`, "phrase"],
      ["line continuation", "export AWS_SESSION_TOKEN=demo\\\nphrase && echo done", "phrase"],
      ["mixed quoting", 'export AWS_SESSION_TOKEN=demo" phrase" && echo done', "phrase"],
      ["inside another's quotes", 'docker run -e "AWS_SESSION_TOKEN=demo phrase;tail" image', "tail"],
      ["multi-line quoted", 'docker run -e "AWS_SESSION_TOKEN=abc\ndef" image', "def"],
      ["operator as data", "echo 'export AWS_SESSION_TOKEN=abc&def'", "def"],
      ["here-document", "cat <<EOF\nAWS_SESSION_TOKEN=demo&tail\nEOF", "tail"],
    ] as const;
    for (const [, command, tail] of leaks) {
      const masked = maskSecrets(command);
      expect(masked.endsWith("****")).toBe(true);
      expect(masked).not.toContain(tail);
    }
  });

  test("hides a later repeat of the same credential", () => {
    const token = "ghp_" + "R2kkVxN31PiqsJYXFmTIBmOu5a9gM0042muH";
    expect(maskSecrets(`export GH=${token}; curl -u x:${token} https://api.github.com`)).toBe("export GH=****");
  });

  test("starts at the earliest credential when several are found", () => {
    const masked = maskSecrets("AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCY atuin login -p hunter22");
    expect(masked).toBe("AWS_SECRET_ACCESS_KEY=****");
  });

  test("redactCommand, which the scanner displays, hides every span findSecrets reports", () => {
    // The scanner detects with findSecrets and displays redactCommand; this
    // ties the two together for single, adjacent, repeated and mixed tokens.
    const gh = j("ghp_", "A".repeat(36));
    const aws = j("AKIA", "A".repeat(16));
    const samples = [
      `git push https://${gh}@x && aws --key ${aws}`,
      `${aws} ${gh}`,
      `${gh}${aws}`,
      `${gh} ${gh}`,
      `export AWS_SECRET_ACCESS_KEY=${gh} ${aws}`,
      `atuin login -p "${gh}" -k ${aws}`,
      `curl -H "X-Vault-Token: ${aws}" -H "Authorization: Bearer ${gh}"`,
    ];
    for (const sample of samples) {
      const shown = redactCommand(sample);
      const spans = findSecrets(sample);
      expect(spans.length).toBeGreaterThan(0);
      for (const m of spans) expect(shown).not.toContain(sample.slice(m.start, m.end));
      expect(shown).not.toContain(gh);
      expect(shown).not.toContain(aws);
    }
  });

  test("is stable: masking masked text changes nothing", () => {
    const once = maskSecrets("export AWS_SECRET_ACCESS_KEY=abc123");
    expect(maskSecrets(once)).toBe(once);
  });
});
