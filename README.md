# Beszel MCP Server

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Beszel](https://github.com/henrygd/beszel) system/container monitoring tool.

> **This is a fork of [weeebdev/beszel-mcp](https://github.com/weeebdev/beszel-mcp)** (MIT). It covers nearly the whole Beszel hub API: every PocketBase collection a user can read (systems, stats, containers, systemd, S.M.A.R.T., ZFS, Proxmox, network monitors, quiet hours, alerts) and Beszel's own `/api/beszel/*` endpoints (live container/systemd logs and details, package updates, test notifications, bulk alerts, heartbeat), with write tools for alerts, notifications, quiet hours, network monitors and systems. It is not published to npm; run it from this Git repository (see [Installation](#installation)).

Built on the same PocketBase API used by the [Beszel Raycast extension](https://github.com/raycast/extensions/tree/master/extensions/beszel-extension) and inspired by [Red5d/beszel-mcp](https://github.com/Red5d/beszel-mcp).

## Tools

| Tool | Kind | Description |
|------|------|-------------|
| `list_systems` | read | List systems with status and current usage, decoded into readable fields |
| `get_system` | read | One system (by id or name) with its hardware/OS details |
| `list_system_details` | read | Hostname, OS, kernel, CPU, cores, memory of systems |
| `list_containers` | read | List monitored containers |
| `get_container_info` | read | Live `docker inspect`-style details of a container (from the agent) |
| `get_container_logs` | read | Recent logs of a container (from the agent) |
| `list_systemd_services` | read | Monitored systemd services and their state |
| `get_systemd_service` | read | Live properties of a systemd service (from the agent) |
| `get_systemd_logs` | read | Recent journal lines of a systemd service (from the agent) |
| `get_package_updates` | read | Pending OS package updates of a system (from the agent) |
| `list_smart_devices` | read | Disks with S.M.A.R.T. data |
| `list_zfs_pools` | read | ZFS pools, health, scrub, vdevs, datasets |
| `list_proxmox_guests` | read | Proxmox VE VMs and LXC containers |
| `get_proxmox_guest` | read | Live config/status of one Proxmox guest |
| `list_network_monitors` | read | Network monitors (icmp/tcp/http/dns) with latest results and cert info |
| `query_system_stats` | read | CPU, memory, disk, network, temperature, GPU and load time series of a system |
| `query_container_stats` | read | CPU, memory and network time series of a system's containers (optionally one container) |
| `query_network_monitor_stats` | read | Probe count, success and response time series of network monitors |
| `query_proxmox_stats` | read | Proxmox guest usage time series |
| `list_alerts` | read | List configured alerts |
| `list_alert_history` | read | List triggered alert history |
| `list_quiet_hours` | read | Quiet hours windows that mute notifications |
| `get_notification_settings` | read | Notification e-mails, webhooks (as fingerprints) and other user settings |
| `get_hub_info` | read | Hub version, public key (agent `KEY`) and available update |
| `get_heartbeat_status` | read | Outbound heartbeat configuration (admin) |
| `alert_create` | **write** | Create one alert (type, threshold, duration) on one system |
| `alert_update` | **write** | Change the threshold and/or duration of an existing alert |
| `alert_delete` | **write, destructive** | Delete one alert |
| `alert_bulk_set` | **write** | Create (or overwrite) one alert type on several or all systems |
| `alert_bulk_delete` | **write, destructive** | Delete one alert type on several or all systems |
| `alert_history_delete` | **write, destructive** | Delete alert history entries (by id, or all resolved ones) |
| `webhook_set` | **write, destructive** | Replace, extend or shrink the notification webhooks of the user |
| `webhook_test` | **write** | Send a test notification to a URL or a stored webhook (by fingerprint) |
| `email_set` | **write, destructive** | Replace, extend or shrink the notification e-mail addresses |
| `quiet_hours_create` | **write** | Mute notifications once or daily, for one or all systems |
| `quiet_hours_update` | **write** | Change a quiet hours window |
| `quiet_hours_delete` | **write, destructive** | Delete a quiet hours window |
| `network_monitor_create` | **write** | Add an icmp/tcp/http/dns monitor run by a system's agent |
| `network_monitor_update` | **write** | Change, pause or resume a network monitor |
| `network_monitor_delete` | **write, destructive** | Delete a network monitor |
| `system_create` | **write** | Add a system and get the `KEY`/`TOKEN` for its agent |
| `system_update` | **write** | Rename, change host/port, or pause/resume a system |
| `system_delete` | **write, destructive** | Delete a system and all its data |
| `smart_refresh` | **write** | Fetch fresh S.M.A.R.T. data from the agent now |
| `zfs_refresh` | **write** | Fetch fresh ZFS data from the agent now |
| `smart_device_delete` | **write, destructive** | Remove a stale disk from the S.M.A.R.T. list |
| `heartbeat_test` | **write** | Send one outbound heartbeat now (admin) |

All list tools support PocketBase `filter`, `sort`, and pagination; the newer ones also take `system` (id or exact name). Stats tools take `type` (`1m`, `10m`, `20m`, `120m`, `480m`) to pick one resolution.

Systems and stats come back **decoded and compact** by default: Beszel stores them with short keys (`dp`, `mp`, `b`, ...), deprecated duplicates and per-core/per-interface detail, which is slow for a model to read. `list_systems`, `query_system_stats` and `query_container_stats` return readable fields such as `disk_percent` or `net_recv_mb_per_s`; pass `detail: "raw"` for the records exactly as stored. Stats default to the `1m` resolution and 60 records (the last hour). Results are minified JSON.

Tools marked "from the agent" ask the agent live through the hub, so the system must be up. Some need a role: `readonly` accounts cannot create/change systems, network monitors or refresh SMART/ZFS data, and the heartbeat tools need `admin`. Beszel enforces this; the tools report its 403.

Not covered on purpose: creating API keys and universal agent tokens (they mint long-lived credentials), `config-yaml` (exports every system), first-user setup and the agent WebSocket.

The write tools are annotated `readOnlyHint: false` (and `destructiveHint: true` for `alert_delete` and `webhook_set`), so a gateway such as MCPortal can lock them behind an approval.

### Write tools

The alert, notification and quiet hours tools act only on the **logged-in user's own** records. The user id is taken from the login, never from tool arguments, and Beszel's PocketBase rules enforce the same thing on the server. Every write tool accepts `dry_run: true` to validate and resolve everything and report what *would* happen without changing anything.

#### `alert_create`

| Argument | Description |
|----------|-------------|
| `system` | System id (15 characters) or exact name. A name matching several systems is rejected with the candidate ids, never guessed. |
| `name` | Alert type, one of the values below. |
| `value` | Threshold (required for types that have one, rejected for the others). |
| `min` | Minutes the condition must hold (1-60, default 10 like the Beszel UI). |
| `dry_run` | Optional. |

An alert of the same user, system and type that already exists is **not** overwritten: the tool fails and points to `alert_update` (Beszel has a unique index on user + system + type; the tool checks first and also handles a concurrent duplicate).

| `name` | Fires when | `value` | `min` |
|--------|-----------|---------|-------|
| `Status` | system goes down | none | minutes down |
| `CPU`, `CPUIOWait`, `CPUSteal`, `Memory`, `Disk`, `Inodes`, `GPU` | usage above value | percent, > 0 and <= 100 | minutes |
| `Battery` | charge **below** value | percent, > 0 and <= 100 | minutes |
| `Bandwidth` | up + down above value | MB/s, > 0 and <= 5120 | minutes |
| `Temperature` | any sensor above value | degrees C, > 0 and <= 200 | minutes |
| `LoadAvg1`, `LoadAvg5`, `LoadAvg15` | load average above value | 0.1 to 1000 | minutes |
| `ContainerHealth` | a container is unhealthy | none | minutes |
| `SystemdFailed` | a systemd service failed | none | none |
| `Reboot` | the system restarts | none | none |
| `NetworkMonitorLoss` | monitor packet loss above value | percent, 0 to 99.9 | none |
| `NetworkMonitorCert` | HTTPS certificate expires within value | whole days, 1 to 365 | none |

(Types, units and ranges follow Beszel's `alerts` collection and `internal/alerts/` code; see the comments in `src/alert-types.ts`.)

#### `alert_update`

Identify the alert by `id` (from `list_alerts`) **or** by `system` + `name`. Pass `value` and/or `min`; only fields that actually change are sent. System and type cannot be changed (delete and create instead).

#### `alert_delete`

Identify the alert by `id` **or** by `system` + `name`. The result names what was deleted (type, system, threshold). Use `dry_run: true` first to see it.

#### `webhook_set`

Beszel stores the notification targets of a user in the `user_settings` collection (`settings.webhooks`, a list of [Shoutrrr](https://github.com/nicholas-fedor/shoutrrr) URLs). The tool only touches that list and keeps every other setting.

| Argument | Description |
|----------|-------------|
| `mode` | `replace` (set the list, `[]` clears it), `add` (append, no duplicates) or `remove` |
| `urls` | URLs for `replace`/`add`; for `remove` each entry is a full stored URL or the 6 digit fingerprint shown in earlier results |
| `dry_run` | Optional. |

Shoutrrr URLs look like `ntfy://host/topic` or `generic+https://host/path`. Plain `http(s)://` URLs are rejected because Beszel cannot send to them.

**Allowed schemes** (the part before `://`, case-insensitive; `replace` and `add` check it, also with `dry_run`, and any other scheme, such as `file:`, `javascript:`, `data:`, `ftp:`, `ssh:` or an unknown one, is refused without echoing the URL): the 32 Shoutrrr services of Beszel v0.21.2 and current main (Shoutrrr v0.23 to v0.26, whose service maps are identical) `bark`, `discord`, `generic`, `gotify`, `googlechat`, `hangouts`, `homeassistant`, `ifttt`, `join`, `lark`, `matrix`, `mattermost`, `mqtt`, `mqtts`, `notifiarr`, `ntfy`, `opsgenie`, `pagerduty`, `pushbullet`, `pushover`, `rocketchat`, `signal`, `signalgrid`, `slack`, `smtp`, `teams`, `telegram`, `twilio`, `wecom`, `xmpp`, `xmpps`, `zulip`, plus the custom forms `generic+https`, `generic+http`, `notifiarr+https` and `notifiarr+http`. `generic+http` stays allowed because Beszel accepts it; the alert text then travels without TLS. `logger` is left out on purpose: Beszel never sets a Shoutrrr logger, so `logger://` would write into the void. `remove` does not check the scheme, so an old entry with another scheme can still be removed. The list mirrors Shoutrrr's service map (`pkg/router/servicemap.go`); a Beszel update that adds a service needs an entry in `ALLOWED_WEBHOOK_SCHEMES` (`src/webhooks.ts`).

**Secrets:** webhook URLs usually contain tokens. Results and error messages never contain a URL, only its scheme and a fingerprint (first 6 hex digits of its SHA-256). The same goes for the account password and session token in error messages.

**Delivery limit:** Beszel lets only users with the `admin` role send to internal (LAN) addresses and to services without custom connection support (`internal/alerts/notification_client.go`). For `user` and `readonly` accounts a webhook to a LAN host is saved but fails at delivery time.

### Safety behaviour

- **Fail closed:** the tools need `BESZEL_EMAIL` and `BESZEL_PASSWORD` (or `BESZEL_TOKEN`); without them they return an error before any request.
- **One login:** the session is reused for 30 minutes (and renewed on a 401), so a burst of tool calls does not hit Beszel's limit of 10 logins per minute.
- **Strict input:** alert types are an enum; threshold and duration are range-checked per type before any network call; fields a type ignores are rejected instead of silently dropped.
- **No raw dumps:** Beszel/PocketBase errors (400, 401, 403, 404, 429, ...) are turned into short messages; response bodies are not passed through.
- **Only own records:** nothing in the tools tries to reach another user's alerts or settings.

## Configuration

Set these environment variables:

| Variable | Required | Description |
|----------|----------|-------------|
| `BESZEL_URL` | Yes | Beszel/PocketBase URL (e.g. `http://localhost:8090`) |
| `BESZEL_EMAIL` | Yes, unless `BESZEL_TOKEN` is set | Beszel user email |
| `BESZEL_PASSWORD` | Yes, unless `BESZEL_TOKEN` is set | Beszel user password |
| `BESZEL_TOKEN` | Optional | A Beszel API key (created in the Beszel web UI), used instead of email/password |

### Required Beszel role

The alert, notification and quiet hours tools use Beszel's own collection rules, which (checked against Beszel `main`, 2026-12-19) let **every authenticated role, including `readonly`**, manage their own alerts, quiet hours and `user_settings` on systems they can access. A `readonly` account is enough for those and for every read tool; managing systems and network monitors needs `user` or `admin`. Alerts are **per user**: they notify the webhooks and e-mail address of the account that created them, and are invisible to other accounts. The account must be assigned to the systems it should alert on (or Beszel must run with `SHARE_ALL_SYSTEMS=true`).

## Installation

The server is not on npm. It runs straight from this repository:

```bash
npx -y github:pawfox/beszel-mcp
# pin a commit or tag for reproducible setups:
npx -y github:pawfox/beszel-mcp#<sha-or-tag>
```

The compiled `dist/` is committed, so no build step runs on install (CI checks that it is up to date). The start command npx runs is `node dist/index.js`, over stdio.

If your client starts servers without access to `git` or your SSH keys (some desktop apps do), install from the tarball instead, which needs neither:

```bash
npx -y https://github.com/pawfox/beszel-mcp/archive/refs/heads/main.tar.gz
```

### Cursor / Claude Desktop / MCP gateways

```json
{
  "mcpServers": {
    "beszel": {
      "command": "npx",
      "args": ["-y", "github:pawfox/beszel-mcp#<sha-or-tag>"],
      "env": {
        "BESZEL_URL": "http://localhost:8090",
        "BESZEL_EMAIL": "your-email@example.com",
        "BESZEL_PASSWORD": "your-password"
      }
    }
  }
}
```

### Contributing / local development

```bash
npm install
npm run build        # compiles src/ to dist/ -- commit the result
npm run typecheck
npm test             # builds, then runs vitest against a fake Beszel server
npm run dev          # run from source with tsx
npm run inspect      # MCP Inspector
```

The tests start an in-process fake of Beszel's PocketBase API (`test/fake-beszel.ts`) that mimics the relevant collection rules, so no real Beszel is needed and none is ever written to.

### MCP Inspector

```bash
npm run inspect
```

## PocketBase filter examples

```
name ~ 'server'
status = 'up'
created >= '2024-01-01' && created <= '2024-12-31'
(cpu > 80 || memory > 90) && status = 'active'
```

## License

MIT. Original work (c) beszel-mcp contributors ([weeebdev/beszel-mcp](https://github.com/weeebdev/beszel-mcp)); write tools (c) WackEarl. See `LICENSE`.
