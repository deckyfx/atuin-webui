# atuin-webui

<img alt="The Overview page: totals, daily activity, most-run commands, an hour × weekday heatmap and a per-machine breakdown" src="https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/overview.webp" width="100%">

A web dashboard for [Atuin](https://atuin.sh) shell history and its self-hosted
sync server.

- **Overview**: totals, activity, most-run commands, hour × weekday patterns,
  failure rates and human vs AI-agent split. Every figure links to History.
- **History**: search (prefix, contains, suffix, exact) and filter by machine,
  session, directory, dates, author, outcome, first word, hour and weekday.
  Filters live in the URL.
- **Cleanup**: purge by category, outcome, length, chaining, near-duplicates
  or History's own filters. Every purge is previewed, confirmed, queued and
  audit-logged.
- **Secrets**: finds credentials with atuin's own patterns, masked server-side.
- **Sync-server admin**: users, sessions, daily sync activity and per-host
  sync health.
- **Doctor**: checks the setup and fixes what it can, including downloading
  atuin.

Deletions go through the `atuin` CLI and sync to every machine, the same as
deleting from the terminal.

## Tour

| | |
|---|---|
| ![History filtered to commands starting with "git"](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/history.webp) | ![Cleanup › Groups: history composition by category, each with a purge](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/analysis.webp) |
| **History** with filters | **Cleanup › Groups** |
| ![Cleanup › Thresholds: long commands, chained commands and near-duplicates at a cut-off](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/thresholds.webp) | ![Cleanup › Custom: a purge of every failed run, previewed](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/custom-purge.webp) |
| **Cleanup › Thresholds** | **Cleanup › Custom**: purge by History's filters |
| ![Secrets: commands holding a credential, masked](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/secrets.webp) | ![Doctor: every check passing](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/doctor.webp) |
| **Secrets** | **Doctor** |
| ![Users: sync-server accounts with session and record counts](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/users.webp) | ![Activity: records synced per day](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/activity.webp) |
| **Users** | **Activity** |

<p>
  <img alt="On a phone the navigation moves into a drawer" src="https://raw.githubusercontent.com/deckyfx/atuin-webui/main/showcases/mobile-nav.webp" width="220" align="right">
</p>

Light and dark themes follow the OS, with a toggle to pin either. On small
screens the sidebar becomes a swipeable drawer.

Screenshots show generated demo data, not a real history.

<br clear="right">

## Run with Docker, next to the atuin server

```yaml
x-atuin-db: &atuin-db
  ATUIN_DB_URI: "sqlite:///config/atuin.db"

services:
  atuin:
    image: ghcr.io/atuinsh/atuin:latest
    command: start
    environment:
      <<: *atuin-db
      ATUIN_HOST: "0.0.0.0"
    volumes:
      - ./data/server:/config

  atuin-webui:
    image: deckyfx/atuin-webui:latest
    environment:
      <<: *atuin-db
      ALLOW_PUBLIC_BIND: "1"
      ALLOW_LOCAL_HTTP: "1"            # plain-HTTP sign-in from local/private networks
      ATUIN_SYNC_ADDRESS: "http://atuin:8888"
    volumes:
      - ./data/server:/config          # the server's volume, at the server's path
      - atuin-webui-state:/var/lib/atuin-dashboard
    ports:
      - "127.0.0.1:3001:3001"

volumes:
  atuin-webui-state:
```

The dashboard finds the server database from the shared `ATUIN_DB_URI`, then
`db_uri` in `/config/server.toml`, then `/config/atuin.db`. If those disagree
it refuses to pick one; `ATUIN_SERVER_DB_PATH` overrides all of it. The admin
pages read SQLite only. Both containers run as uid 1000.
[`docker-compose.yml`](docker-compose.yml) is the full, commented version.

Images: `linux/amd64` and `linux/arm64`, distroless, non-root. Tags:
`<version>`, `<major>.<minor>`, `latest`, and `edge` for the tip of `main`.

### Signing in

- **First visit**: open the URL from `docker compose logs atuin-webui` (or
  `/auth?token=<token>` with the token from `dashboard/api-token` in the state
  directory) and log the client in. That account becomes the owner.
- **After that**: sign in with the owner's atuin username and password,
  checked by your self-hosted sync server and never stored. No other account
  can sign in.
- **Locally over plain HTTP**: `ALLOW_LOCAL_HTTP=1` allows it from loopback
  and private networks only (LAN, Docker, Tailscale). Traffic is unencrypted,
  so publish the port only to networks you trust.
- **Behind a reverse proxy**: set `TRUST_PROXY_HEADERS=1` (and
  `TRUST_PROXY_HOPS` for a chain of proxies). Drop `ALLOW_LOCAL_HTTP` when the
  proxy terminates TLS.

Five failed sign-ins from one address lock it out for 15 minutes. To sign
every browser out, delete `dashboard/api-token` and restart.

### API keys

Create one on the Profile page and send it as `Authorization: Bearer adk_…`.
A key has **full access**: it can read every command and delete history on
every machine. Use one key per agent; the Audit Log records which key did
what. Revoking takes effect at once.

```bash
curl -H "Authorization: Bearer adk_…" https://<dashboard>/api/history?search=docker
```

### Sign-in with OIDC (Pocket ID)

1. Create an OIDC client with the callback `<address>/auth/oidc/callback`, one
   for each address you open the dashboard at, e.g.
   `http://atuin.home.lan/auth/oidc/callback` (**Settings › Authentication**
   shows it once OIDC is on).
   In Pocket ID, set **Allowed User Groups** to **Unrestrict** (only the linked
   identity can sign in anyway).
2. Sign in with your atuin password, open **Settings › Authentication**, tick
   **Offer sign-in with OIDC**, fill in the issuer, client ID and secret, and
   save (it asks for the password).
   The `OIDC_*` variables below work too, until the first save there.
3. Choose **Profile → OIDC link → Link an identity**.

Sign-in works at every address whose callback is registered at the provider.
To allow only some, list them under **Allowed addresses** (or `PUBLIC_URL`);
do so too behind a proxy that rewrites the `Host` header.

Once an identity is linked, **Settings › Authentication → Sign in only with
OIDC** can drop the username and password form. The setup token
(`/auth?token=…`) still opens the dashboard if the provider is down, and can
turn OIDC off there; so can `OIDC_ENABLED=0` and a restart. Unlinking brings
the password back too.

## Run the binary

Executables for Linux, macOS and Windows are attached to each
[release](https://github.com/deckyfx/atuin-webui/releases) with `SHA256SUMS`.
On a machine that already uses atuin:

```bash
chmod +x ./atuin-dashboard-linux-x64
ATUIN_PROFILE=live ./atuin-dashboard-linux-x64
```

It listens on `127.0.0.1:3001` and prints a one-time sign-in URL.

## Configuration

Environment variables, read by [`src/env-config.ts`](src/env-config.ts);
[`.env.example`](.env.example) lists them all. Flags accept `1` or `true`.

| Variable | Default | Meaning |
|---|---|---|
| `ATUIN_PROFILE` | `sandbox` | `live` drives this machine's real client; `sandbox` a throwaway one. The image sets `live`. |
| `ATUIN_CLIENT_DATA_DIR` | `~/.local/share/atuin` | The client's `history.db`, `meta.db`, `records.db` and `key`. |
| `ATUIN_CLIENT_CONFIG_DIR` | `~/.config/atuin` | The client's `config.toml`. |
| `ATUIN_BIN` | unset | An atuin binary to use; else `atuin` on `PATH`, else one the dashboard downloaded. |
| `ATUIN_VERSION` | `18.25.1` | Minimum release for the downloaded client. Keep it at or above your other clients. |
| `ATUIN_SYNC_ADDRESS` | unset | The sync server, passed to every CLI call. |
| `ATUIN_DB_URI` | unset | atuin server's own variable; share it so the path is set once. |
| `ATUIN_SERVER_DB_PATH` | unset | The server's SQLite file; overrides the lookup. |
| `ATUIN_SERVER_CONFIG_DIR` | unset | The server's config directory (`server.toml`). The image sets `/config`. |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | Listen address. The image sets `0.0.0.0`. |
| `ALLOW_PUBLIC_BIND` | off | Required to listen beyond loopback. |
| `ALLOW_LOCAL_HTTP` | off | Allow sign-in over plain HTTP from private networks. |
| `TRUST_PROXY_HEADERS` | off | Honour `X-Forwarded-Proto` / `X-Forwarded-For` from a trusted proxy. |
| `TRUST_PROXY_HOPS` | `1` | Number of chained proxies. Must match exactly. |
| `OIDC_ENABLED` | off | Offer OIDC sign-in; then `OIDC_ISSUER` and `OIDC_CLIENT_ID` are required. These `OIDC_*` settings apply until saved on Settings › Authentication; `0` turns OIDC off whatever was saved. |
| `OIDC_CLIENT_SECRET` | unset | Leave unset for a public (PKCE) client. |
| `OIDC_BUTTON_TEXT` | `Login with OIDC` | The sign-in button's text. |
| `PUBLIC_URL` | unset | Limit OIDC sign-in to these origins, e.g. `http://atuin.home.lan`; several separated by commas. Unset: any address. |
| `DASHBOARD_CONFIG_DIR` | `~/.local/share/atuin-dashboard` | The dashboard's database, `api-token` and downloaded atuin. |

## How it works

- **History is read-only.** The dashboard opens the client's plaintext
  `history.db` read-only and makes every change through the `atuin` binary
  (`atuin search --delete`, `atuin history dedup`, `atuin sync`).
- **atuin deletes a command with every copy.** So a purge removes only
  commands whose every run qualifies, and leaves a command that a longer one
  starts the same way. Previews say how many are kept.
- **Purges queue on the server.** One runs at a time, with progress that
  survives a reload. Each command is checked again right before its delete.
- **The server database is metadata only.** Commands are end-to-end
  encrypted there, so the admin pages show accounts, sessions and counts.
- **Every deletion is audit-logged** before it runs, and its outcome after.

`GET /health` is unauthenticated and returns `{"status":"ok"}`.

## Troubleshooting

Open **Doctor** first. It checks the atuin binary (and can download or update
it), the client login, the history database, the sync-server database and a
stray `~/.atuin/data` hiding your data. A "Token required" page means the
browser has no session: open the sign-in URL from the startup log again.

## Develop

```bash
bun install
bun run dev          # hot reload, with a throwaway sandbox client
bun run typecheck
bun lint             # CI fails on any warning
bun test
bun run build        # all binaries into ./binaries
```

Bun 1.5 or later is required. The version in `package.json` is the release
version: bump it on `main` and CI publishes the image and binaries (see
[`docs/WORKFLOW.md`](docs/WORKFLOW.md)).

### Regenerating the screenshots

```bash
bun run screenshots              # every image in showcases/
bun run screenshots history      # only shots whose name contains "history"
```

[`scripts/screenshots.ts`](scripts/screenshots.ts) seeds fictional data into a
scratch directory, runs the dashboard against it and captures each page with
headless Chromium. It never reads a real history. It needs an installed
`atuin` (or `ATUIN_BIN`) and Playwright's Chromium
(`bunx playwright-core install chromium-headless-shell`).
