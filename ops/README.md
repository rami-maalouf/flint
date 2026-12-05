# Snapback 4 on Oracle

The app uses `https://habits.ramimaalouf.com`. DNS is an unproxied A record to Oracle `192.18.154.172`; the existing Traefik installation terminates TLS with its `default` Let's Encrypt resolver. Its other routes remain intact.

This host serves only the Snapback backend and the MCP server. The public site (landing, waitlist, privacy, support) is `https://flint.orbitlabs.studio`, built from `rami-maalouf/flint-local` `website/` and deployed to Vercel. `/privacy` here is a permanent redirect to that site, because TestFlight build 3 links to it.

## Runtime and capacity

Pin npm `snapback4@0.4.49` and matching source commit `2a58bf4b1c60efada322ec3fbc1530d6bd4d8e20` in `expo/snapback`. Main was already 0.4.50 during setup. npm 0.4.49 supplies no Linux ARM64 binary. This native build was verified on the VPS:

```sh
docker run --rm --name habit-system-snapback-build --cpus=2 --memory=8g \
  -e CARGO_BUILD_JOBS=2 -e CARGO_INCREMENTAL=0 \
  -v /home/ubuntu/habit-system-fullstack-build:/work -w /work \
  rust:1.97-bookworm cargo build --release --locked -p snapback4
```

Recorded image digest: `sha256:0e2bcaef56d041a486784e54104a81aebe0da44bd03019bd70bc0401e42e4a97`. Build time was about 13 minutes. The VPS has four ARM cores and 24 GB RAM. The backend initially used about 18 MB; its service is limited to 512 MB and one CPU. No Postgres or external object store is required for this SQLite deployment. These observations are not a load benchmark.

- Binary and schema: `/opt/habit-system-fullstack/{snapback4,schema.q}`.
- Durable deployment: `/var/lib/habit-system-fullstack/deployment`, owned by unprivileged `habitsystem`, mode 0700.
- Backend: `habit-system-fullstack.service`, loopback `127.0.0.1:4410`.
- Traefik bridge: `habit-system-fullstack-proxy.socket` on `172.26.0.1:4411`, forwarding to loopback. Check the `traefik` Docker network's gateway before copying these units elsewhere.
- Routing: merge `traefik-habits.yml` into `/matrix/traefik/config/provider.yml`, preserving existing entries. The VPS holds `provider.yml.fullstack-before-20261030` for comparison.

The proxy strips `x-snapback-persona`, preserves Authorization and Origin, flushes immediately, and uses the existing entrypoint's unlimited write timeout for long polls. Backend and bridge ports do not bind public interfaces.

```sh
ssh oracle sudo systemctl status habit-system-fullstack --no-pager
ssh oracle sudo journalctl -u habit-system-fullstack -n 50 --no-pager
curl -i https://habits.ramimaalouf.com
```

An unauthenticated request returns HTTP 401. For private diagnostics, forward `4410:127.0.0.1:4410` over SSH and use a separate development database with that server URL.

## Releases

Run `bun install --frozen-lockfile`, `bun run backend:check`, `bun run test:backend` and app gates before deployment. `postinstall` generates the ignored typed API. Back up the live deployment, stop only this service, copy the reviewed schema, and deploy as its owner:

```sh
sudo -u habitsystem /opt/habit-system-fullstack/snapback4 deploy \
  /var/lib/habit-system-fullstack/deployment --schema /opt/habit-system-fullstack/schema.q
sudo systemctl start habit-system-fullstack
```

Check the pinned CLI's help before future releases. Initial deployment is release 1, generation 1. Never edit SQLite, release metadata or generated client code manually. The app's pinned Bun patch corrects Expo native host detection in the SDK; keep `tests/backend/native-host.test.mjs` green when upgrading.

## Backups and restoration

`backup-oracle.sh`, installed as `/opt/habit-system-fullstack/backup.sh`, stops the Habit System backend and the MCP server, archives the entire backend deployment including SQLite sidecars/assets/releases and, separately, only the MCP account replicas under `/var/lib/flint-mcp/accounts`, and restarts both through a trap. Archives are private mode 0600 in `/var/backups/habit-system-fullstack`.

The timer runs daily at 04:00 UTC plus up to five minutes of jitter, including missed runs after reboot. Initial next run: 2026-10-31 04:04:24 UTC. Sync briefly pauses during backup; local commands continue offline. Retention and ongoing off-host replication are not automated. Monitor disk usage and transfer archives to independent storage; the rehearsal includes one such off-host copy in ignored private artifacts.

```sh
ssh oracle sudo /opt/habit-system-fullstack/backup.sh /var/backups/habit-system-fullstack
```

Restore into a new empty directory using the same binary, preserve permissions/ownership, and serve it on a separate loopback port. Verify authentication and record contents before replacing a live deployment. The final rehearsal used `/var/lib/habit-system-fullstack/restore-20261030T165358`, port 4412, and temporary unit `habit-system-restore-qa-final`. Authentication passed and all five record payloads/digests matched the live snapshot, including the native offline check and coin. The temporary unit was stopped. Restoration cannot undo external effects.

For MCP recovery, stop the MCP service and stage a fresh empty state directory owned by `habitmcp` with mode 0700. Restore only the `flint-mcp/accounts` subtree from the MCP archive into that directory as `accounts/`, preserving its ownership and private permissions. This also applies to older archives containing the whole MCP state directory. Use this staged directory as the new `/var/lib/flint-mcp` before starting the service. Flint creates a fresh auth database and signing keys at startup. All assistants must authorize again, including re-registering dynamic clients. An in-place overlay could preserve stale authorization state.

## Integration and capabilities

SQLite remains the authoritative local store. Commands and native intents atomically append to the inherited outbox; the adapter sends wire schema 2 through generated Snapback APIs. Owner rules isolate accounts. Canonical HLC stamps order mutable records, server-verified content identities retain immutable variants, and an atomic per-owner revision supports pagination. Profile observation reconciles its first snapshot and later revisions. Local validation admits remote economic facts.

The app uses Snapback identity, typed queries/mutations, access rules, observation and release deployment. Its existing SQLite engine supplies local-first behavior; it does not embed Snapback's separate replica runtime. Multipart payloads support large immutable facts without trusting client digests. Each account can retain 128 distinct multipart uploads, including incomplete uploads. Each has at most 640 parts of 8,192 characters. Retrying an existing key reuses its slot. Owners can discard unfinished uploads with discardIncompleteUpload. Verified uploads remain durable across updates. Before rolling out this quota, inventory existing upload counts per account on a copy of the deployment and size the limit against available disk and legitimate usage.

The session manager owns SecureStore persistence and expiration. Its SDK connection uses the supported bearer-token option, preventing SDK-managed rotation from replacing a token without saving it. Expired sessions require sign-in again; offline local use continues. Automatic session renewal is not implemented.

Snapback 4 itself has no MCP interface. The app's own MCP server, `services/mcp`, runs beside the backend as `flint-mcp.service` on loopback port 4413 and is routed by the `flint-mcp` Traefik router for `/mcp` and its OAuth discovery paths; see `services/mcp/README.md` and `ops/mcp/`. Jobs, presence and media features are not added without a product use. Never expose development doors.

`/matrix/traefik/config/provider.yml` is shared with other services on the host and with the Matrix playbook. Edit it by merging entries, never by copying an older backup over it: on 2026-11-02 the `habit-system-fullstack` router was found missing and the public backend returned 404 until it was restored.
