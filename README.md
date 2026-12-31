# atuin-webui

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/overview-dark.webp">
  <img alt="The Overview page: command, machine and session totals, daily activity for the last 30 days, most-run commands and a per-machine breakdown" src="https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/overview-light.webp" width="100%">
</picture>

A web dashboard for [Atuin](https://atuin.sh) shell history and its self-hosted
sync server.

- **Your history**: totals, daily activity, most-run commands, per-machine breakdown.
- **Cleanup and Insights**: command categories, near-duplicates, time-of-day
  and weekday patterns, failure rates, and human vs AI-agent commands.
- **Search and clean up**: filter history by host, session, directory, date
  and author, see a command in its session context, delete in batches, prune by
  rule, and purge leaked secrets, always previewed before anything is deleted.
  Every deletion is recorded in an audit log before it runs, and its outcome
  after, including the part of a batch that completed before a later command
  failed. If that outcome cannot be written, or the dashboard stops mid-delete,
  the entry stays pending: it shows what was about to be deleted, not how much
  of it was. Recorded counts are the entries checked just before each delete;
  a matching entry synced in during atuin's own delete can go uncounted.
- **Profile and API keys**: your name and Gravatar in the sidebar, and keys
  that let an AI agent or a script use the API without signing in.
- **Sync-server admin**: users, sessions, per-day sync activity, and per-host
  sync health that flags machines which have gone quiet.
- **Doctor**: checks the environment and fixes what it can, including downloading
  the atuin client.

Deletions go through the `atuin` CLI and propagate to every synced machine, the
same as deleting from the terminal. The dashboard never reimplements atuin's
sync or encryption.

## Tour

| | |
|---|---|
| ![History: searchable, host-filterable list of commands with directory, duration and exit code](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/history.webp) | ![Analysis: history composition by category, and near-duplicate clusters at a chosen similarity](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/analysis.webp) |
| **History.** Search by prefix, substring, suffix or the exact command; filter by machine, directory, dates, author, outcome (succeeded, failed, exit unknown, or failed or unknown), first word, local hour and weekday, or to one shell session from a row's context. The filters live in the URL, so a filtered list reloads and shares as shown, and every figure on the Overview links here filtered. Select commands and delete them in a batch after a preview, up to 100 commands per delete. "Prune these results" opens the same filters on Cleanup's Custom tab, previewed as a purge. | **Cleanup.** Three tabs. Groups: what the history is made of (agent output, agent-run commands, multi-line scripts, exact duplicates, trivial lookups, `cd`, interrupted commands), each with a purge, plus a purge by outcome (failed, exit unknown, or both; never succeeded). Thresholds: long commands, chained commands and near-duplicates, at a cut-off you set. Custom: the former Batch Prune. Every purge confirms in a dialog showing what goes, with a sample that can be closed. Purges queue, and a panel shows the queue. |
| ![Overview: KPIs, commands by local hour and weekday, and the human/agent split](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/insights.webp) | ![Secrets: commands holding a credential, grouped by pattern, with every value masked](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/secrets.webp) |
| **Overview** (Insights is part of it now). Totals, navigation noise and commands per machine; busiest day and hour, unique-command share, time spent in commands, an hour × weekday heatmap and failure rates, bucketed in your own timezone (DST-correct). Split by human vs AI-agent commands where atuin recorded the author. Most-run commands are normalised like `atuin stats` (as of atuin v18.27), honouring your `[stats]` config, except that the empty "command" `atuin stats` counts between the bars of `a \|\| b` is left out. Equal counts rank by name, as v18.27 does; older clients list them in no set order, so which ties make the cut can differ. Every figure says its time window (all time, or the last 30 days) and opens History filtered to what it counts; the page reads again when a purge ends, or on Refresh. | **Secrets.** Scans history with atuin's own secret patterns, the ones a current client refuses to record, and lists the commands where a pattern captures a value: a bare mention such as `echo $AWS_SECRET_ACCESS_KEY` is not listed, and `kubectl` secret commands are not fully supported: their common, everyday forms are detected, unusual spellings may not be. It lets you purge matches through the same preview → confirm → audit flow. Each command is shown up to the first credential atuin's patterns recognise and masked from there on, server-side; the rest is never sent to the browser. The text before that point gets only name-based masks (`MY_TOKEN=…`, `--password …`), so a secret the patterns do not recognise there can still show. |
| ![Batch Prune: a rule previewed before deletion, showing the matching commands and the entry count](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/prune-preview.webp) | ![Doctor: every check passing, with the paths in use](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/doctor.webp) |
| **Cleanup › Custom** (formerly Batch Prune). One-click purges of the noisiest commands, a purge by History's own filters, and duplicate removal. A filter purge removes only commands whose every run matches: atuin deletes a command with all its copies, so one that also ran outside the filters is kept whole, and the preview says how many. | **Doctor.** The atuin binary, the client's history database, the sync login, the dashboard's own database and the sync-server database, each checked separately, and a warning when a stray `~/.atuin/data` hides the configured data (atuin prefers it). |
| ![Users: sync-server accounts with session and record counts](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/users.webp) | ![Activity: records synced to the server per day](https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/activity.webp) |
| **Users and Sessions.** Accounts on the sync server with their session and record counts. Deleting a user shows what goes with it first; sessions can be revoked. | **Activity.** Records written to the server's store per day, for the last 30 days. |

<p>
  <img alt="On a phone the navigation moves into a drawer" src="https://raw.githubusercontent.com/deckyfx/atuin-webui/main/docs/images/mobile-nav.webp" width="260" align="right">
</p>

Light and dark themes follow the OS, with a toggle to pin either. Below the
`lg` breakpoint the sidebar becomes a swipeable drawer.

The screenshots show generated demo data (see
[Regenerating the screenshots](#regenerating-the-screenshots)), not a real
history.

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

The dashboard finds the server's database from **atuin's own `ATUIN_DB_URI`**,
so the path is configured once, for both services. If the variable isn't
shared, it reads `db_uri` from `/config/server.toml`, then falls back to
`/config/atuin.db`. A Postgres-backed server is detected and reported, but
the admin pages read SQLite only. Both containers run as uid 1000, so keep the
server's data directory owned by 1000.

If `ATUIN_DB_URI` and `server.toml` both set a database and they disagree, the
dashboard refuses to pick one, because which wins depends on the server version
(`server.toml` before atuin v18.24.2, the environment since). They agree when:

- both are file-backed SQLite URIs whose paths are identical after URI decoding
  (`%61tuin.db` = `atuin.db`; file-mode options such as `?mode=rwc` are
  ignored). There is no path normalisation, so `/config/./atuin.db` and
  `/config/atuin.db` disagree: spell the path the same way in both; or
- both are in-memory (`sqlite::memory:` or `?mode=memory`), which Doctor then
  reports, since there is no file to open; or
- both use the same non-SQLite backend (e.g. both Postgres, whatever the host),
  which Doctor reports too, since the admin pages read SQLite only.

`ATUIN_SERVER_DB_PATH` (or the legacy `ATUIN_DB_PATH`) overrides all of this,
conflict check included, so set it only when you are sure which file the server
uses.

[`docker-compose.yml`](docker-compose.yml) is the full, commented version.

**Signing in.** Day to day, you sign in with your atuin username and
password: the account this dashboard's own client is logged in as (its
owner). Nobody else can sign in, even with a valid account on the same sync
server. The password is checked by the sync server and never stored. This
needs a self-hosted sync server: atuin's hosted service signs in through a
different protocol, so with it only the token works. The dashboard must also
know that server's address, from `ATUIN_SYNC_ADDRESS` or `sync_address` in
the client's `config.toml`. Without either (or with a `config.toml` it cannot
read or parse) password sign-in is refused rather than tried against atuin's
hosted default, so a self-hosted password never leaves for a third party; the
token still works.

The setup token (`dashboard/api-token` in the state directory) is only
needed for the first visit, before the client is logged in, and for scripts
(`X-Dashboard-Token` header) or recovery (`/auth?token=<token>`). There are two
ways to reach the dashboard:

- **Local (the default above).** `ALLOW_LOCAL_HTTP=1` accepts the token and
  the password over plain HTTP, but only from loopback and private-network
  addresses: this machine, the Docker bridge, your LAN, Tailscale. Public
  addresses are still refused. `docker compose logs atuin-webui` prints a
  ready-made first-visit URL.
- **Behind a TLS reverse proxy.** Drop `ALLOW_LOCAL_HTTP`, set
  `TRUST_PROXY_HEADERS=1`, copy the token out, and open
  `https://<proxy>/auth?token=<token>`:

  ```bash
  docker compose cp atuin-webui:/var/lib/atuin-dashboard/dashboard/api-token .
  ```

The first visit leads to the setup form; logging the client in there makes
that account the owner and signs you in. A sign-in lasts 400 days (the
longest a browser keeps a cookie) and renews while the dashboard is used.
**Sign out** in the sidebar ends one browser's sign-in. To sign every browser
out, delete `dashboard/api-token` and restart: a new token is generated and
every existing sign-in stops working. Logging the client in as a different
account does the same. Five failed sign-ins from one address within 15
minutes lock it out for 15 minutes, even with the right password. Every
failure counts: a wrong username, a wrong password, or a sync server that
could not be reached. The token keeps working during a lockout.

Plain HTTP means the token, the password and the session cookie cross your
LAN unencrypted: anyone who can sniff that network can take them. The address
check refuses public clients, but it is a safety net, not the boundary. The
boundary is not publishing the port beyond networks you trust.

**A local hostname such as `http://atuin.home.lan`.** Local mode covers it.
Either publish the port on the LAN (`"3001:3001"` instead of the loopback-only
`127.0.0.1:3001`) and point the name at the server, or put a plain-HTTP
reverse proxy in front. With a proxy, also set `TRUST_PROXY_HEADERS=1`: the
dashboard then judges the browser by the address the proxy appended to
`X-Forwarded-For`, not by the proxy's own (always private) address, so the
proxy cannot pass internet clients through by accident. For a chain of
proxies (an edge proxy in front of a LAN one), set `TRUST_PROXY_HOPS` to the
exact number of proxies; too many lets a client's forged entry through. A proxy that is *not* declared this way is detected by its
forwarding headers and refused plain HTTP, so it cannot vouch for anyone.

**Profile.** The avatar and name at the bottom of the sidebar open the
Profile page. Set a display name (else your atuin username shows) and an
email for the avatar. The avatar is your [Gravatar](https://gravatar.com),
looked up by a SHA-256 of the address computed in your browser, so
gravatar.com sees the hash and your IP address but never the address itself.
Before the first save the form is prefilled from your account on the sync
server, when its database is mounted. Hashing works over plain HTTP too, so
the avatar shows on a LAN address as well.

**API keys for agents and scripts.** Create one on the Profile page, give it
a name (the agent that will use it), and copy it: the key (`adk_…`) is shown
once and only its hash is stored, so it cannot be shown again. A script or
agent sends it as a bearer token:

```bash
curl -H "Authorization: Bearer adk_…" https://<dashboard>/api/history?search=docker
curl -H "Authorization: Bearer adk_…" -H "Content-Type: application/json" \
  -d '{"commands":["make test"]}' https://<dashboard>/api/history/preview-batch
```

A key has **full access**, the same as a signed-in browser: it can read every
command in your history (including any secret typed into one) and delete
history on every synced machine. Give one only to an agent you would let run
`atuin search --delete` in your shell, and one key per agent, so you can see
which one did what: the Audit Log records every action as `owner` (a browser),
`token` (the setup token) or `key:<id>:<name>`. Keys follow the same transport rule
as the token (TLS, or plain HTTP from a private network under
`ALLOW_LOCAL_HTTP`). **Revoke** a key on the Profile page; it stops working at
once and stays listed as revoked, with when it was last used (recorded to the
minute). A key cannot create, list or revoke keys, so a leaked one cannot mint
more or hide itself; only a browser sign-in or the setup token can. Creating
a key also needs a known owner: none is issued during setup, or while the
owner cannot be established (the client was logged in again and the sync
server cannot be reached to say as whom). A sync-server outage alone does
not block it when the owner is already recorded for the client's current
login. Listing and revoking work regardless, so a leaked key can always be
revoked. A request with an `Authorization: Bearer`
header is judged by that header alone: a wrong, revoked or malformed key is
refused even if a signed-in browser's cookie comes with it. Logging the
client in as a different account revokes every key, as it signs every
browser out, and clears the saved profile. The setup token stays what it was: the way in for first-run
setup and recovery.

**Sign-in with OIDC (Pocket ID).** Beside the atuin password, the dashboard
can sign you in with an OpenID Connect provider such as
[Pocket ID](https://pocket-id.org). Only one identity there can sign in: the
one you link on the Profile page, matched by the provider's issuer and
subject, never by email. To set it up:

1. In Pocket ID, create an OIDC client. Its callback URL is
   `<PUBLIC_URL>/auth/oidc/callback`, e.g.
   `http://atuin.home.lan/auth/oidc/callback` (the Profile page and the
   startup log show the exact one). PKCE can stay on. A new client is limited
   to user groups: under **Allowed User Groups**, choose **Unrestrict** (or add
   your group), or the sign-in fails there with "You're not allowed to access
   this service". Unrestricting is safe here, since only the linked identity
   gets in.
2. Set `OIDC_ENABLED=1`, `OIDC_ISSUER` (e.g. `https://id.decky.win`),
   `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `PUBLIC_URL`, and restart.
   `OIDC_BUTTON_TEXT` changes the button (default *Login with OIDC*).
3. Sign in with your atuin password, open **Profile → Sign-in with OIDC**,
   choose **Link an identity**, enter your atuin password again, and sign in
   at the provider. The sign-in screen then offers the button.

Open the dashboard at `PUBLIC_URL` to use it: the sign-in starts and ends
there, and starting at another address is refused. The callback follows the
same transport rule as the password (TLS, or plain HTTP from a private
network under `ALLOW_LOCAL_HTTP`). An identity that is not linked counts as a
failed sign-in toward the lockout. **Unlink** on the Profile page turns it
off for you; the atuin password always keeps working. Logging the client in
as a different account removes the link, as it signs every browser out. The
first-run setup still needs the atuin login: it is what gives the dashboard
its client and key.

Images: `linux/amd64` and `linux/arm64`, distroless, non-root. Tags:
`<version>`, `<major>.<minor>`, `latest`, and `edge` for the tip of `main`.

## Run the binary

Self-contained executables for Linux, macOS and Windows are attached to each
[GitHub release](https://github.com/deckyfx/atuin-webui/releases), with a
`SHA256SUMS` file. They are attached as bare files, so a download is not
executable yet. On a machine that already uses atuin:

```bash
chmod +x ./atuin-dashboard-linux-x64   # likewise for the macOS binaries
ATUIN_PROFILE=live ./atuin-dashboard-linux-x64
```

It listens on `127.0.0.1:3001` and prints a one-time sign-in URL. See
[`.env.example`](.env.example) for every setting.

## Configuration

Everything is set through environment variables, read by
[`src/env-config.ts`](src/env-config.ts); [`.env.example`](.env.example) lists
them with comments. Boolean flags accept `1` or `true`.

**Which client, and where**

| Variable | Default | Meaning |
|---|---|---|
| `ATUIN_PROFILE` | `sandbox` | `live` drives this machine's real client. `sandbox` drives a throwaway client under `./sandbox/clients/alpha`, so a misconfigured run cannot touch real history. The image sets `live`. |
| `ATUIN_CLIENT_DATA_DIR` | live: `~/.local/share/atuin` | The client's `history.db`, `meta.db`, `records.db` and `key`. Must end in `atuin`: the CLI is handed its parent as `XDG_DATA_HOME`. |
| `ATUIN_CLIENT_CONFIG_DIR` | live: `~/.config/atuin` | The client's `config.toml`, handed to the CLI as `ATUIN_CONFIG_DIR`. |
| `ATUIN_BIN` | unset | An atuin binary to use. Otherwise `atuin` on `PATH`, then one the dashboard downloaded. |
| `ATUIN_VERSION` | `18.25.1` | The minimum atuin release for the dashboard's own downloaded client. Bump it and restart to upgrade: an older download is replaced (the client's history, login and key are kept). It never downgrades, so a newer release installed from Doctor (*Update to …*) survives restarts. An atuin given through `ATUIN_BIN` or `PATH` is left alone. Keep it at or above your other clients' version: an older client cannot read records a newer one wrote, and reports that as a wrong encryption key. |

**Sync-server admin pages (optional).** `ATUIN_SERVER_DB_PATH` (or
`ATUIN_DB_PATH`), when set, wins outright. Otherwise, when
`ATUIN_SERVER_CONFIG_DIR` is set, the `db_uri` in its `server.toml` is read
too, and if it and `ATUIN_DB_URI` both name a database they must agree: when
they disagree the dashboard reports a conflict instead of choosing (see
[Run with Docker](#run-with-docker-next-to-the-atuin-server) for when they
agree). Without `ATUIN_SERVER_CONFIG_DIR`, `ATUIN_DB_URI` is used unchecked.
SQLite only: a Postgres server is reported by Doctor, and the Users, Sessions
and Activity pages stay in the navigation but show that the server database
cannot be read.

| Variable | Default | Meaning |
|---|---|---|
| `ATUIN_SERVER_DB_PATH` | unset | Path to the server's SQLite file. `ATUIN_DB_PATH` is the legacy name. |
| `ATUIN_DB_URI` | unset | atuin server's own variable, e.g. `sqlite:///config/atuin.db`. Share it with the server so the path is set once. |
| `ATUIN_SERVER_CONFIG_DIR` | unset | The server's config directory: `db_uri` from its `server.toml`, else `atuin.db` in it if that file exists. The image sets `/config`. |

**Network and sign-in**

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen address. The image sets `0.0.0.0`. |
| `PORT` | `3001` | Listen port. |
| `ALLOW_PUBLIC_BIND` | off | Required to listen beyond loopback; without it the server refuses to start. |
| `ALLOW_LOCAL_HTTP` | off | Off loopback, accept the token over plain HTTP from loopback and private-network clients. |
| `TRUST_PROXY_HEADERS` | off | A trusted reverse proxy is in front: honour `X-Forwarded-Proto` for TLS, and take the client address from the `X-Forwarded-For` entry the proxy appended. |
| `TRUST_PROXY_HOPS` | `1` | How many trusted proxies are chained in front. The client is the `X-Forwarded-For` entry this many places from the end. Must match the real chain exactly: a higher value lets a client's own forged entry be judged. |
| `ATUIN_SYNC_ADDRESS` | unset | The sync server the dashboard's atuin client uses, forwarded to every CLI call (atuin applies it over `config.toml`'s `sync_address`). |

**Sign-in with OIDC (optional)**

| Variable | Default | Meaning |
|---|---|---|
| `OIDC_ENABLED` | off | Offer sign-in with an OpenID Connect provider beside the atuin password. The variables below are then required, and a malformed one stops the server at startup. |
| `OIDC_ISSUER` | unset | The provider's issuer URL, exactly as its discovery document names it, e.g. `https://id.decky.win`. https only (plain http only to this machine). |
| `OIDC_CLIENT_ID` | unset | The client ID the provider issued. |
| `OIDC_CLIENT_SECRET` | unset | The client secret. Leave unset for a public client, which PKCE alone protects. |
| `OIDC_BUTTON_TEXT` | `Login with OIDC` | The sign-in button's text, up to 64 characters. |
| `PUBLIC_URL` | unset | Where browsers open the dashboard, scheme and host only, e.g. `http://atuin.home.lan`. The callback URL is `<PUBLIC_URL>/auth/oidc/callback`. |

**Dashboard state**

| Variable | Default | Meaning |
|---|---|---|
| `DASHBOARD_CONFIG_DIR` | `~/.local/share/atuin-dashboard` | The dashboard's own directory: its database, the `api-token` file, and a downloaded atuin binary under `bin/`. The image sets `/var/lib/atuin-dashboard/dashboard`. |
| `DASHBOARD_DB_PATH` | `<DASHBOARD_CONFIG_DIR>/dashboard.db` | The dashboard's database (audit log). Never an atuin file. |
| `NODE_ENV` | `development` | The image sets `production`. |

`ATUIN_USERNAME`, `ATUIN_PASSWORD`, `ATUIN_KEY_FILE` and `ATUIN_KEY` also
appear in `.env.example` and are read by the config, but the login itself
takes the username, password and key from the setup form, and setting both
`ATUIN_KEY_FILE` and `ATUIN_KEY` is a startup error.

## How it works

**Client history is read, never written.** The atuin client keeps a plaintext
copy of your history in `history.db`, decrypted at sync time. The dashboard
opens it read-only, so it needs no encryption key to show anything. Every
change goes through the `atuin` binary (`atuin search --delete`,
`atuin history dedup`, `atuin sync`), which appends a deletion record that
syncs to your other machines and survives `atuin store rebuild`. Each
history deletion shows its scope first and is recorded in the audit log.

**Exact duplicates** (Cleanup) are removed by atuin's own
`atuin history dedup`, which merges copies of a command run in the same
directory on the same machine and keeps the newest. Copies of a command run
in different directories or on different machines are not duplicates to it,
and stay.

**Whole-command purges include the bare command.** Purging a verb such as
`pwd` or `cd` removes it with arguments (`pwd -P`) and on its own (`pwd`),
but leaves `pwdx` alone. When a longer command starts the same way, the bare
copies stay, because atuin's delete would take that one too. Which bare
copies go is decided before anything is deleted (from the preview, on
Cleanup's Custom tab), so purging `lsof` in the same batch does not free the bare `ls`. The
command run straight into a separator, such as `unlock-key;`, `ls|less` or
`make>log` (also a newline or tab), is the same command: it goes with the
rest, by exact match and before the bare copies, so it no longer keeps them.
The preview lists each such form, and the purge deletes those and no others,
each held to its count and copies like the bare ones: a form recorded since
stays, and so do the bare copies. Only an exact spelling counts: `LS;` is
another command, and still keeps a bare `ls`; a form it blocks (`LS|less`
for `ls|less`) stays too, and the preview says so.

**Agent-run commands** (Cleanup) are the commands atuin recorded as run by an
AI agent, and only those no human ever typed: deleting removes every copy of
a command, so one you also ran yourself is never offered. Right before each
command is deleted the dashboard checks again that no live copy is a
person's, and skips the command if one is. That check and atuin's delete are
separate steps, so it narrows the window rather than closing it; what closes
it is that the delete itself asks atuin for agent copies only
(`atuin search --author '$all-agent' --delete`), so a copy you type even
while atuin is deleting is outside its reach and stays. It needs an atuin
recent enough to record authors, and is hidden otherwise; an atuin whose
`search` has no `--author` makes the purge refuse each command rather than
delete without the filter.

**Purges that go one command at a time run on the server.** Agent-run,
Multi-line, Long commands, Chained commands and the near-duplicate cleanup
delete each command separately (atuin cannot match them as a search), so they
run as a job inside the dashboard rather than in the page. A job lists what it
will purge when it starts and deletes only those commands, never one recorded
later. A queued job lists when it starts, not when you confirmed it: a
matching command recorded while it waits goes too, and every confirmation
says so (this tab may not know another browser has started a purge). Each command is re-checked right before its delete: a command a longer one
starts the same way is left out batch by batch, so the job shows progress
from the first second. The page shows a progress bar and a time estimate,
and can be closed or reloaded: open Cleanup again and it picks the job up
where it is. Stop ends it after the command in progress.

**Every Cleanup purge goes through one queue.** One purge runs at a time;
starting another while one runs queues it (up to 10, the same purge once),
and it starts as soon as the one before it ends. That holds for the
one-call purges too (a search rule, whole verbs, dedup): a verb purge is
still held to the bare counts its preview showed, and dedup to the
duplicate set it previewed, checked when its turn comes, so one that waited
while history moved is refused rather than widened. A verb purge's
with-arguments half (`ls -la`) is not held that way: each verb matches
when its turn in the purge comes, so one recorded meanwhile goes too, and
it is deleted before the bare copies are checked: a refused bare half
leaves that deletion done. A search rule, like a Groups category, has no such count
either: it matches when its turn comes. So does a purge of History's filters,
and each command it listed is checked against the filters again right before
it goes. Each confirmation says what waits. The queue panel lists
what runs, what waits (each can be taken off) and how the last few ended.
A purge that stops on an error (atuin failing) drops the queue behind it
and says so, rather than run the next one into the same trouble; one
refused before deleting anything (a stale preview) does not. Other deletes
(and sync, and updating atuin) wait for the purges. The audit log gets one
entry per 50 commands, completed as each batch finishes. A dashboard restart
ends a running purge; the entry for the batch it was in stays pending, and
its sample lists the commands that batch was working through. Starting again
carries on from what is left.

**Long commands and Chained commands take a cut-off.** Long commands are
those at least N characters long (100 or more), one line or many; Chained
commands hold at least N `&&`. A slider or a number box sets N, the card
counts what it takes and samples the commands just over it, and the purge
applies that cut-off. It can remove fewer than counted: the check before each
delete leaves some out (see above), and one purge lists at most 100,000.

**Cleanup counts each category by its own rule.** Categories overlap: a
heredoc an agent ran is Agent-run and Multi-line both. Each card's number is
the category's scope, the rows its sample is drawn from and its purge works
on, and says how many of those rows a group above also holds. A purge can
remove fewer: a command a longer one starts the same way stays (see above). The composition bar counts each command
once, in the order of the cards.

**The server database is metadata only.** Command text on the server is
end-to-end encrypted, so the admin pages show accounts, sessions and record
counts, never commands. The file is opened read-write but never created:
SQLite in WAL mode writes its `-shm` file even to read, and the admin pages
can revoke sessions and delete users.

**The atuin key** encrypts your history before it leaves a machine; the
sync server only ever holds ciphertext. Anyone with the key *and* your atuin
password can download and read all of it, so treat it like the password.
Doctor shows its **Key ID** (`k4.lid.…`), a one-way PASERK hash of the key
that reveals nothing about it: compare it between machines to see whether
they share a key. atuin prints the same ID when it meets a record encrypted
under a key it does not hold. The key itself is on the Profile page: *Show
atuin key* asks for your atuin password again (checked by the sync server,
under the sign-in lockout), works only in a signed-in browser (never with the
token or an API key), shows the words for a minute, and writes each attempt,
never the key, to the audit log.

**Access needs a sign-in or the token.** On first start the dashboard writes
a random token to `<DASHBOARD_CONFIG_DIR>/api-token` (mode 0600). A browser
gets in one of two ways, both ending in an `HttpOnly`, `SameSite=Strict`
session cookie (also `Secure` over TLS) that holds a random id, never the
token: signing in with the owner's atuin username and password
(`POST /api/session/login`), or opening `/auth?token=<token>`, which swaps the
token for that cookie and redirects to the app, so the token leaves the
address bar. `GET /api/session` (which screen to show), `/api/session/login`
and `/api/session/logout` are open. Every other `/api` route needs a live
session cookie, the token (`X-Dashboard-Token`) or an API key
(`Authorization: Bearer adk_…`), on loopback too: another account on the same
machine can reach 127.0.0.1. Key management (`/api/keys`) refuses API keys.

**Where the token is accepted:**

- On a loopback bind, always. The startup log prints the sign-in URL.
- Beyond loopback, only after `ALLOW_PUBLIC_BIND=1`, and then:
  - **over TLS**: a direct `https` request, or `X-Forwarded-Proto: https` from
    a proxy you declared with `TRUST_PROXY_HEADERS=1`; or
  - **over plain HTTP from a private network**, with `ALLOW_LOCAL_HTTP=1`:
    loopback, 10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10 (Tailscale),
    `::1`, fc00::/7 and fe80::/10. Public addresses are refused. Behind a proxy
    with `TRUST_PROXY_HEADERS=1`, the address judged is the `X-Forwarded-For`
    entry the proxy appended (`TRUST_PROXY_HOPS` from the end), not the
    proxy's own. A proxy that sends forwarding headers without being declared
    is refused plain HTTP, and so is a declared one that sends none.

`GET /health` is unauthenticated and returns only `{"status":"ok"}`; the
image's `HEALTHCHECK` runs `atuin-dashboard --healthcheck` against it.

## Troubleshooting

Open **Doctor** first. It names what is missing and, where it can, fixes it:

- **atuin binary not found**: *Download* fetches the release named by
  `ATUIN_VERSION` from GitHub and checks its published sha256 before making it
  executable. Or install atuin yourself, or set `ATUIN_BIN`.
- **atuin versions**: the client's version and where it came from,
  `ATUIN_VERSION`, the latest release on GitHub (looked up at most hourly;
  "unknown" offline) and the sync server's version, with a note when the
  client is older than the server. *Update to …* installs the latest release
  the same checksum-verified way, but only over the copy the dashboard
  downloaded; an atuin from `ATUIN_BIN` or `PATH` is updated wherever it was
  installed. Each update is in the audit log.
- **No session token in meta.db**: the client has never logged in. The setup
  screen runs `atuin login` once with the credentials you type; the dashboard
  does not store them.
- **Client history database not readable**: it appears after the client logs
  in and syncs. Check `ATUIN_PROFILE` and `ATUIN_CLIENT_DATA_DIR`.
- **Sync-server database**: a warning means none is configured (the admin
  pages are optional); a failure means it was found but would not open, with
  the reason. A Postgres-backed server is reported here too.

A "Token required" page means the browser has no valid session: open the
sign-in URL from the startup log again, or read the token file.

## Develop

```bash
bun install
bun run dev          # hot reload; uses a throwaway sandbox client by default
bun run typecheck
bun lint             # Bun's built-in linter; CI fails on any warning
bun test
bun run build        # all binaries into ./binaries
bun run scripts/smoke-binary.ts ./binaries/atuin-dashboard-linux-x64   # this machine's binary
```

Bun 1.5 or later is required (`packageManager` pins the exact version).
`build.ts` compiles the binary for the machine it runs on ahead of time (Bun
AOT) and trims every Bun API it never calls: it starts in about a third of
the time, uses less memory and is smaller (73.9 MB on linux-x64, against
154.8 MB before). AOT cannot cross-compile, so the other targets are built
with `--trim` alone,
which drops Bun's own command-line tools (about 70 MB each); `--no-aot` does
that for this machine's binary too. Releases build each platform on a runner
of its own, so every Linux and macOS binary (and both image architectures)
is AOT; Windows is always trimmed. `scripts/smoke-binary.ts` runs a compiled
binary on scratch data and checks that its migrations ran and its page,
stylesheet and favicon are served; CI runs it on every build. Give it the
binary for the machine you are on (`--current` builds only that one), such
as `atuin-dashboard-macos-arm64` on an Apple Silicon Mac.

The version in `package.json` is the release version. Bump it and merge to
`main`, and CI publishes the image and the binaries. See
[`docs/WORKFLOW.md`](docs/WORKFLOW.md).

### Regenerating the screenshots

```bash
bun run screenshots              # every image in docs/images/
bun run screenshots analysis     # only shots whose name contains "analysis"
```

[`scripts/screenshots.ts`](scripts/screenshots.ts) seeds a fictional dataset
with [`scripts/demo/seed.ts`](scripts/demo/seed.ts) (three hosts, ~90 days of
commands, three sync-server users; obviously fake "secrets" so the cleanup
pages have something to find), starts the dashboard on `127.0.0.1` with every
path inside a scratch directory and no `.env` loaded, signs in, and captures
each page with headless Chromium through `playwright-core`. It stops the server
and deletes the scratch directory when it finishes, and never reads a real
history. The data is seeded deterministically, so re-running on the same day
reproduces the images byte for byte.

It needs an `atuin` binary already installed (or `ATUIN_BIN`): the UI waits for
`atuin --version`, and the prune preview runs a read-only `atuin search`
against the demo database. Chromium comes from Playwright's cache
(`bunx playwright-core install chromium-headless-shell`); set
`SCREENSHOT_CHROMIUM` to use another Chromium-based browser.
