# atuin-webui

A web dashboard for [Atuin](https://atuin.sh) shell history and its self-hosted
sync server.

- **Your history**: totals, daily activity, most-run commands, per-machine breakdown.
- **Analysis**: command categories and near-duplicate detection.
- **Search and clean up**: filter history, delete commands in batches, and prune by
  rule, always previewed before anything is deleted. Every deletion is recorded
  in an audit log.
- **Sync-server admin**: users, sessions and per-day sync activity, read from the
  server's database.
- **Doctor**: checks the environment and fixes what it can, including downloading
  the atuin client.

Deletions go through the `atuin` CLI and propagate to every synced machine, the
same as deleting from the terminal. The dashboard never reimplements atuin's
sync or encryption.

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
`/config/atuin.db`. Both containers run as uid 1000, so keep the server's data
directory owned by 1000. A Postgres-backed server is detected and reported, but
the admin pages read SQLite only.

[`docker-compose.yml`](docker-compose.yml) is the full, commented version.

**Signing in.** The API requires a token. There are two ways to reach it:

- **Local (the default above).** `ALLOW_LOCAL_HTTP=1` accepts the token over
  plain HTTP, but only from loopback and private-network addresses: this
  machine, the Docker bridge, your LAN, Tailscale. Public addresses are still
  refused. `docker compose logs atuin-webui` prints a ready-made sign-in URL.
- **Behind a TLS reverse proxy.** Drop `ALLOW_LOCAL_HTTP`, set
  `TRUST_PROXY_HEADERS=1`, copy the token out, and open
  `https://<proxy>/auth?token=<token>`:

  ```bash
  docker compose cp atuin-webui:/var/lib/atuin-dashboard/dashboard/api-token .
  ```

Plain HTTP means the token and session cookie cross your LAN unencrypted:
anyone who can sniff that network can take them. The address check refuses
public clients, but it is a safety net, not the boundary. The boundary is
not publishing the port beyond networks you trust.

**A local hostname such as `http://atuin.home.lan`.** Local mode covers it.
Either publish the port on the LAN (`"3001:3001"` instead of the loopback-only
`127.0.0.1:3001`) and point the name at the server, or put a plain-HTTP
reverse proxy in front. With a proxy, also set `TRUST_PROXY_HEADERS=1`: the
dashboard then judges the browser by the address the proxy appended to
`X-Forwarded-For`, not by the proxy's own (always private) address, so the
proxy cannot pass internet clients through by accident. For a chain of
proxies (an edge proxy in front of a LAN one), set `TRUST_PROXY_HOPS` to the
number of proxies. A proxy that is *not* declared this way is detected by its
forwarding headers and refused plain HTTP, so it cannot vouch for anyone.

Images: `linux/amd64` and `linux/arm64`, distroless, non-root. Tags:
`<version>`, `<major>.<minor>`, `latest`, and `edge` for the tip of `main`.

## Run the binary

Self-contained executables for Linux, macOS and Windows are attached to each
[GitHub release](https://github.com/deckyfx/atuin-webui/releases), with a
`SHA256SUMS` file. On a machine that already uses atuin:

```bash
ATUIN_PROFILE=live ./atuin-dashboard-linux-x64
```

It listens on `127.0.0.1:3001` and prints a one-time sign-in URL. See
[`.env.example`](.env.example) for every setting.

## Develop

```bash
bun install
bun run dev          # hot reload; uses a throwaway sandbox client by default
bun run typecheck
bun test
bun run build        # all binaries into ./binaries
```

The version in `package.json` is the release version. Bump it and merge to
`main`, and CI publishes the image and the binaries. See
[`docs/WORKFLOW.md`](docs/WORKFLOW.md).
