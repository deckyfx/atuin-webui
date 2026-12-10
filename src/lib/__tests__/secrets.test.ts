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
  // The whole masked command, not just "contains REDACTED": that would pass a
  // mask that left the token's tail behind, or one that ate the text around it.
  const cases: Array<[string, string, string, string]> = [
    ["AWS Access Key ID", j("aws configure set aws_access_key_id ", "AKIA", "IOSFODNN7EXAMPLE"), "AWS Access Key ID", "aws configure set aws_access_key_id ****"],
    ["GitHub PAT (old)", j("git clone https://", "ghp_", "R2kkVxN31PiqsJYXFmTIBmOu5a9gM0042muH", "@github.com/o/r"), "GitHub PAT (old)", "git clone https://****@github.com/o/r"],
    ["GitLab PAT", j("export GL=", "glpat-", "RkE_BG5p_bbjML21WSfy"), "GitLab PAT", "export GL=****"],
    ["Stripe live key", j("curl -u ", "sk_", "live_", "1234567890abcdefghijklmn", ": https://api.stripe.com"), "Stripe live key", "curl -u ****: https://api.stripe.com"],
    ["Slack webhook", j("curl -X POST https://hooks.slack.com/services/", "T00000000/B00000000/", "XXXXXXXXXXXXXXXXXXXXXXXX"), "Slack webhook", "curl -X POST https://hooks.slack.com/services/****"],
    ["npm token", j("npm config set //registry.npmjs.org/:_authToken ", "npm_", "pNNwXXu7s1RPi3w5b9kyJPmuiWGrQx3LqWQN"), "npm token", "npm config set //registry.npmjs.org/:_authToken ****"],
    [
      "Anthropic API key",
      j("ANTHROPIC_API_KEY=", "sk-ant-", "api03-", "3B51gfhrUARY3nyFt9x7rVcfHh9Twq8FEHlqILUEE2C8mhHWGW7N6_yW8wbV7XpfvqFCWf2Fpeqb61yImVhwzL0z02vZmAA", " claude"),
      "Anthropic API key",
      "ANTHROPIC_API_KEY=**** claude",
    ],
    ["Google API key", j("curl 'https://maps.googleapis.com/x?key=", "AIza", "SyA1234567890abcdefghijklmnopqrstuv", "'"), "Google API key", "curl 'https://maps.googleapis.com/x?key=****'"],
    ["Hugging Face token", j("huggingface-cli login --token ", "hf_", "abcdefghijklmnopqrstuvwxyzABCDEFGH"), "Hugging Face token", "huggingface-cli login --token ****"],
    ["HashiCorp token variable", "export NOMAD_TOKEN=3f9b2c7e-81d4-4a6f-b0e5-9c2d7a1e4b68", "HashiCorp token variable", "export NOMAD_TOKEN=****"],
    ["HashiCorp header, any case", 'curl -H "X-Vault-Token: s.Kq3vX9ZbT2mLwR8yNc4pHd7J" :8200', "HashiCorp token header", 'curl -H "X-Vault-Token: ****" :8200'],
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
  test("keeps the name or flag around a value and masks only the value", () => {
    expect(maskSecrets("export AWS_SESSION_TOKEN=KEYDATA && aws s3 ls")).toBe(
      "export AWS_SESSION_TOKEN=**** && aws s3 ls"
    );
    expect(maskSecrets("atuin login -u mycoolusername -p mycoolpassword")).toBe(
      "atuin login -u mycoolusername -p ****"
    );
  });

  test("masks an unquoted value through its escaped spaces, keeping what follows", () => {
    const command = String.raw`export AWS_SESSION_TOKEN=demo\ phrase && echo done`;
    expect(maskSecrets(command)).toBe("export AWS_SESSION_TOKEN=**** && echo done");
    // The audit log and the Secrets list show redactCommand, which starts here.
    expect(redactCommand(command)).not.toContain("phrase");
    expect(redactCommand(command)).toContain("&& echo done");
    // An escaped backslash ends the value as it always did.
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=demo\\ next`)).toBe(
      "export AWS_SESSION_TOKEN=**** next"
    );
  });

  test("masks a value continued onto the next line with a backslash", () => {
    // The shell joins `demo\<newline>phrase` into one word: `demophrase`.
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo\\\nphrase && echo done")).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo\\ more\\\nphrase && echo done")).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
    // An unescaped newline still ends the command: the next one is not masked.
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo\\ phrase\necho done")).toBe(
      "export AWS_SESSION_TOKEN=****\necho done"
    );
  });

  test("stops an escaped value at an unescaped shell operator, even with no space before it", () => {
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=demo\ phrase&& echo done`)).toBe(
      "export AWS_SESSION_TOKEN=****&& echo done"
    );
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=demo\ phrase|cat`)).toBe(
      "export AWS_SESSION_TOKEN=****|cat"
    );
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=demo\ phrase;echo done`)).toBe(
      "export AWS_SESSION_TOKEN=****;echo done"
    );
    // Escaped operators belong to the value.
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=demo\ a\&\&b\;c && echo done`)).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
  });

  test("never masks less than the capture, even past an operator", () => {
    // Shortening the mask at a stuck-on operator exposed the rest wherever the
    // operator is data; masking the operator too is the safer mistake.
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo|cat")).not.toContain("cat");
    expect(maskSecrets("echo 'export AWS_SESSION_TOKEN=abc&def'")).toBe("echo 'export AWS_SESSION_TOKEN=****'");
    expect(maskSecrets("cat <<EOF\nAWS_SESSION_TOKEN=demo&tail\nEOF")).toBe("cat <<EOF\nAWS_SESSION_TOKEN=****\nEOF");
    // Escaped or quoted operators are part of the value.
    expect(maskSecrets(String.raw`export AWS_SESSION_TOKEN=de\&\&mo && echo done`)).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
  });

  test("masks a quoted argument that runs onto the next line to its closing quote", () => {
    // The newline is inside the quotes, so Docker receives `abc<newline>def`.
    expect(maskSecrets('docker run -e "AWS_SESSION_TOKEN=abc\ndef" image')).toBe(
      'docker run -e "AWS_SESSION_TOKEN=****" image'
    );
    expect(maskSecrets("docker run -e 'AWS_SESSION_TOKEN=abc\ndef\nghi' image")).toBe(
      "docker run -e 'AWS_SESSION_TOKEN=****' image"
    );
    // A quote that never closes stops at the line's end, as before.
    expect(maskSecrets('docker run -e "AWS_SESSION_TOKEN=abc\necho done')).toBe(
      'docker run -e "AWS_SESSION_TOKEN=****\necho done'
    );
  });

  test("masks the quoted part of a value that mixes quoting", () => {
    // `demo" phrase"` is one shell word; so is `demo' phrase'x`.
    expect(maskSecrets('export AWS_SESSION_TOKEN=demo" phrase" && echo done')).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo' phrase'x && echo done")).toBe(
      "export AWS_SESSION_TOKEN=**** && echo done"
    );
    expect(maskSecrets('atuin login -p demo" phrase" -u me')).toBe("atuin login -p **** -u me");
    // A value inside someone else's quotes ends where those quotes close.
    expect(maskSecrets('docker run -e "AWS_SESSION_TOKEN=demo" image')).toBe(
      'docker run -e "AWS_SESSION_TOKEN=****" image'
    );
    // A value that starts the quoted string is one argument: blanks and
    // operators inside it are literal, so it runs to the closing quote.
    expect(maskSecrets('docker run -e "AWS_SESSION_TOKEN=demo phrase" image')).toBe(
      'docker run -e "AWS_SESSION_TOKEN=****" image'
    );
    expect(maskSecrets('docker run -e "AWS_SESSION_TOKEN=demo phrase;tail" image')).toBe(
      'docker run -e "AWS_SESSION_TOKEN=****" image'
    );
    // A complete quoted capture inside other quotes (JSON) is not widened.
    expect(maskSecrets(`curl -d '{"AWS_SESSION_TOKEN":"abcd1234","enabled":true}' url`)).toBe(
      `curl -d '{"AWS_SESSION_TOKEN":****,"enabled":true}' url`
    );
    // With words before it inside the quotes it is in a script: word rules.
    expect(maskSecrets('bash -c "export AWS_SESSION_TOKEN=demo && echo done"')).toBe(
      'bash -c "export AWS_SESSION_TOKEN=**** && echo done"'
    );
    expect(maskSecrets("export AWS_SESSION_TOKEN=demo phrase")).toBe(
      "export AWS_SESSION_TOKEN=**** phrase"
    );
    expect(maskSecrets(`bash -c 'export AWS_SESSION_TOKEN=demo" phrase"' && echo done`)).toBe(
      "bash -c 'export AWS_SESSION_TOKEN=****' && echo done"
    );
    // An unterminated quote does not carry the mask onto the next line.
    expect(maskSecrets('export AWS_SESSION_TOKEN=demo" phrase\necho done')).toBe(
      "export AWS_SESSION_TOKEN=****\necho done"
    );
  });

  test("masks a quoted value with spaces whole", () => {
    expect(maskSecrets('atuin login -k "lots of random words"')).toBe("atuin login -k ****");
  });

  test("masks every credential on a line, not just the first", () => {
    const a = j("ghp_", "R2kkVxN31PiqsJYXFmTIBmOu5a9gM0042muH");
    const b = j("npm_", "pNNwXXu7s1RPi3w5b9kyJPmuiWGrQx3LqWQN");
    const out = maskSecrets(`use ${a} then ${b} done`);
    expect(out).toBe("use **** then **** done");
  });

  test("merges overlapping matches so no fragment of the token survives", () => {
    // An OpenAI project key also matches the generic `sk-` rule; two separate
    // replacements would leave the overlap's remainder in the text.
    const key = j("sk-", "proj-", "A".repeat(30), "T3BlbkFJ", "B".repeat(30));
    expect(secretPatternsIn(key).length).toBeGreaterThan(1);
    expect(maskSecrets(`OPENAI=${key} run`)).toBe("OPENAI=**** run");
  });

  test("masks the Slack webhook path and keeps the host", () => {
    const url = j("https://hooks.slack.com/services/", "T00000000/B00000000/", "XXXXXXXXXXXXXXXXXXXXXXXX");
    expect(maskSecrets(url)).toBe("https://hooks.slack.com/services/****");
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
