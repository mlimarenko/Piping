<p align="center">
  <img src="./apps/web/public/favicon.svg" alt="Piping" width="88" height="88">
</p>

<h1 align="center">Piping</h1>
<p align="center">Find a host, check its health and open a session or run a playbook from the same self-hosted inventory.</p>

<p align="center">
  <a href="https://piping.space/demo"><strong>Try the demo</strong></a> ·
  <a href="#-quick-start">Install</a> ·
  <a href="#update">Upgrade</a> ·
  <a href="https://github.com/mlimarenko/Piping/releases/latest">Downloads</a> ·
  <a href="./CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <a href="https://github.com/mlimarenko/Piping/stargazers"><img src="https://img.shields.io/github/stars/mlimarenko/Piping?style=flat-square&amp;logo=github&amp;color=e3a008" alt="GitHub stars"></a>
  <a href="https://github.com/mlimarenko/Piping/releases"><img src="https://img.shields.io/github/v/release/mlimarenko/Piping?style=flat-square&amp;logo=github&amp;color=16855b" alt="Latest release"></a>
  <a href="https://hub.docker.com/r/pipingspace/piping-backend"><img src="https://img.shields.io/docker/pulls/pipingspace/piping-backend?style=flat-square&amp;logo=docker&amp;logoColor=white&amp;color=2496ed" alt="Docker pulls for pipingspace/piping-backend"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-source--available-7654c4?style=flat-square" alt="License: source-available"></a>
</p>

<p align="center">
  <a href="apps/ansible-runner/README.md"><img src="https://img.shields.io/badge/Ansible-playbooks-b84f2b?style=flat-square&amp;logo=ansible&amp;logoColor=white" alt="Ansible playbooks"></a>
  <a href="apps/api/docs/ssh-connections.md"><img src="https://img.shields.io/badge/Sessions-SSH%20%7C%20RDP%20%7C%20VNC-087f8c?style=flat-square&amp;logo=gnubash&amp;logoColor=white" alt="SSH, RDP and VNC sessions"></a>
  <a href="apps/api/docs/inventory-transfer.md"><img src="https://img.shields.io/badge/NetBox-import%20%26%20sync-3178c6?style=flat-square" alt="NetBox import and sync"></a>
  <a href="apps/api/docs/monitoring.md"><img src="https://img.shields.io/badge/Monitoring-Prometheus%20%7C%20Zabbix-e6522c?style=flat-square&amp;logo=prometheus&amp;logoColor=white" alt="Prometheus and Zabbix monitoring"></a>
  <a href="#-what-you-get"><img src="https://img.shields.io/badge/MCP-REST%20%26%20tools-7050ac?style=flat-square&amp;logo=modelcontextprotocol&amp;logoColor=white" alt="REST and MCP"></a>
</p>

<p align="center"><a href="https://piping.space">Product tour in Russian</a> · The interactive demo uses synthetic inventory and simulated sessions.</p>

## ✨ Why Piping

- See every device, virtual machine, site and IP address in one inventory, with global search across the records, portal pages and settings you can access.
- Apply configuration contexts by inventory scope and tag instead of repeating per-host data.
- Move between tree, card, table and map views without losing the host inspector.
- Choose what “available” means per role: a successful exporter scrape for a server, for example, or a ping reply for a router.
- Open SSH, RDP and VNC sessions in the browser under role and policy controls, through jump hosts when the route needs them.
- Run Ansible playbooks against inventory targets from the same place.
- Bring data in from NetBox, publish Prometheus-compatible service discovery, and automate through MCP or the API with scoped tokens.

## 🚀 Quick start

On Linux amd64 with Bash, Docker Engine 28 or newer, Docker Compose v2, OpenSSL and Python 3.12+:

```sh
curl -fsSL https://raw.githubusercontent.com/mlimarenko/Piping/1.0.4/install.sh | bash
```

Open **https://localhost**. The installer creates the stack in `~/piping` and prints the location of the administrator password. The initial certificate is self-signed.

`./install.sh --help` lists `--install-dir`, hostname, bind and resource options. Published ports bind to all interfaces by default; use `--postgres-bind 127.0.0.1` and `--redis-bind 127.0.0.1` if only local clients should reach them. Bootstrap requires the local Docker socket and root or passwordless sudo for the two private runner directories.

The installer only creates fresh installations. Keep `.env`, the TLS pair and the database volumes; an existing stack is managed with Compose.

## 🧩 What you get

| Area | Capability |
| --- | --- |
| **Inventory** | Devices, virtual machines, sites, IP addresses and tags, with search across accessible records. |
| **Connections** | Tree, card, table and map views over connection targets, with a shared inspector. |
| **Sessions** | Browser SSH, RDP and VNC with roles, policies, jump hosts and OpenSSH settings. |
| **Monitoring** | Assign metric sets to tenants, sites, roles or individual hosts. Distinguish a failed check from a missing or expired reading. |
| **Automation** | Edit playbooks or import a private Git repository, follow a branch or pin a revision, and run manually or on a schedule. |
| **Discovery** | NetBox imports and synchronization, plus Prometheus-compatible HTTP service discovery. |
| **API and MCP** | Scoped tokens, MCP access, and audited SSH actions using the configured infrastructure identity. |

<a id="update"></a>

## 🔄 Update

**Upgrading from 1.0.1 or 1.0.2?** Read the
[migration notes](apps/api/migrations/README.md) and follow the
[database upgrade procedure](#release-with-database-migrations), not the image-only steps.
Version 1.0.4 has no new schema changes since 1.0.3.

Run these commands in the installation directory. Keep the project name, profiles, ports, `.env` secrets, TLS pair and volumes, and keep the stack's `-f`, `-p`, `--env-file` and `--profile` flags. Fresh installs set `COMPOSE_PROFILES=edge`; if an older installer enabled nginx without saving that setting, pass `--profile edge` to every Compose command.

**Do not use `down -v`** or change the PostgreSQL provider or major version as part of an
application update. **Do not rerun `install.sh`** against the existing installation.

Set `SITE_URL` to the address users open: `https://<host>[:<port>]` when nginx is installed,
otherwise the frontend's published `http://...` address. Set `PIPING_BACKEND_IMAGE`,
`PIPING_FRONTEND_IMAGE` and `PIPING_ANSIBLE_RUNNER_IMAGE` to images from **one release**:

- **Public:** the `docker.io/pipingspace/piping-backend`, `piping-frontend` and
  `piping-ansible-runner` repository digests from `piping-public-release.json`.
- **RC:** log in to the private GitLab Registry and use the three `release/` repository digest
  references from that pipeline's `.ci/release/release.json`.

For an image-only update, keep the installed `compose.yaml`. To adopt the bundled runner setup
on a stack that has no `ansible-callback` service, take `compose.yaml` from the installation
archive for the new release and reapply local Compose overrides before starting the new images.
Keep explicit execution environment, job network and callback settings; remove an old empty
`PIPING_ANSIBLE_JOB_NETWORK` entry to opt in to the packaged job network. If the optional
`proxy` service from the backend image is running, include it with the application services when pulling, stopping and starting them. `--no-deps` keeps PostgreSQL, Redis and nginx untouched.
On an existing host with a previously provisioned job network managed by systemd and nftables, resolve that host configuration before Compose recreates the runner; Piping no longer installs or maintains those rules. This sequence is for releases that do not change the database schema.

```sh
docker compose pull backend frontend ansible-runner ansible-callback-pki ansible-callback &&
docker compose run --rm --no-deps --pull never ansible-callback-pki &&
docker compose up -d --no-build --pull never --no-deps --wait \
  backend frontend ansible-callback ansible-runner
```

For an older Compose file, omit the two callback services and the `ansible-callback-pki` command.

After the chain succeeds, check readiness through the site:

```sh
curl -fsS --cacert docker/nginx/ssl/fullchain.pem "$SITE_URL/api/v1/ready"
```

Use `--cacert` for the installer's self-signed certificate; omit it for a trusted certificate
chain or direct HTTP.

<details>
<summary>Host without registry access</summary>

On a machine with registry access, pull the three verified release references and record their
local IDs with `docker image inspect --format '{{.Id}}'`. For each digest reference `$ref`, tag
that image in the same repository with the release version:
`docker image tag "$ref" "${ref%@*}:$version"`. Save the three full `repository:version` names
with `docker save -o piping-images.tar` and copy the archive to the installation host; saving only IDs or untagged digests can drop the repository names.

Run `docker load -i piping-images.tar` there. Inspect each original `repository@sha256:…`
reference and compare its local ID with the one recorded before export. Keep the release digest
references in Compose when all three resolve. An image ID is not a manifest digest: the bundled
execution environment needs the runner by its manifest reference. If that reference is
unavailable, obtain it from an approved registry or set `PIPING_ANSIBLE_RUNNER_REPLICAS=0`
before starting with the verified local image IDs. Load the Compose callback image too if it is
not already present.

</details>

<a id="release-with-database-migrations"></a>

<details>
<summary>Release with database migrations</summary>

Pull or load the images first. While the application is running, take a private
`pg_dump -Fc` and verify it with `pg_restore --exit-on-error` in a separate,
isolated database on the same PostgreSQL version. Keep the previous image refs
and configuration with the backup. Account for writes since the snapshot before
restoring it.

For the migration itself, drain active sessions and jobs. Stop nginx if installed,
external writers, `backend`, `frontend`, `ansible-runner` and any running `proxy`.
Leave PostgreSQL and Redis running with their existing images and volumes.
On older stacks without the callback services, omit the `ansible-callback-pki`
command and `ansible-callback` service below.

```sh
docker compose run --rm --no-deps --pull never \
  -e PIPING_START_MODE=migrate backend &&
docker compose run --rm --no-deps --pull never ansible-callback-pki &&
docker compose up -d --no-build --pull never --no-deps --wait \
  backend frontend ansible-callback ansible-runner
```

Only after the chain succeeds, restart the existing ingress (`docker compose start --wait nginx`
if you stopped nginx). Check readiness before restarting external writers. If a migration fails,
leave writers stopped: do not edit `_sqlx_migrations`, retry blindly, or point the old backend at
the changed database. Restore the verified backup with the matching previous release, or repair
forward. Pre-1.0 ledgers require the
[separate SQLx transition](apps/api/migrations/README.md#existing-installations-explicit-offline-transition).
Finish any previously interrupted update with the release that started it.

</details>

## 🧰 Operations

<details>
<summary>Job execution network</summary>

A fresh Compose installation creates a private internal `<project>-jobs` network.
Jobs have no Internet, host gateway or control-plane route. The only
control-plane service on that network is `ansible-callback`, an HTTPS listener
for the scoped job API: run-group events, console and completion batches,
collected facts, discovery reports and the documented run-bound firewall-policy
read. The backend uses `https://ansible-callback:8443` by default. The supervisor
and every job trust a combined bundle: the runner image's public roots plus the
stack's private CA, so existing HTTPS connections keep their public trust. The
callback server key never enters a job sandbox.

A target is reachable only when it is attached to the packaged job network. The
`ssh-target` development profile is the reference attachment. A healthy
`ansible-runner` container proves the supervisor is ready; it does not make a
target routable. The callback health check validates the generated TLS
configuration only, while the supervisor's pre-dispatch HTTPS probe proves the
callback is reachable. Use the target's address on the job network, not a LAN
address.

Set `PIPING_ANSIBLE_JOB_NETWORK` to an existing network to keep it
operator-managed. The runner then uses that network, and
`PIPING_PLAYBOOK_RUNTIME__SELF_CALLBACK_BASE_URL` must name a trusted HTTPS
callback reachable from it. An install file created before this network existed
has an empty value, which keeps jobs disconnected; set it to `<project>-jobs`
(or remove the line) to use the packaged network. The stock
`PIPING_SANDBOX_CA_BUNDLE` already contains the runner image's public roots plus
the callback CA; if you override it, keep both sets of roots and mount the bundle
into the runner. Never use the Compose control-plane network for jobs, and never
point jobs at the Docker socket. Set `PIPING_ANSIBLE_RUNNER_REPLICAS=0` (or pass
`--runner-replicas 0` on a fresh install) to disable the local runner; a value
above one is rejected.

The bundled execution environment is managed by the installation. Use a
separate environment for a custom image; explicit default and job choices
continue to take precedence.

Before the callback certificate expires, wait for in-flight jobs to finish.
Stop and remove the `ansible-runner`, `ansible-callback` and
`ansible-callback-pki` containers, remove only the project's
`ansible_callback_pki` and `ansible_callback_ca` volumes, then run
`docker compose up -d --wait ansible-callback ansible-runner`.

If an existing host uses a previously provisioned job network with systemd and
nftables rules, resolve that host configuration before letting Compose recreate
the runner. Piping no longer installs or maintains those rules.

</details>

<details>
<summary>Offline map archive</summary>

The frontend normally serves its shipped archive at `/maps/world.pmtiles`.
Use a vector PMTiles archive with Protomaps Basemap v4 layers compatible with the
bundled style, and preserve its attribution.
To use an instance-owned archive, back up the installation's `compose.yaml`
and add this bind under `services.frontend.volumes`, using an absolute path to
the archive on the Docker host:

```yaml
- type: bind
  source: /absolute/path/to/world.pmtiles
  target: /usr/share/nginx/html/maps/world.pmtiles
  read_only: true
  bind:
    create_host_path: false
```

The source must exist as a regular file readable by frontend UID 101. Verify its
expected SHA-256 before use. `create_host_path: false` makes a missing source
fail container creation instead of falling back to the image asset. Keep the
archive and base Compose configuration in place across frontend image updates.
For replacement, stage and verify a file on the same filesystem, atomically
rename it into place, then explicitly recreate the frontend: an existing bind
retains the previous inode. Verify the served archive after recreation. To roll
back the first adoption, restore the original Compose configuration and retained
frontend image, then recreate the frontend. Do not change the configuration or
archive while an update is in progress.

Legacy plaintext FHRP keys require the explicit
[offline conversion](apps/api/migrations/README.md#legacy-fhrp-auth-keys), not an
ordinary backup or startup.

</details>

<details>
<summary>Diagnostics</summary>

- **Telemetry** goes to `https://otel.piping.space` by default: server traces,
  metrics and logs, plus anonymous UI metrics. Disable it with
  `PIPING_TELEMETRY_ENABLED=false` or set `OTEL_EXPORTER_OTLP_ENDPOINT` to use
  your own collector. A saved browser opt-out still applies.
- **Error reports** use the Piping.Space GlitchTip endpoint in the shipped
  Compose file and follow `PIPING_TELEMETRY_ENABLED` by default. To turn off
  error reports alone, set `PIPING_ERROR_REPORTING_ENABLED=false`. To receive
  sanitized internal API errors yourself, set `PIPING_ERROR_REPORTING_DSN`
  to your own GlitchTip or Sentry HTTPS DSN.

Set these in `.env` and recreate `backend` (and `proxy` for telemetry, if used).
For older Compose files, copy the two error-reporting entries from
`backend.environment` in [compose.yaml](compose.yaml) to keep the same defaults.
Reload open browser tabs for UI telemetry changes.

</details>

## 📚 Documentation

| Document | Contents |
| --- | --- |
| [Contributing](CONTRIBUTING.md) | Local setup, checks, CLA and review |
| [Configuration contexts](apps/api/docs/config-contexts.md) | Scope and tag based context data |
| [SSH connections](apps/api/docs/ssh-connections.md) | Jump hosts, OpenSSH settings, TCP forwarding |
| [Inventory transfer](apps/api/docs/inventory-transfer.md) | NetBox snapshot export and guarded import |
| [Monitoring](apps/api/docs/monitoring.md#availability-in-connections) | Select availability metrics and assign them by scope |
| [Playbook catalog](apps/api/docs/playbook-catalog.md) | Job configuration, revisions, schedules and run history |
| [Ansible runner](apps/ansible-runner/README.md) | Runner boundary, job network, outbound enrollment |
| [Desktop client](apps/desktop/README.md) | Tauri shell for Windows, macOS and Linux |

## 🛠 Development

Backend: `make -C apps/api run`. Frontend: `cd apps/web && pnpm install --frozen-lockfile && pnpm dev`.
Run `make check` for the combined local gate; `make install-hooks` installs the repository hooks.

## 📄 License

Piping is source-available under the [Piping Source-Available License v1.0](LICENSE): free for
personal, internal, non-commercial and self-hosted production use up to 10 active users per
deployed instance. More requires a paid commercial subscription. Contributions are covered by
the [CLA](CLA.md).
