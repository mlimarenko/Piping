# Changelog

## 1.0.4

### Fixed

- Build the Desktop packages on Linux, Windows and macOS with locked Rust
  dependencies. The Desktop lock now includes `url` required by
  `piping-contracts`.

### Installation and upgrades

No new database migrations since 1.0.3. Upgrading from 1.0.1 or 1.0.2 still
requires the [1.0.3 migration steps](https://github.com/mlimarenko/Piping/blob/1.0.4/apps/api/migrations/README.md).
From 1.0.3, update the application images and Desktop installers; the schema
is unchanged.

## 1.0.3

### Added

- Choose the availability metric for a host, role, site or tenant. In
  Connections, a server can show its exporter status while a router shows
  ping reachability. The indicator names the selected metric.
- Create and edit playbooks in the browser or connect a private Git project.
  Follow a branch or pin a commit, review the targets and revision before
  launch, and open the console from run history.
- Run playbooks with the bundled Ansible runner or select a named site
  runner for a private network. Site runners connect over outbound HTTPS.
- Preview Proxmox inventory reads and inspect the source bindings of a
  local record shared by multiple source domains.

### Fixed

- Switching to the map or opening a session no longer removes the workspace
  margins. Visible hosts retain their status while the inspector reloads
  a batch. Failed, missing and stale readings have distinct indicators.
- Connections loads the viewer alongside the session request. Prometheus
  HTTP service discovery reuses the encoded response across matching requests.
- Inventory counters no longer shift the header during refresh. Playbook
  file menus restore keyboard focus, and Desktop has updated session and log views.

### Installation and upgrades

**Database migration required.** From 1.0.1 or 1.0.2, apply the single new
[public migration](https://github.com/mlimarenko/Piping/blob/1.0.3/apps/api/migrations/README.md).
Take and verify an online backup before the
[Compose upgrade](https://github.com/mlimarenko/Piping/blob/1.0.3/README.md#release-with-database-migrations).
Use the installer only for fresh installations. Do not mix public and internal RC databases.

The shipped Compose configuration now sends error reports to Piping.Space
when telemetry is enabled. Set `PIPING_ERROR_REPORTING_ENABLED=false` to
disable error reports or supply your own `PIPING_ERROR_REPORTING_DSN`.

## 1.0.2

### Fixed

- Fixed Desktop builds with `--locked` by recording the Tauri app's
  `thiserror` 2.0.21 dependency in `Cargo.lock`.

### Downloads

- Piping Desktop: Linux x86_64 (AppImage), macOS arm64 and x86_64 (DMG),
  and Windows x86_64 (EXE).

### Installation and upgrades

There are no new database migrations or OpenAPI changes since
[1.0.1](https://github.com/mlimarenko/piping/releases/tag/1.0.1).
Use [Docker Compose to update an existing installation](https://github.com/mlimarenko/piping/blob/1.0.2/README.md#update).
The install script is for fresh installations only.

Upgrading from `1.0.0` still applies the single migration introduced in
`1.0.1`. Stop writers and verify a backup restore before upgrading; see the
[migration and recovery instructions](https://github.com/mlimarenko/piping/blob/1.0.2/README.md#release-with-database-migrations).
Do not use `down -v` or switch an internal RC database to public images.

## 1.0.1

### Added

- Topbar search groups accessible inventory, access-control, integration,
  automation and monitoring records with portal pages and settings. Results
  respect read permissions and do not search secret values.
- Save inventory filters and bookmarks, export selected or filtered records,
  and preview bulk changes and imports.
- Explore rack elevations, power capacity, circuit traces, physical topology,
  BGP sessions and DNS records. Configuration contexts support profiles and
  rendered templates.
- Review object activity, responsibilities, subscriptions and notifications.
  Remote inventory data sources show revision status.
- Connections support SSH jump hosts and OpenSSH options. VNC and RDP sessions
  offer display scaling and per-host quality settings. Playbook history records
  the launch source.
- Inventory synchronization and playbooks can run under service principals with
  explicit grants.
- Monitoring rules select profiles using inventory criteria, with host and target
  previews, zero-match confirmation and assignment lineage. External target
  groups and access profiles extend collector configuration.
- Explore dataflow topology with URL-backed views and inspect resolved endpoints.
  Zabbix integration includes metrics and host provisioning.
- Release backend images can send sanitized internal API error reports to a
  configured GlitchTip or Sentry HTTPS DSN. Without a DSN, no reports are sent.
  `PIPING_ERROR_REPORTING_ENABLED=false` disables reporting separately.

### Changed

- `GET /api/v1/search` adds grouped search to the OpenAPI contract. Regenerate
  typed clients from the release schema and review integrations before upgrading.
- The OpenAPI contract no longer lists
  `GET /api/v1/providers/{id}/registry/resources` or
  `GET /api/v1/providers/{id}/registry/resources/{resource_key}`. The provider
  `source-catalogue` endpoints have a different response contract and are not
  drop-in replacements.
- Connections targets and affected inventory lists use the JSON `ordering`
  query parameter instead of `sort` and `order`.
- Session creation and resumption return a `websocket_url` without `proxy.token`
  or `proxy.token_ttl_seconds`; the API owns the upstream proxy credential.
  Clients with exhaustive access-control enums should handle `SERVICE_PRINCIPAL`.

### Fixed

- NetBox synchronization reports run coverage and conflicts. An incomplete
  source snapshot does not establish that unobserved objects or selectors were
  deleted.

### Installation and upgrades

Existing installations are managed with Docker Compose; rerunning the fresh
installer is not an upgrade. Preserve the Compose project, profiles, ports,
configuration, secrets, certificates and volumes. Update only the application
services with images from one release; do not change the PostgreSQL provider or
major version as part of the application update.

Public upgrades from 1.0.0 keep the published SQLx history and apply one new
migration. Do not switch an installation using internal RC migrations to the
public image on the same database.

This release contains database migrations. Stop application services, ingress
and external writers; keep the previous image references and configuration;
and verify a database backup by restoring it into an isolated database on the
same PostgreSQL version. Follow the
[migration and recovery instructions](README.md#release-with-database-migrations)
before starting the updated application. Do not use `down -v`.

## 1.0.0

### Added

- Infrastructure inventory for devices, virtual machines, sites and IP addresses.
- Browser-based SSH, RDP and VNC sessions with role and policy controls.
- Ansible playbook execution against inventory targets, NetBox synchronization
  and Prometheus-compatible service discovery.
- Scoped MCP and API access, including explicitly permitted SSH actions with
  the configured infrastructure identity and audit log.
- A self-hosted installer and public container images.

### Installation and upgrades

The installer requires Linux/amd64 and Docker Compose. The initial self-signed
certificate needs browser trust. Preserve the installation's private `.env`
file and data: rerunning the installer cannot recover lost secrets and does not
automatically upgrade images. Explicit updates use the guarded backup and
migration flow. Existing plaintext FHRP keys require the documented preparation
and recovery procedure, not ordinary startup.
