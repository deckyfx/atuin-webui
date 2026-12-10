/**
 * Recognises credentials in shell commands, using atuin's own patterns.
 *
 * Ported from upstream rather than written afresh, so the dashboard flags
 * exactly what a current atuin client would have refused to store
 * (`secrets_filter`). Source, pinned:
 *
 *   atuinsh/atuin @ b70da94afc964258bd20ae7d7d8ba9de7a9ab489 (2026-12-10)
 *   crates/atuin-common/src/secrets.rs          SECRET_PATTERNS (23)
 *   crates/atuin-common/src/secrets/vendors.rs  VENDOR_PATTERNS (68)
 *
 * Those two tables are what upstream's `contains_secret` checks. The
 * `structural` patterns (a URL's password, `DB_PASSWORD=...`) are left out on
 * purpose: upstream only *redacts* with them and never keeps a command out of
 * history on their account, and here a match is an invitation to delete.
 *
 * Differences from the Rust originals, all mechanical:
 * - `(?-u:\b)` (an ASCII word boundary) is plain `\b`, which is ASCII in JS.
 * - `(?i-u:...)` has no JS equivalent without regexp modifiers, so the one
 *   pattern using it is compiled with the `i` flag. Its other classes already
 *   list both cases, so widening the flag changes nothing else.
 * - Rust's nested class `[a-fA-F[0-9]]` is written `[a-fA-F0-9]`.
 * - `\w` and `\s` are Unicode-aware in Rust and ASCII in JS. Every pattern's
 *   distinguishing part is ASCII, so this only affects exotic separators.
 *
 * Rust's `regex` runs in linear time; JS backtracks. The patterns were checked
 * for nested quantifiers that can fail late: the ones that have them end in an
 * optional group, so a failed tail matches empty rather than backtracking.
 * Each also runs only when its literal prefilter is present, as upstream does.
 */

/** atuin's own replacement string for a redacted credential. */
export const REDACTED = "****";

/**
 * The value side of an assignment or flag. Upstream `secret_value!`: quoted
 * segments, bracketed JSON, unquoted runs, stopping at structural punctuation.
 */
const SECRET_VALUE =
  String.raw`(?<secret>(?:\x1b\[[0-9;]*m)*(?:` +
  String.raw`\{(?:[^{}\n]|\{(?:[^{}\n]|\{[^{}\n]*\})*\})*\}` +
  String.raw`|\[(?:[^\[\]\n]|\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\])*\]` +
  String.raw`|[{\[][^\n]*` +
  String.raw`|\|[^|\n]+\|` +
  String.raw`|(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|["'])(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|["']|[^\s"',;)\]}]+)*` +
  String.raw`|[^\s"',;)\]}=:][^\s"',;)\]}]*` +
  "))";

/** Upstream `type_token!`: a type in an annotation such as `key: str = ...`. */
const TYPE_TOKEN = String.raw`&?(?:'\w+[ \t]+)?[\w.:]+(?:[<\[](?:[^<>\[\]\n=]|[<\[][^<>\[\]\n=]*[>\]])*[>\]])?`;

/** Upstream `type_annotation!`: one type, or a union of them. */
const TYPE_ANNOTATION = `${TYPE_TOKEN}(?:[ \\t]*\\|[ \\t]*${TYPE_TOKEN})*`;

/**
 * Upstream `assigned!`: a variable name, then *optionally* a separator and its
 * value. Optional upstream so a bare mention still blocks the command; here a
 * match with nothing captured is not reported (see {@link findSecrets}).
 */
function assigned(name: string): string {
  return (
    name +
    String.raw`(?:\w*["']?(?:\[\d+\])?\]?[ \t]*(?::[ \t]*` +
    TYPE_ANNOTATION +
    String.raw`[ \t]+=|[?+]=|[=:][=>]?|[ \t]*[|│][ \t]*|[ \t]{2,}|\t)[ \t]*` +
    SECRET_VALUE +
    ")?"
  );
}

/** Upstream `login_flag!`: `atuin login`, then optionally one of `flags` and its value. */
function loginFlag(flags: string): string {
  return String.raw`atuin\s+login(?:[^\n]{0,512}?\s+-(?:${flags})[= \t]*${SECRET_VALUE})?`;
}

interface PatternDef {
  /** Upstream's name, verbatim: the UI groups findings by it. */
  name: string;
  /** At least one must appear in the text before the regex is run. */
  literals: readonly string[];
  /** Upstream `Literals::AsciiCaseInsensitive`; also compiles with `i`. */
  caseInsensitive?: boolean;
  /**
   * The capture is an argument's value (`NAME=value`, `-p value`), which the
   * shell reads as one word; see {@link maskSecrets}. Not upstream's.
   */
  shellWord?: boolean;
  /** Must define a `secret` capture group naming the span to mask. */
  source: string;
}

/** Upstream SECRET_PATTERNS, then VENDOR_PATTERNS, in upstream order. */
const PATTERN_DEFS: readonly PatternDef[] = [
  {
    name: "AWS Access Key ID",
    literals: ["AKIA","ASIA"],
    source: String.raw`(?<secret>A[KS]IA[0-9A-Z]{16})`,
  },
  {
    name: "AWS Secret Access Key env var",
    literals: ["AWS_SECRET_ACCESS_KEY"],
    shellWord: true,
    source: assigned(String.raw`AWS_SECRET_ACCESS_KEY`),
  },
  {
    name: "AWS Session Token env var",
    literals: ["AWS_SESSION_TOKEN"],
    shellWord: true,
    source: assigned(String.raw`AWS_SESSION_TOKEN`),
  },
  {
    name: "Microsoft Azure secret access key env var",
    literals: ["AZURE_"],
    shellWord: true,
    source: assigned(String.raw`AZURE_.*?_KEY`),
  },
  {
    name: "Google cloud platform key env var",
    literals: ["GOOGLE_SERVICE_ACCOUNT_KEY"],
    shellWord: true,
    source: assigned(String.raw`GOOGLE_SERVICE_ACCOUNT_KEY`),
  },
  {
    name: "Atuin login password",
    literals: ["atuin"],
    shellWord: true,
    source: loginFlag(String.raw`p|-password`),
  },
  {
    name: "Atuin login key",
    literals: ["atuin"],
    shellWord: true,
    source: loginFlag(String.raw`k|-key`),
  },
  {
    name: "GitHub PAT (old)",
    literals: ["ghp_"],
    source: String.raw`(?<secret>ghp_[a-zA-Z0-9]{36})`,
  },
  {
    name: "GitHub PAT (new)",
    literals: ["gh1_","github_pat_"],
    source: String.raw`(?<secret>gh1_[A-Za-z0-9]{21}_[A-Za-z0-9]{59}|github_pat_[0-9][A-Za-z0-9]{21}_[A-Za-z0-9]{59})`,
  },
  {
    name: "GitHub OAuth Access Token",
    literals: ["gho_"],
    source: String.raw`(?<secret>gho_[A-Za-z0-9]{36})`,
  },
  {
    name: "GitHub OAuth Access Token (user)",
    literals: ["ghu_"],
    source: String.raw`(?<secret>ghu_[A-Za-z0-9]{36})`,
  },
  {
    name: "GitHub App Installation Access Token",
    literals: ["ghs_"],
    source: String.raw`(?<secret>ghs_[A-Za-z0-9._-]{36,})`,
  },
  {
    name: "GitHub Refresh Token",
    literals: ["ghr_"],
    source: String.raw`(?<secret>ghr_[A-Za-z0-9]{76})`,
  },
  {
    name: "GitHub App Installation Access Token v1",
    literals: ["v1."],
    source: String.raw`(?<secret>v1\.[0-9A-Fa-f]{40})`,
  },
  {
    name: "GitLab PAT",
    literals: ["glpat-"],
    source: String.raw`(?<secret>glpat-[a-zA-Z0-9_]{20})`,
  },
  {
    name: "Slack OAuth v2 bot",
    literals: ["xoxb-"],
    source: String.raw`(?<secret>xoxb-[0-9]{11}-[0-9]{11}-[0-9a-zA-Z]{24})`,
  },
  {
    name: "Slack OAuth v2 user token",
    literals: ["xoxp-"],
    source: String.raw`(?<secret>xoxp-[0-9]{11}-[0-9]{11}-[0-9a-zA-Z]{24})`,
  },
  {
    name: "Slack webhook",
    literals: ["/B"],
    source: String.raw`(?<secret>T[a-zA-Z0-9_]{8}/B[a-zA-Z0-9_]{8}/[a-zA-Z0-9_]{24})`,
  },
  {
    name: "Stripe test key",
    literals: ["sk_test_"],
    source: String.raw`(?<secret>sk_test_[0-9a-zA-Z]{24,})`,
  },
  {
    name: "Stripe live key",
    literals: ["sk_live_"],
    source: String.raw`(?<secret>sk_live_[0-9a-zA-Z]{24,})`,
  },
  {
    name: "Netlify authentication token",
    literals: ["nfp_","nfc_","nfo_","nfu_","nfb_"],
    source: String.raw`(?<secret>nf[pcoub]_[0-9a-zA-Z]{36})`,
  },
  {
    name: "npm token",
    literals: ["npm_"],
    source: String.raw`(?<secret>npm_[A-Za-z0-9]{36})`,
  },
  {
    name: "Pulumi personal access token",
    literals: ["pul-"],
    source: String.raw`(?<secret>pul-[0-9a-f]{40})`,
  },
  {
    name: "Anthropic API key",
    literals: ["sk-ant-"],
    source: String.raw`(?<secret>sk-ant-(?:api|admin|oat|ort)[0-9]{2}-[A-Za-z0-9_-]{60,})`,
  },
  {
    name: "OpenAI API key",
    literals: ["sk-"],
    source: String.raw`(?<secret>sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}T3BlbkFJ[A-Za-z0-9_-]{20,}|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{60,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})`,
  },
  {
    name: "OpenRouter API key",
    literals: ["sk-or-v1-"],
    source: String.raw`(?<secret>sk-or-v1-[a-f0-9]{64})`,
  },
  {
    name: "Groq API key",
    literals: ["gsk_"],
    source: String.raw`(?<secret>gsk_[A-Za-z0-9]{52})`,
  },
  {
    name: "xAI API key",
    literals: ["xai-"],
    source: String.raw`(?<secret>xai-[A-Za-z0-9]{60,})`,
  },
  {
    name: "Perplexity API key",
    literals: ["pplx-"],
    source: String.raw`(?<secret>pplx-[A-Za-z0-9]{48})`,
  },
  {
    name: "Pinecone API key",
    literals: ["pcsk_"],
    source: String.raw`(?<secret>pcsk_[A-Za-z0-9_]{50,})`,
  },
  {
    name: "LangSmith API key",
    literals: ["lsv2_"],
    source: String.raw`(?<secret>lsv2_(?:pt|sk)_[a-f0-9]{32}_[a-f0-9]{10})`,
  },
  {
    name: "Google API key",
    literals: ["AIza"],
    source: String.raw`(?<secret>AIza[0-9A-Za-z_-]{35})`,
  },
  {
    name: "Hugging Face token",
    literals: ["hf_","api_org_"],
    source: String.raw`(?<secret>hf_[A-Za-z]{34}|api_org_[A-Za-z]{34})`,
  },
  {
    name: "DigitalOcean token",
    literals: ["dop_v1_","doo_v1_","dor_v1_"],
    source: String.raw`(?<secret>do[opr]_v1_[a-f0-9]{64})`,
  },
  {
    name: "SendGrid API key",
    literals: ["SG."],
    source: String.raw`(?<secret>SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})`,
  },
  {
    name: "Brevo (Sendinblue) API key",
    literals: ["xkeysib-"],
    source: String.raw`(?<secret>xkeysib-[a-f0-9]{64}-[A-Za-z0-9]{16})`,
  },
  {
    name: "Linear API key",
    literals: ["lin_api_"],
    source: String.raw`(?<secret>lin_api_[A-Za-z0-9]{40})`,
  },
  {
    name: "Doppler token",
    literals: ["dp."],
    source: String.raw`(?<secret>dp\.(?:pt|st|ct|sa|scim|audit)\.[A-Za-z0-9]{40,44})`,
  },
  {
    name: "Shopify token",
    literals: ["shpat_","shpca_","shppa_","shpss_"],
    source: String.raw`(?<secret>shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32})`,
  },
  {
    name: "Databricks token",
    literals: ["dapi"],
    source: String.raw`(?<secret>dapi[a-f0-9]{32}(?:-[0-9])?)`,
  },
  {
    name: "PyPI upload token",
    literals: ["pypi-AgEIcHlwaS5vcmc"],
    source: String.raw`(?<secret>pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,})`,
  },
  {
    name: "RubyGems API key",
    literals: ["rubygems_"],
    source: String.raw`(?<secret>rubygems_[a-f0-9]{48})`,
  },
  {
    name: "Notion token",
    literals: ["ntn_"],
    source: String.raw`(?<secret>ntn_[0-9]{11}[A-Za-z0-9]{35})`,
  },
  {
    name: "Atlassian API token",
    literals: ["ATATT3"],
    source: String.raw`(?<secret>ATATT3[A-Za-z0-9_=-]{60,})`,
  },
  {
    name: "age secret key",
    literals: ["AGE-SECRET-KEY-1"],
    source: String.raw`(?<secret>AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58})`,
  },
  {
    name: "1Password service account token",
    literals: ["ops_eyJ"],
    source: String.raw`(?<secret>ops_eyJ[A-Za-z0-9+/]{60,}={0,3})`,
  },
  {
    name: "Slack token",
    literals: ["xox","xapp-"],
    source: String.raw`(?<secret>xox[bpe](?:-[0-9]{10,13}){2,3}-[A-Za-z0-9-]{24,34}|xapp-[0-9]-[A-Z0-9]+-[0-9]+-[a-z0-9]+|xoxe(?:\.xox[bp])?-[0-9]-[A-Za-z0-9]{60,}|xox[ar]-(?:[0-9]-)?[0-9a-zA-Z]{8,48}|xox[os]-[0-9]+-[0-9]+-[0-9]+-[a-fA-F0-9]+)`,
  },
  {
    name: "GitLab token",
    literals: ["glpat-","glptt-","glrt-","gldt-","glft-","glsoat-","glffct-","glcbt-","glagent-","glimt-","gloas-","GR1348941"],
    source: String.raw`(?<secret>glpat-[A-Za-z0-9_-]{20,}(?:\.[0-9a-z]{9})?|glptt-[0-9a-f]{40}|glrt-[A-Za-z0-9_-]{20,}(?:\.[0-9a-z]{9})?|gl(?:dt|ft|soat|ffct)-[A-Za-z0-9_-]{20}|glcbt-[A-Za-z0-9]{1,5}_[A-Za-z0-9_-]{20}|glagent-[A-Za-z0-9_-]{50}|glimt-[A-Za-z0-9_-]{25}|gloas-[A-Za-z0-9_-]{64}|GR1348941[A-Za-z0-9_-]{20})`,
  },
  {
    name: "Grafana token",
    literals: ["glc_","glsa_","eyJrIjoi"],
    source: String.raw`(?<secret>glc_[A-Za-z0-9+/]{32,}={0,3}|glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8}|eyJrIjoi[A-Za-z0-9]{60,}={0,3})`,
  },
  {
    name: "Sentry token",
    literals: ["sntryu_","sntrys_eyJ"],
    source: String.raw`(?<secret>sntryu_[a-f0-9]{64}|sntrys_eyJ[A-Za-z0-9+/=_]{40,})`,
  },
  {
    name: "HashiCorp Vault token",
    literals: ["hvs.","hvb."],
    source: String.raw`(?<secret>hvs\.[A-Za-z0-9_-]{60,}|hvb\.[A-Za-z0-9_-]{60,})`,
  },
  {
    name: "HashiCorp token variable",
    literals: ["NOMAD_TOKEN","CONSUL_HTTP_TOKEN","VAULT_TOKEN"],
    source: String.raw`\b(?:(?:NOMAD_TOKEN|CONSUL_HTTP_TOKEN|VAULT_TOKEN)[ \t]*=[ \t]*|set(?:[ \t]+-[A-Za-z-]+)*[ \t]+(?:NOMAD_TOKEN|CONSUL_HTTP_TOKEN|VAULT_TOKEN)[ \t]+)["']?(?<secret>[A-Za-z0-9][A-Za-z0-9._-]{5,})`,
  },
  {
    name: "Nomad or Consul token flag",
    literals: ["nomad","consul"],
    source: String.raw`\b(?:nomad|consul)\b(?:[^\n;&|]|\\\r?\n)*?\s--?token(?:=|[ \t]+)["']?(?<secret>[A-Za-z0-9][A-Za-z0-9._-]{5,})`,
  },
  {
    name: "HashiCorp token header",
    literals: ["x-nomad-token","x-consul-token","x-vault-token"],
    caseInsensitive: true,
    source: String.raw`(?:\bx-(?:nomad|consul|vault)-token)["']?[ \t]*:[ \t]*["']?(?<secret>[A-Za-z0-9][A-Za-z0-9._-]{5,})`,
  },
  {
    name: "Terraform Cloud token",
    literals: [".atlasv1."],
    source: String.raw`(?<secret>[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_=-]{60,70})`,
  },
  {
    name: "PlanetScale token",
    literals: ["pscale_"],
    source: String.raw`(?<secret>pscale_(?:tkn|oauth|pw)_[A-Za-z0-9_=.-]{32,64})`,
  },
  {
    name: "Postman API key",
    literals: ["PMAK-"],
    source: String.raw`(?<secret>PMAK-[a-fA-F0-9]{24}-[a-fA-F0-9]{34})`,
  },
  {
    name: "ReadMe API key",
    literals: ["rdme_"],
    source: String.raw`(?<secret>rdme_[a-z0-9]{70})`,
  },
  {
    name: "Prefect API key",
    literals: ["pnu_"],
    source: String.raw`(?<secret>pnu_[A-Za-z0-9]{36})`,
  },
  {
    name: "Heroku API key",
    literals: ["HRKU-AA"],
    source: String.raw`(?<secret>HRKU-AA[A-Za-z0-9_-]{58})`,
  },
  {
    name: "Supabase secret key",
    literals: ["sb_secret_","sbp_"],
    source: String.raw`(?<secret>sb_secret_[A-Za-z0-9_-]{31,}|sbp_[a-f0-9]{40})`,
  },
  {
    name: "Artifactory API key",
    literals: ["AKCp"],
    source: String.raw`(?<secret>AKCp[A-Za-z0-9]{69})`,
  },
  {
    name: "Amazon Bedrock API key",
    literals: ["ABSK"],
    source: String.raw`(?<secret>ABSK[A-Za-z0-9+/]{60,}={0,2})`,
  },
  {
    name: "EasyPost API key",
    literals: ["EZAK","EZTK"],
    source: String.raw`(?<secret>EZ[AT]K[A-Za-z0-9]{54})`,
  },
  {
    name: "Fly.io token",
    literals: ["fo1_","fm1_","fm2_","fm1a_","fm1r_","fm2a_","fm2r_"],
    source: String.raw`(?<secret>fo1_[A-Za-z0-9_-]{43}|fm[12][ar]?_[A-Za-z0-9+/]{60,}={0,3})`,
  },
  {
    name: "Infracost API key",
    literals: ["ico-"],
    source: String.raw`(?<secret>ico-[A-Za-z0-9]{32})`,
  },
  {
    name: "Dynatrace token",
    literals: ["dt0c01."],
    source: String.raw`(?<secret>dt0c01\.[A-Za-z0-9]{24}\.[A-Za-z0-9]{64})`,
  },
  {
    name: "Frame.io token",
    literals: ["fio-u-"],
    source: String.raw`(?<secret>fio-u-[A-Za-z0-9_=-]{64})`,
  },
  {
    name: "Duffel API key",
    literals: ["duffel_"],
    source: String.raw`(?<secret>duffel_(?:test|live)_[A-Za-z0-9_=-]{43})`,
  },
  {
    name: "Clojars token",
    literals: ["CLOJARS_"],
    source: String.raw`(?<secret>CLOJARS_[a-z0-9]{60})`,
  },
  {
    name: "Square token",
    literals: ["sq0atp-","sq0csp-"],
    source: String.raw`(?<secret>sq0atp-[A-Za-z0-9_-]{22,60}|sq0csp-[A-Za-z0-9_-]{43})`,
  },
  {
    name: "Stripe restricted key",
    literals: ["rk_live_","rk_test_","sk_prod_"],
    source: String.raw`(?<secret>rk_(?:live|test)_[A-Za-z0-9]{24,}|sk_prod_[A-Za-z0-9]{24,})`,
  },
  {
    name: "Docker Hub token",
    literals: ["dckr_pat_"],
    source: String.raw`(?<secret>dckr_pat_[A-Za-z0-9_-]{27})`,
  },
  {
    name: "Tailscale key",
    literals: ["tskey-"],
    source: String.raw`(?<secret>tskey-(?:api|auth|client|scim|webhook)-[A-Za-z0-9]{8,}-[A-Za-z0-9]{20,})`,
  },
  {
    name: "Cloudflare origin CA key",
    literals: ["v1.0-"],
    source: String.raw`(?<secret>v1\.0-[a-f0-9]{24}-[a-f0-9]{60,})`,
  },
  {
    name: "Azure AD client secret",
    literals: ["Q~"],
    source: String.raw`(?<secret>[A-Za-z0-9_~.]{3}[0-9]Q~[A-Za-z0-9_~.-]{31,34})`,
  },
  {
    name: "Telegram bot token",
    literals: [":AA"],
    source: String.raw`(?<secret>\b[0-9]{8,10}:AA[A-Za-z0-9_-]{33})`,
  },
  {
    name: "Discord webhook",
    literals: ["/api/webhooks/"],
    source: String.raw`(?<secret>https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]{60,})`,
  },
  {
    name: "Microsoft Teams webhook",
    literals: [".webhook.office.com/webhookb2/"],
    source: String.raw`(?<secret>https://[a-z0-9]+\.webhook\.office\.com/webhookb2/[a-z0-9@-]+/IncomingWebhook/[a-z0-9]{32}/[a-z0-9-]{36})`,
  },
  {
    name: "OpenShift token",
    literals: ["sha256~"],
    source: String.raw`(?<secret>sha256~[A-Za-z0-9_-]{43})`,
  },
  {
    name: "Slack webhook with longer ids",
    literals: ["hooks.slack.com/services/"],
    source: String.raw`hooks\.slack\.com/services/(?<secret>T[a-zA-Z0-9_]{8,12}/B[a-zA-Z0-9_]{8,12}/[a-zA-Z0-9_]{24})`,
  },
  {
    name: "`sk-` prefixed API key",
    literals: ["sk-"],
    source: String.raw`\b(?<secret>sk-[A-Za-z0-9_-]{32,})`,
  },
  {
    name: "Atuin Hub API token",
    literals: ["atapi_"],
    source: String.raw`(?<secret>atapi_[0-9a-f]{48})`,
  },
  {
    name: "Google OAuth client secret",
    literals: ["GOCSPX-"],
    source: String.raw`(?<secret>GOCSPX-[A-Za-z0-9_-]{28})`,
  },
  {
    name: "PostHog API key",
    literals: ["phc_","phx_","phs_","php_"],
    source: String.raw`\b(?<secret>ph[cxsp]_[A-Za-z0-9]{40,})`,
  },
  {
    name: "Resend API key",
    literals: ["re_"],
    source: String.raw`\b(?<secret>re_[A-Za-z0-9]{8,}_[A-Za-z0-9]{20,})`,
  },
  {
    name: "Tigris storage key",
    literals: ["tid_","tsec_"],
    source: String.raw`\b(?<secret>tid_[A-Za-z0-9_-]{32,}|tsec_[A-Za-z0-9_-]{48,})`,
  },
  {
    name: "Fireworks AI API key",
    literals: ["fw_"],
    source: String.raw`\b(?<secret>fw_[A-Za-z0-9]{20,})`,
  },
  {
    name: "Firecrawl API key",
    literals: ["fc-"],
    source: String.raw`\b(?<secret>fc-[0-9a-f]{32})`,
  },
  {
    name: "Phoenix signed token",
    literals: ["SFMyNTY."],
    source: String.raw`(?<secret>SFMyNTY\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})`,
  },
  {
    name: "Kubernetes secret create/patch",
    literals: ["kubectl"],
    shellWord: true,
    source: String.raw`\bkubectl\s[^\n]*?\b(?:create|patch|replace|edit)\s+secrets?\b(?:[^\n]*?\s(?:-p|--patch)(?:=|[ \t]+)(?<secret>'[^'\n]*'|"(?:[^"\\\n]|\\.)*"|[^\s"']+))?`,
  },
];

/** A compiled pattern. */
export interface SecretPattern {
  readonly name: string;
  readonly literals: readonly string[];
  readonly caseInsensitive: boolean;
  /** The capture is a shell word, so its mask runs to the word's end. */
  readonly shellWord: boolean;
  /** Global with indices (`d`), so the `secret` group's position is known. */
  readonly regex: RegExp;
}

/** Every pattern, compiled once at import. A pattern that fails to compile is a porting bug. */
export const SECRET_PATTERNS: readonly SecretPattern[] = PATTERN_DEFS.map((def) => ({
  name: def.name,
  literals: def.caseInsensitive ? def.literals.map((l) => l.toLowerCase()) : def.literals,
  caseInsensitive: def.caseInsensitive ?? false,
  shellWord: def.shellWord ?? false,
  regex: new RegExp(def.source, def.caseInsensitive ? "gdi" : "gd"),
}));

/** One credential located in a string. */
export interface SecretMatch {
  /** Upstream pattern name. */
  pattern: string;
  /** Span of the credential itself, not the name or flag around it. */
  start: number;
  end: number;
}

/** Upstream `Literals::could_match`: a cheap substring test before any regex runs. */
function couldMatch(pattern: SecretPattern, text: string, lower: string): boolean {
  const haystack = pattern.caseInsensitive ? lower : text;
  return pattern.literals.some((l) => haystack.includes(l));
}

/**
 * Every credential in `text`, by pattern.
 *
 * Only matches that captured a value count. Upstream also recognises a bare
 * mention (`echo $AWS_SECRET_ACCESS_KEY`) so as to keep it out of history, but
 * there is no secret in such a command, and reporting it here would invite the
 * user to purge harmless history.
 */
export function findSecrets(text: string): SecretMatch[] {
  const lower = text.toLowerCase();
  const found: SecretMatch[] = [];
  for (const pattern of SECRET_PATTERNS) {
    if (!couldMatch(pattern, text, lower)) continue;
    // matchAll clones the regex, so the shared instance's lastIndex is never
    // left mid-string for the next caller.
    for (const m of text.matchAll(pattern.regex)) {
      const span = m.indices?.groups?.secret;
      if (!span || span[1] <= span[0]) continue;
      found.push({ pattern: pattern.name, start: span[0], end: span[1] });
    }
  }
  return found;
}

/** Distinct names of the patterns that matched, in upstream order. */
export function secretPatternsIn(text: string): string[] {
  return [...new Set(findSecrets(text).map((m) => m.pattern))];
}

/** A shell quote that is open, or `""` outside quotes. */
type Quote = "" | "'" | '"';

/** Ends an unquoted shell word: a blank or newline, or a control or redirection operator. */
const WORD_BREAK = /[\s;&|<>()]/;

/**
 * The shell quote open at `at`, reading `text` from its start, and the index
 * of the character that opened it (-1 outside quotes).
 */
function quoteAt(text: string, at: number): { quote: Quote; open: number } {
  let quote: Quote = "";
  let open = -1;
  for (let i = 0; i < at; i++) {
    const c = text.charAt(i);
    if (quote === "'") {
      if (c === "'") quote = "";
    } else if (c === "\\") {
      i += 1;
    } else if (quote === '"') {
      if (c === '"') quote = "";
    } else if (c === "'" || c === '"') {
      quote = c;
      open = i;
    }
  }
  return { quote, open: quote === "" ? -1 : open };
}

/**
 * Where the `quote` string holding `from` closes: the index of its closing
 * quote, on whatever line, since a newline inside quotes is part of the
 * string. If it never closes, the end of `from`'s line, so an unterminated
 * quote does not carry the mask onto the next command.
 */
function closingQuote(text: string, from: number, quote: Quote): number {
  let newline = -1;
  for (let i = from; i < text.length; i++) {
    const c = text.charAt(i);
    if (c === "\\" && quote === '"') i += 1;
    else if (c === quote) return i;
    else if (c === "\n" && newline < 0) newline = i;
  }
  return newline >= 0 ? newline : text.length;
}

/**
 * Where the shell word holding a value that starts at `start` ends; before
 * `end`, the span `findSecrets` reported, only at an operator.
 *
 * Upstream's value stops at the first whitespace or quote, so `TOKEN=demo\ phrase`
 * yields `demo\`, and `TOKEN=demo" phrase"` yields `demo`, though the shell
 * reads each as one word. That is harmless for detection, which is all upstream
 * uses the span for, but here the span is what gets masked: the rest would be
 * shown in the Secrets list and written to the audit log. Detection is left
 * exactly as upstream has it; only the mask is widened, over escapes
 * (backslash-newline included), adjacent quoted segments and plain characters,
 * up to an unescaped blank, newline or operator.
 *
 * A value inside quotes it did not open is read by what those quotes hold.
 * A complete quoted capture (`'{"TOKEN":"x","on":true}'`) is already
 * delimited and is not widened. A value that starts the quoted string
 * (`docker run -e "TOKEN=x;y z" img`) is one argument, every character of it
 * literal, so the mask runs to the closing quote. A value with words before
 * it inside the quotes (`bash -c "export TOKEN=x && echo done"`) sits in a
 * script, so the shell's word rules apply there, ending at the closing quote
 * at the latest.
 *
 * A quote left open on the value's line stops the mask at that line's end
 * rather than carrying it onto the next command.
 *
 * The mask is never shorter than the capture. Upstream's unquoted value runs
 * on through `&`, `|`, `<` and `>`, so `TOKEN=demo&& echo done` masks `demo&&`
 * though the shell ends the word at the operator. Cutting it there was tried
 * and exposed credentials wherever the operator is data: inside quotes
 * (`echo 'T=abc&def'`), in a here-document. Which one a given `&` is cannot be
 * told from the text alone, and masking too much is the safer mistake.
 */
function shellWordEnd(text: string, start: number, end: number): number {
  const { quote: outer, open } = quoteAt(text, start);
  if (outer !== "") {
    const captured = text.slice(start, end);
    const q = captured.charAt(0);
    if (captured.length >= 2 && (q === "'" || q === '"') && captured.endsWith(q)) return end;
    if (!/\s/.test(text.slice(open + 1, start))) {
      return Math.max(end, closingQuote(text, start, outer));
    }
  }
  let quote: Quote = "";
  // The first newline passed inside a quote, where an unclosed one gives up.
  let quotedNewline = -1;
  let i = start;
  for (; i < text.length; i++) {
    const c = text.charAt(i);
    // A backslash escapes, except inside single quotes; and a single-quoted
    // string the value sits in closes at its next `'` whatever precedes it.
    if (c === "\\" && (quote !== "'" || outer === '"') && !(outer === "'" && text[i + 1] === "'")) {
      i += 1;
      continue;
    }
    if (c === outer) break;
    if (quote !== "") {
      if (c === quote) quote = "";
      else if (c === "\n" && quotedNewline < 0) quotedNewline = i;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (WORD_BREAK.test(c)) break;
  }
  if (quote !== "" && quotedNewline >= 0) i = quotedNewline;
  return Math.max(end, Math.min(i, text.length));
}

/** Names of the patterns whose capture is a shell word. */
const SHELL_WORD_PATTERNS: ReadonlySet<string> = new Set(
  SECRET_PATTERNS.filter((p) => p.shellWord).map((p) => p.name)
);

/**
 * `text` with every located credential replaced by {@link REDACTED}.
 *
 * Spans are merged first: several patterns can claim overlapping parts of one
 * token (an OpenAI key also matches the generic `sk-` rule), and replacing
 * them one by one would leave a fragment of the credential between the masks.
 */
export function maskSecrets(text: string): string {
  const spans = findSecrets(text)
    .map((m) =>
      SHELL_WORD_PATTERNS.has(m.pattern)
        ? ([m.start, shellWordEnd(text, m.start, m.end)] as const)
        : ([m.start, m.end] as const)
    )
    .sort((a, b) => a[0] - b[0]);
  if (spans.length === 0) return text;

  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  let out = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    out += text.slice(cursor, start) + REDACTED;
    cursor = end;
  }
  return out + text.slice(cursor);
}
