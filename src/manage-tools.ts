import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  bulkDeleteAlerts,
  bulkSetAlerts,
  deleteAlertHistory,
} from "./alerts-service.js";
import {
  MONITOR_PROTOCOLS,
  createMonitor,
  createQuietHours,
  createSystem,
  deleteMonitor,
  deleteQuietHours,
  deleteSmartDevice,
  deleteSystem,
  heartbeatTest,
  refreshSystemData,
  updateMonitor,
  updateQuietHours,
  updateSystem,
} from "./manage-service.js";
import { setEmails, testWebhook } from "./notifications.js";
import {
  alertName,
  dryRunField,
  guarded,
  minField,
  recordId,
  systemRef,
  valueField,
} from "./write-tools.js";

const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const WRITE_IDEMPOTENT = { ...WRITE, idempotentHint: true } as const;

const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const systemsList = z
  .array(systemRef)
  .min(1)
  .max(200)
  .optional()
  .describe("Systems (ids or exact names). Use this or all_systems.");

const allSystems = z
  .boolean()
  .default(false)
  .describe("Apply to every system this account can see.");

const monitorId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a network monitor id")
  .describe("Network monitor id as shown by list_network_monitors.");

const monitorFields = {
  name: z.string().max(100).optional().describe("Display name, unique per system."),
  target: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe("Host or IP (icmp, tcp, dns) or http(s):// URL (http)."),
  port: z.number().int().min(1).max(65535).optional().describe("TCP port (tcp only)."),
  interval: z.number().int().min(1).max(3600).optional().describe("Seconds between probes (default 30)."),
  server: z.string().max(260).optional().describe("DNS server to query (dns only); empty uses the system resolver."),
  skip_tls_verify: z.boolean().optional().describe("Accept invalid TLS certificates (http only)."),
  status_codes: z
    .string()
    .max(200)
    .optional()
    .describe('Accepted HTTP status codes and ranges, e.g. "200-299,401" (http only). Empty uses the default 2xx/3xx.'),
  ip_version: z
    .union([z.literal(0), z.literal(4), z.literal(6)])
    .optional()
    .describe("0 auto, 4 IPv4 only, 6 IPv6 only."),
  enabled: z.boolean().optional().describe("false pauses the monitor."),
};

const quietId = z
  .string()
  .regex(/^[a-z0-9]{15}$/, "must be a quiet hours id")
  .describe("Quiet hours id as shown by list_quiet_hours.");

const quietTime = z
  .string()
  .min(1)
  .max(40);

export function registerManageTools(server: McpServer): void {
  server.registerTool(
    "alert_bulk_set",
    {
      title: "Set Beszel Alert on Many Systems",
      description:
        "Create one alert type with the same threshold on several systems (or all) at once, like the 'all systems' switch in the Beszel UI. " +
        "Existing alerts of that type are kept unless overwrite is true.",
      inputSchema: z.object({
        name: alertName.describe("Alert type."),
        systems: systemsList,
        all_systems: allSystems,
        value: valueField.optional(),
        min: minField.optional(),
        overwrite: z.boolean().default(false).describe("Change existing alerts of this type to the new value/min."),
        dry_run: dryRunField,
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ name, systems, all_systems, value, min, overwrite, dry_run }) =>
      guarded([], (client) =>
        bulkSetAlerts(client, {
          name,
          systems,
          allSystems: all_systems,
          value,
          min,
          overwrite,
          dryRun: dry_run,
        }),
      ),
  );

  server.registerTool(
    "alert_bulk_delete",
    {
      title: "Delete Beszel Alert on Many Systems",
      description: "Delete the alerts of one type on several systems (or all) of the logged-in user.",
      inputSchema: z.object({
        name: alertName.describe("Alert type."),
        systems: systemsList,
        all_systems: allSystems,
        dry_run: dryRunField,
      }),
      annotations: DESTRUCTIVE,
    },
    ({ name, systems, all_systems, dry_run }) =>
      guarded([], (client) =>
        bulkDeleteAlerts(client, { name, systems, allSystems: all_systems, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "alert_history_delete",
    {
      title: "Delete Beszel Alert History",
      description:
        "Delete entries of the logged-in user's alert history: specific ids, or every resolved entry (optionally of one system). At most 500 per call.",
      inputSchema: z.object({
        ids: z.array(recordId).min(1).max(100).optional().describe("History ids from list_alert_history."),
        clear_resolved: z.boolean().default(false).describe("Delete all resolved entries."),
        system: systemRef.optional().describe("With clear_resolved: only entries of this system."),
        dry_run: dryRunField,
      }),
      annotations: DESTRUCTIVE,
    },
    ({ ids, clear_resolved, system, dry_run }) =>
      guarded([], (client) =>
        deleteAlertHistory(client, { ids, clearResolved: clear_resolved, system, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "webhook_test",
    {
      title: "Send Beszel Test Notification",
      description:
        "Send a test notification through Beszel to a Shoutrrr URL, or to a stored webhook given by its fingerprint (see get_notification_settings). " +
        "Results never contain the URL.",
      inputSchema: z.object({
        url: z.string().min(1).max(2048).optional().describe("Shoutrrr URL to test."),
        fingerprint: z
          .string()
          .regex(/^[0-9a-f]{6}$/, "must be a 6 digit webhook fingerprint")
          .optional()
          .describe("Fingerprint of a stored webhook."),
      }),
      annotations: WRITE,
    },
    ({ url, fingerprint }) =>
      guarded(url ? [url] : [], (client, addSecrets) =>
        testWebhook(client, { url, fingerprint }, addSecrets),
      ),
  );

  server.registerTool(
    "email_set",
    {
      title: "Set Beszel Notification E-mails",
      description:
        'Replace, extend or shrink the list of e-mail addresses that receive the logged-in user\'s alerts. mode "replace" ([] clears it), "add" or "remove". Other settings are kept.',
      inputSchema: z.object({
        mode: z.enum(["replace", "add", "remove"]),
        emails: z.array(z.string().min(3).max(320)).max(20),
        dry_run: dryRunField,
      }),
      annotations: DESTRUCTIVE,
    },
    ({ mode, emails, dry_run }) =>
      guarded([], (client) => setEmails(client, { mode, emails, dryRun: dry_run })),
  );

  server.registerTool(
    "system_create",
    {
      title: "Add Beszel System",
      description:
        "Add a system to Beszel for the logged-in user and register an agent token for it. " +
        "The result contains the KEY and TOKEN the agent needs; TOKEN is a secret. Not allowed for readonly users.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("Display name."),
        host: z.string().min(1).max(255).describe("Hostname or IP the hub uses to reach the agent (or a unix socket path)."),
        port: z.string().regex(/^\d{1,5}$/).default("45876").describe("Agent port (default 45876)."),
        dry_run: dryRunField,
      }),
      annotations: WRITE,
    },
    ({ name, host, port, dry_run }) =>
      guarded([], (client, addSecrets) =>
        createSystem(client, { name, host, port, dryRun: dry_run }, addSecrets),
      ),
  );

  server.registerTool(
    "system_update",
    {
      title: "Update Beszel System",
      description:
        "Rename a system, change the host/port the hub connects to, or pause/resume monitoring (paused: true/false). Not allowed for readonly users.",
      inputSchema: z.object({
        system: systemRef,
        name: z.string().min(1).max(100).optional(),
        host: z.string().min(1).max(255).optional(),
        port: z.string().regex(/^\d{1,5}$/).optional(),
        paused: z.boolean().optional().describe("true pauses the system, false resumes it."),
        dry_run: dryRunField,
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ system, name, host, port, paused, dry_run }) =>
      guarded([], (client) =>
        updateSystem(client, { system, name, host, port, paused, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "system_delete",
    {
      title: "Delete Beszel System",
      description:
        "Permanently delete a system with all its stats, containers, alerts and monitors. Use dry_run first. Not allowed for readonly users.",
      inputSchema: z.object({ system: systemRef, dry_run: dryRunField }),
      annotations: DESTRUCTIVE,
    },
    ({ system, dry_run }) => guarded([], (client) => deleteSystem(client, system, dry_run)),
  );

  server.registerTool(
    "smart_refresh",
    {
      title: "Refresh SMART Data",
      description: "Ask the agent of a system for fresh S.M.A.R.T. disk data now. Not allowed for readonly users.",
      inputSchema: z.object({ system: systemRef }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ system }) => guarded([], (client) => refreshSystemData(client, "smart", system)),
  );

  server.registerTool(
    "zfs_refresh",
    {
      title: "Refresh ZFS Data",
      description: "Ask the agent of a system for fresh ZFS pool details now. Not allowed for readonly users.",
      inputSchema: z.object({ system: systemRef }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ system }) => guarded([], (client) => refreshSystemData(client, "zfs", system)),
  );

  server.registerTool(
    "smart_device_delete",
    {
      title: "Delete SMART Device",
      description: "Remove a stale disk from a system's S.M.A.R.T. list (it comes back if the agent still reports it).",
      inputSchema: z.object({
        id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe("SMART device id from list_smart_devices."),
        dry_run: dryRunField,
      }),
      annotations: DESTRUCTIVE,
    },
    ({ id, dry_run }) => guarded([], (client) => deleteSmartDevice(client, id, dry_run)),
  );

  server.registerTool(
    "network_monitor_create",
    {
      title: "Create Network Monitor",
      description:
        "Create a network monitor that the agent of a system runs: icmp ping, tcp connect, http(s) request or dns lookup. Not allowed for readonly users.",
      inputSchema: z.object({
        system: systemRef,
        protocol: z.enum(MONITOR_PROTOCOLS),
        ...monitorFields,
        target: z
          .string()
          .min(1)
          .max(2048)
          .describe("Host or IP (icmp, tcp, dns) or http(s):// URL (http)."),
        dry_run: dryRunField,
      }),
      annotations: WRITE,
    },
    ({ system, protocol, dry_run, skip_tls_verify, status_codes, ip_version, ...rest }) =>
      guarded([], (client) =>
        createMonitor(
          client,
          system,
          {
            ...rest,
            protocol,
            skipTlsVerify: skip_tls_verify,
            statusCodes: status_codes,
            ipVersion: ip_version,
          },
          dry_run,
        ),
      ),
  );

  server.registerTool(
    "network_monitor_update",
    {
      title: "Update Network Monitor",
      description:
        "Change a network monitor (target, protocol, interval, name, ...), or pause/resume it with enabled. Not allowed for readonly users.",
      inputSchema: z.object({
        id: monitorId,
        protocol: z.enum(MONITOR_PROTOCOLS).optional(),
        ...monitorFields,
        dry_run: dryRunField,
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id, dry_run, skip_tls_verify, status_codes, ip_version, ...rest }) =>
      guarded([], (client) =>
        updateMonitor(
          client,
          id,
          {
            ...rest,
            skipTlsVerify: skip_tls_verify,
            statusCodes: status_codes,
            ipVersion: ip_version,
          },
          dry_run,
        ),
      ),
  );

  server.registerTool(
    "network_monitor_delete",
    {
      title: "Delete Network Monitor",
      description: "Permanently delete a network monitor and its history. Not allowed for readonly users.",
      inputSchema: z.object({ id: monitorId, dry_run: dryRunField }),
      annotations: DESTRUCTIVE,
    },
    ({ id, dry_run }) => guarded([], (client) => deleteMonitor(client, id, dry_run)),
  );

  server.registerTool(
    "quiet_hours_create",
    {
      title: "Create Beszel Quiet Hours",
      description:
        'Mute alert notifications of the logged-in user during a window. type "one-time": start and end are ISO 8601 date-times. ' +
        'type "daily": start and end are UTC times "HH:MM" (end before start wraps past midnight). Omit system for all systems.',
      inputSchema: z.object({
        type: z.enum(["one-time", "daily"]),
        start: quietTime,
        end: quietTime,
        system: systemRef.optional().describe("Only mute this system; omit for all systems."),
        dry_run: dryRunField,
      }),
      annotations: WRITE,
    },
    ({ type, start, end, system, dry_run }) =>
      guarded([], (client) => createQuietHours(client, { type, start, end, system }, dry_run)),
  );

  server.registerTool(
    "quiet_hours_update",
    {
      title: "Update Beszel Quiet Hours",
      description: "Change the type, times or system of a quiet hours window (same formats as quiet_hours_create).",
      inputSchema: z.object({
        id: quietId,
        type: z.enum(["one-time", "daily"]).optional(),
        start: quietTime.optional(),
        end: quietTime.optional(),
        system: systemRef.optional(),
        all_systems: z.boolean().optional().describe("true makes the window apply to all systems."),
        dry_run: dryRunField,
      }),
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id, type, start, end, system, all_systems, dry_run }) =>
      guarded([], (client) =>
        updateQuietHours(client, id, { type, start, end, system, allSystems: all_systems }, dry_run),
      ),
  );

  server.registerTool(
    "quiet_hours_delete",
    {
      title: "Delete Beszel Quiet Hours",
      description: "Delete a quiet hours window of the logged-in user.",
      inputSchema: z.object({ id: quietId, dry_run: dryRunField }),
      annotations: DESTRUCTIVE,
    },
    ({ id, dry_run }) => guarded([], (client) => deleteQuietHours(client, id, dry_run)),
  );

  server.registerTool(
    "heartbeat_test",
    {
      title: "Send Beszel Test Heartbeat",
      description: "Send one outbound heartbeat ping to the configured HEARTBEAT_URL now. Admin role only.",
      inputSchema: z.object({}),
      annotations: WRITE,
    },
    () => guarded([], (client) => heartbeatTest(client)),
  );
}
