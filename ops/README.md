# Snapback 6 on Oracle

The app uses `https://habits.ramimaalouf.com`. DNS is an unproxied A record to Oracle `192.18.154.172`; the existing Traefik installation terminates TLS with its `default` Let's Encrypt resolver. Its other routes remain intact.

This host serves only the Snapback backend and the MCP server. The public site (landing, waitlist, privacy, support) is `https://flint.orbitlabs.studio`, built from `rami-maalouf/flint-local` `website/` and deployed to Vercel. `/privacy` here is a permanent redirect to that site, because TestFlight build 3 links to it.

## Runtime and capacity

The backend is Snapback 6 (`@expo/snapback6`, pinned in `package.json`). Its Linux ARM64 server comes prebuilt in npm `@expo/snapback6-linux-arm64-gnu` at the same version, so the VPS no longer compiles anything. `install-snapback6.sh` downloads that tarball, checks it against the npm `sha512` integrity, and installs it as `/opt/habit-system-fullstack/snapback6-<version>` behind the `snapback6` symlink. Read the integrity on a trusted machine with `npm view @expo/snapback6-linux-arm64-gnu@<version> dist.integrity`.

```sh
scp ops/install-snapback6.sh oracle:/tmp/
ssh oracle sudo sh /tmp/install-snapback6.sh 0.2.12 sha512-Wu5f/JC5PaGGBTGXryT91sImcIpG+C/1vWSNdm5sGfGUM3rO2qmozqMVaKOQlTRVe3L1EfzZQin1CTcxNMgNlQ==
```

The VPS has four ARM cores and 24 GB RAM. The service is limited to 512 MB and one CPU. No Postgres or external object store is used: record bodies larger than 32 KiB are Snapback assets in local blob storage under the data directory.

- Binary and release: `/opt/habit-system-fullstack/{snapback6,release.json}`. `release.json` is `bun run backend:compile` output (`snapback/generated/release.json`).
- Service token: `/etc/habit-system-fullstack/snapback6.env`, root-owned, mode 0600, one line `SNAPBACK6_SERVICE_TOKEN=<random>`. `serve` refuses to start without it. It authorizes `snapback6 deploy`; never commit or print it.
- Durable data: `/var/lib/habit-system-fullstack/snapback6` (SQLite and blobs) and `/var/lib/habit-system-fullstack/snapback6-archive` (the commit archive that `--durability sync` writes before it acknowledges). Both are owned by unprivileged `habitsystem`, mode 0700.
- Retired: `/var/lib/habit-system-fullstack/deployment` is the Snapback 4 store from before the move. It is kept read-only as a fallback and is still included in backups. The `snapback4` binary and `schema.q` stay in `/opt/habit-system-fullstack` for the same reason.
- Backend: `habit-system-fullstack.service`, loopback `127.0.0.1:4410`. Its unit is `ops/habit-system-fullstack.service`.
- Traefik bridge: `habit-system-fullstack-proxy.socket` on `172.26.0.1:4411`, forwarding to loopback. Check the `traefik` Docker network's gateway before copying these units elsewhere.
- Routing: merge `traefik-habits.yml` into `/matrix/traefik/config/provider.yml`, preserving existing entries.

First installation, after the binary:

```sh
sudo install -d -o habitsystem -g habitsystem -m 700 \
  /var/lib/habit-system-fullstack/snapback6 /var/lib/habit-system-fullstack/snapback6-archive
sudo install -d -o root -g root -m 700 /etc/habit-system-fullstack
sudo sh -c 'umask 077; printf "SNAPBACK6_SERVICE_TOKEN=%s\n" "$(openssl rand -hex 32)" > /etc/habit-system-fullstack/snapback6.env'
sudo install -o root -g root -m 644 ops/habit-system-fullstack.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl restart habit-system-fullstack
```

The bridge connects from `127.0.0.1`, so the unit names it with `--trusted-proxy 127.0.0.1`. Snapback 6 then reads the client address from Traefik's `X-Forwarded-For`, right to left, and keys its sign-in rate limit (`--auth-rate-limit 10` per minute) by that address instead of the bridge. The proxy still strips `x-snapback-persona`, which Snapback 6 ignores in serve mode anyway. Backend and bridge ports do not bind public interfaces.

```sh
ssh oracle sudo systemctl status habit-system-fullstack --no-pager
ssh oracle sudo journalctl -u habit-system-fullstack -n 50 --no-pager
curl -i https://habits.ramimaalouf.com/healthz
```

`/healthz` returns HTTP 200. Data requests without a session return 401. For private diagnostics, forward `4410:127.0.0.1:4410` over SSH and use a separate test account.

## Releases

Run `bun install --frozen-lockfile`, `bun run backend:check`, `bun run test:backend` and the app gates first. `postinstall` generates the ignored typed API (`snapback/generated/api.ts`). Then compile and copy the release:

```sh
bun run backend:compile
scp snapback/generated/release.json oracle:/tmp/release.json
ssh oracle sudo install -o root -g root -m 644 /tmp/release.json /opt/habit-system-fullstack/release.json
```

A restart activates the file. To activate a new release on the running server without a restart, forward the port and run `snapback6 deploy --url http://127.0.0.1:4410 --schema snapback/schema.ts --token <service token>`; still install the same `release.json`, so a later restart does not roll back. Schema changes must stay compatible with installed app builds, because the app reads the generated manifest it was built with. Never edit SQLite, the archive or generated client code manually.

To upgrade Snapback 6, bump `@expo/snapback6` in `package.json`, rerun every backend gate, then run `install-snapback6.sh` with the new version and its integrity and restart the service. The old binary stays beside it, so `ln -sfn snapback6-<old> /opt/habit-system-fullstack/snapback6` and a restart roll back.

## Backups and restoration

`backup-oracle.sh`, installed as `/opt/habit-system-fullstack/backup.sh`, stops the Habit System backend and the MCP server, archives the Snapback 6 data and archive directories plus the retired Snapback 4 deployment and, separately, only the MCP account replicas under `/var/lib/flint-mcp/accounts`, and restarts both through a trap. Archives are private mode 0600 in `/var/backups/habit-system-fullstack`.

The timer runs daily at 04:00 UTC plus up to five minutes of jitter, including missed runs after reboot. Initial next run: 2026-10-31 04:04:24 UTC. Sync briefly pauses during backup; local commands continue offline. Retention and ongoing off-host replication are not automated. Monitor disk usage and transfer archives to independent storage; the rehearsal includes one such off-host copy in ignored private artifacts.

```sh
ssh oracle sudo /opt/habit-system-fullstack/backup.sh /var/backups/habit-system-fullstack
```

Restore `snapback6` and `snapback6-archive` together into a new empty directory, preserve permissions and ownership, and serve them with the same binary and release on a separate loopback port (4412) with a temporary unit. Sign in and compare record contents before replacing the live directories. Restoration cannot undo external effects. Restore the newest archive: an older one rewinds the account's revision counter, so a phone that synced after that backup skips the new rows below its saved position and does not resend changes it already uploaded. Its local store stays complete either way.

If the server is lost with no archive, the phone still holds everything, but it is bound to the lost account and refuses a new one ("This device belongs to a different account"). The automatic reupload covers only a move to a new provider, like the move from Snapback 4. Recovering into a new account on the same provider needs an app change or a reinstall plus an import of an exported backup.

For MCP recovery, stop the MCP service and stage a fresh empty state directory owned by `habitmcp` with mode 0700. Restore only the `flint-mcp/accounts` subtree from the MCP archive into that directory as `accounts/`, preserving its ownership and private permissions. This also applies to older archives containing the whole MCP state directory. Use this staged directory as the new `/var/lib/flint-mcp` before starting the service. Flint creates a fresh auth database and signing keys at startup. All assistants must authorize again, including re-registering dynamic clients. An in-place overlay could preserve stale authorization state.

## Integration and capabilities

SQLite on the phone remains the authoritative store. Commands and native intents atomically append to the inherited outbox; the adapter sends wire schema 2 records through the generated Snapback 6 API (`snapback/schema.ts`). The schema is ops-only: clients can only call `uploadRecord` and the read queries, and every collection belongs to the signed-in account.

The server keeps an append-only version log. Each record version is stored once under `entity_type|entity_id|variant`, where the variant is the mutation stamp for mutable records and the content digest for immutable facts. The app applies last-writer-wins by stamp locally, so a late upload of an old edit never wins. The op guards reject unknown types, malformed facts, a payload and body sent together, and a replayed key with different content. A per-account `ledgers` row holds the revision counter; `changes(after)` pages 200 rows in revision order, and the app observes that row live to learn about new revisions. Bodies up to 32 KiB travel inline; larger ones are `application/json` user assets that the app verifies against the digest after download. The version log grows with every edit; nothing compacts it yet.

The first sign-in on a new backend binds the store to provider `snapback6` and re-queues every stamped local row, so a phone that synced with Snapback 4 uploads its full history once. Snapback 6 password sessions last 30 days and have no refresh; after that the app asks for sign-in again while offline use continues. Accounts from Snapback 4 do not carry over: sign up again on the new server.

Snapback 6 itself has no MCP interface. The app's own MCP server, `services/mcp`, runs beside the backend as `flint-mcp.service` on loopback port 4413 and is routed by the `flint-mcp` Traefik router for `/mcp` and its OAuth discovery paths; see `services/mcp/README.md` and `ops/mcp/`. Never expose development doors.

`/matrix/traefik/config/provider.yml` is shared with other services on the host and with the Matrix playbook. Edit it by merging entries, never by copying an older backup over it: on 2026-11-02 the `habit-system-fullstack` router was found missing and the public backend returned 404 until it was restored.
