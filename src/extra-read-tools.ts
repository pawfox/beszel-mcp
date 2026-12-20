import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { resolveSystem } from "./alerts-service.js";
import { decodeSystem, slimRecord } from "./decode.js";
import { ToolError } from "./errors.js";
import { heartbeatStatus } from "./manage-service.js";
import { getNotificationSettings } from "./notifications.js";
import type { BeszelWriteClient, RecordData } from "./write-client.js";
import { guarded, systemRef } from "./write-tools.js";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const STATS_TYPES = ["1m", "10m", "20m", "120m", "480m"] as const;

export const statsType = z
  .enum(STATS_TYPES)
  .describe(
    "Resolution of the stored records: 1m (last hour), 10m (last 12 hours), 20m (last day), 120m (last week), 480m (last 30 days).",
  );

const listFields = {
  system: systemRef.optional().describe("Only records of this system (id or exact name)."),
  page: z.number().int().min(1).default(1).describe("Page number (default: 1)"),
  per_page: z.number().int().min(1).max(500).default(50).describe("Results per page (default: 50)"),
  filter: z
    .string()
    .max(2000)
    .optional()
    .describe("Extra PocketBase filter, combined with system using &&."),
  sort: z.string().max(200).optional().describe('Sort order, e.g. "-updated" or "name".'),
};

const timeFields = {
  start_time: z.string().optional().describe("Start time, ISO 8601 (e.g. 2026-01-01T00:00:00Z)"),
  end_time: z.string().optional().describe("End time, ISO 8601"),
};

function parseTime(value: string | undefined, field: string): Date | undefined {
  if (value === undefined) {
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ToolError(`${field} must be an ISO 8601 date-time.`);
  }
  return date;
}

export function pocketBaseDate(date: Date): string {
  return date.toISOString().replace("T", " ");
}

function combine(...parts: (string | undefined)[]): string | undefined {
  const used = parts.filter((p): p is string => typeof p === "string" && p.trim() !== "");
  if (used.length === 0) {
    return undefined;
  }
  return used.length === 1 ? used[0] : used.map((p) => `(${p})`).join(" && ");
}

async function systemClause(
  client: BeszelWriteClient,
  ref: string | undefined,
): Promise<string | undefined> {
  if (ref === undefined) {
    return undefined;
  }
  const system = await resolveSystem(client, ref);
  return `system='${system.id}'`;
}

function registerCollectionList(
  server: McpServer,
  name: string,
  collection: string,
  title: string,
  description: string,
  defaultSort?: string,
): void {
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema: z.object(listFields),
      annotations: READ_ONLY,
    },
    ({ system, page, per_page, filter, sort }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const result = await client.list(
          collection,
          {
            filter: combine(await systemClause(client, system), filter),
            sort: sort ?? defaultSort,
            page,
            perPage: per_page,
          },
          `list ${collection}`,
        );
        return result as unknown as Record<string, unknown>;
      }),
  );
}

const CONTAINER_ID = /^[a-fA-F0-9]{12,64}$/;

async function resolveContainer(
  client: BeszelWriteClient,
  container: string,
  system: string | undefined,
): Promise<{ systemId: string; containerId: string; name: unknown }> {
  const systemId = system !== undefined ? (await resolveSystem(client, system)).id : undefined;
  if (CONTAINER_ID.test(container)) {
    const shortId = container.slice(0, 12).toLowerCase();
    const found = await client.list(
      "containers",
      { filter: combine(`id='${shortId}'`, systemId ? `system='${systemId}'` : undefined), perPage: 2 },
      "look up the container",
    );
    const hit = found.items[0];
    if (hit && typeof hit.system === "string") {
      return { systemId: hit.system, containerId: container, name: hit.name };
    }
  }
  const matches: RecordData[] = [];
  for (let page = 1; page <= 10; page++) {
    const result = await client.list(
      "containers",
      { filter: systemId ? `system='${systemId}'` : undefined, fields: "id,system,name", page, perPage: 500 },
      "look up the container",
    );
    matches.push(...result.items.filter((c) => c.name === container));
    if (page >= result.totalPages) {
      break;
    }
  }
  if (matches.length === 1) {
    const hit = matches[0] as RecordData;
    return { systemId: String(hit.system), containerId: String(hit.id), name: hit.name };
  }
  if (matches.length > 1) {
    throw new ToolError(
      `Container name "${container.slice(0, 60)}" exists on ${matches.length} systems; pass system as well.`,
    );
  }
  throw new ToolError(
    `No container "${container.slice(0, 60)}" found. Use list_containers to see container ids and names.`,
  );
}

async function resolveService(
  client: BeszelWriteClient,
  system: string,
  service: string,
): Promise<{ systemId: string; service: string }> {
  const resolved = await resolveSystem(client, system);
  const wanted = service.endsWith(".service") ? service : `${service}.service`;
  const result = await client.list(
    "systemd_services",
    { filter: `system='${resolved.id}'`, fields: "name", perPage: 500 },
    "look up systemd services",
  );
  const names = result.items.map((i) => i.name).filter((n): n is string => typeof n === "string");
  const hit = names.find((n) => n === service) ?? names.find((n) => n === wanted);
  if (!hit) {
    throw new ToolError(
      `Service "${service.slice(0, 80)}" is not monitored on ${resolved.name}. Use list_systemd_services to see them.`,
    );
  }
  return { systemId: resolved.id, service: hit };
}

export function registerExtraReadTools(server: McpServer): void {
  server.registerTool(
    "get_hub_info",
    {
      title: "Get Beszel Hub Info",
      description:
        "Version of the Beszel hub, its public key (the KEY agents need), and the newest release when the hub has update checks enabled.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () =>
      guarded([], async (client) => {
        await client.authenticate();
        const info = await client.beszel("GET", "info", "read hub info");
        const result: Record<string, unknown> = {
          version: info.v,
          public_key: info.key,
          update_check_enabled: info.cu === true,
        };
        if (info.cu === true) {
          try {
            const update = await client.beszel("GET", "update", "check for updates");
            result.update_available = typeof update.v === "string" && update.v !== "";
            if (result.update_available) {
              result.latest_version = update.v;
              result.release_url = update.url;
            }
          } catch {
            result.update_available = "unknown (update check failed)";
          }
        }
        return result;
      }),
  );

  server.registerTool(
    "get_system",
    {
      title: "Get Beszel System",
      description:
        "One system's status and current usage (decoded) together with its hardware and OS details.",
      inputSchema: z.object({ system: systemRef }),
      annotations: READ_ONLY,
    },
    ({ system }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const ref = await resolveSystem(client, system);
        const record = await client.view("systems", ref.id, "read the system");
        const details = await client.list(
          "system_details",
          { filter: `system='${ref.id}'`, perPage: 1 },
          "read system details",
        );
        const detailRecord = details.items[0];
        return {
          system: decodeSystem(record),
          details: detailRecord ? slimRecord(detailRecord) : null,
        };
      }),
  );

  registerCollectionList(
    server,
    "list_system_details",
    "system_details",
    "List Beszel System Details",
    "Hardware and OS details of systems: hostname, OS, kernel, CPU model, cores, threads, memory, architecture.",
  );
  registerCollectionList(
    server,
    "list_systemd_services",
    "systemd_services",
    "List Beszel systemd Services",
    "systemd services monitored on systems with their state (0 active, 1 inactive, 2 failed, 3 activating, 4 deactivating, 5 reloading), sub state (0 dead, 1 running, 2 exited, 3 failed, 4 unknown), CPU and memory.",
    "name",
  );
  registerCollectionList(
    server,
    "list_smart_devices",
    "smart_devices",
    "List Beszel SMART Devices",
    "Disks with S.M.A.R.T. data: model, serial, state, temperature, power-on hours, cycles and attributes.",
  );
  registerCollectionList(
    server,
    "list_zfs_pools",
    "zfs_pools",
    "List Beszel ZFS Pools",
    "ZFS pools of systems: health, status, size, allocation, scrub state, vdevs and datasets.",
  );
  registerCollectionList(
    server,
    "list_network_monitors",
    "network_monitors",
    "List Beszel Network Monitors",
    "Network monitors (icmp, tcp, http, dns probes run by agents) with their latest response time, 1h averages, packet loss and certificate info.",
  );
  registerCollectionList(
    server,
    "list_proxmox_guests",
    "pve_guests",
    "List Proxmox Guests",
    "Proxmox VE virtual machines and LXC containers reported by agents: status, CPU, memory, disk, network and uptime.",
  );
  registerCollectionList(
    server,
    "list_quiet_hours",
    "quiet_hours",
    "List Beszel Quiet Hours",
    "Quiet hours windows of the logged-in user, when alert notifications are muted. An empty system means all systems; daily windows use only the UTC time of start and end.",
  );

  server.registerTool(
    "query_network_monitor_stats",
    {
      title: "Query Network Monitor Statistics",
      description:
        "Time series of a system's network monitors: probe count, successes and response time sums, min and max per interval.",
      inputSchema: z.object({
        system: systemRef,
        monitor: z.string().max(64).optional().describe("Only this monitor id (from list_network_monitors)."),
        type: statsType.default("1m"),
        ...timeFields,
        page: z.number().int().min(1).default(1),
        per_page: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY,
    },
    ({ system, monitor, type, start_time, end_time, page, per_page }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const ref = await resolveSystem(client, system);
        if (monitor !== undefined && !/^[A-Za-z0-9_-]+$/.test(monitor)) {
          throw new ToolError("monitor must be a monitor id.");
        }
        const start = parseTime(start_time, "start_time");
        const end = parseTime(end_time, "end_time");
        const filter = combine(
          `system='${ref.id}'`,
          `type='${type}'`,
          monitor ? `monitor='${monitor}'` : undefined,
          start ? `created >= ${start.getTime()}` : undefined,
          end ? `created <= ${end.getTime()}` : undefined,
        );
        const result = await client.list(
          "network_monitor_stats",
          { filter, sort: "-created", page, perPage: per_page },
          "read network monitor stats",
        );
        return result as unknown as Record<string, unknown>;
      }),
  );

  server.registerTool(
    "query_proxmox_stats",
    {
      title: "Query Proxmox Statistics",
      description: "Time series of Proxmox VE guest usage recorded for a system.",
      inputSchema: z.object({
        system: systemRef,
        type: statsType.default("1m"),
        ...timeFields,
        page: z.number().int().min(1).default(1),
        per_page: z.number().int().min(1).max(500).default(100),
      }),
      annotations: READ_ONLY,
    },
    ({ system, type, start_time, end_time, page, per_page }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const ref = await resolveSystem(client, system);
        const start = parseTime(start_time, "start_time");
        const end = parseTime(end_time, "end_time");
        const filter = combine(
          `system='${ref.id}'`,
          `type='${type}'`,
          start ? `created >= '${pocketBaseDate(start)}'` : undefined,
          end ? `created <= '${pocketBaseDate(end)}'` : undefined,
        );
        const result = await client.list(
          "pve_stats",
          { filter, sort: "-created", page, perPage: per_page },
          "read Proxmox stats",
        );
        return result as unknown as Record<string, unknown>;
      }),
  );

  const containerFields = {
    container: z
      .string()
      .min(1)
      .max(200)
      .describe("Container id (12 or more hex characters) or exact container name, as shown by list_containers."),
    system: systemRef.optional().describe("System of the container; needed when a name exists on several systems."),
  };

  server.registerTool(
    "get_container_info",
    {
      title: "Get Container Details",
      description:
        "Live details of a Docker/Podman container fetched from the agent (image, config, state, mounts, networks), like docker inspect.",
      inputSchema: z.object(containerFields),
      annotations: READ_ONLY,
    },
    ({ container, system }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const target = await resolveContainer(client, container, system);
        const result = await client.beszel("GET", "containers/info", "read container details", {
          query: { system: target.systemId, container: target.containerId },
        });
        let info: unknown = result.info;
        if (typeof info === "string") {
          try {
            info = JSON.parse(info);
          } catch {
            info = result.info;
          }
        }
        return { system: target.systemId, container: target.containerId, name: target.name, info };
      }),
  );

  server.registerTool(
    "get_container_logs",
    {
      title: "Get Container Logs",
      description: "Recent log output of a Docker/Podman container, fetched live from the agent.",
      inputSchema: z.object({
        ...containerFields,
        tail: z.number().int().min(1).max(5000).optional().describe("Only return the last N lines."),
      }),
      annotations: READ_ONLY,
    },
    ({ container, system, tail }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const target = await resolveContainer(client, container, system);
        const result = await client.beszel("GET", "containers/logs", "read container logs", {
          query: { system: target.systemId, container: target.containerId },
        });
        let logs = typeof result.logs === "string" ? result.logs : "";
        if (tail !== undefined) {
          logs = logs.split("\n").slice(-tail).join("\n");
        }
        return { system: target.systemId, container: target.containerId, name: target.name, logs };
      }),
  );

  const serviceFields = {
    system: systemRef,
    service: z.string().min(1).max(256).describe('systemd unit name, e.g. "nginx.service" or "nginx".'),
  };

  server.registerTool(
    "get_systemd_service",
    {
      title: "Get systemd Service Details",
      description: "Live properties of a monitored systemd service fetched from the agent (description, state, PID, memory, restarts, unit file).",
      inputSchema: z.object(serviceFields),
      annotations: READ_ONLY,
    },
    ({ system, service }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const target = await resolveService(client, system, service);
        const result = await client.beszel("GET", "systemd/info", "read service details", {
          query: { system: target.systemId, service: target.service },
        });
        return { system: target.systemId, service: target.service, details: result.details };
      }),
  );

  server.registerTool(
    "get_systemd_logs",
    {
      title: "Get systemd Service Logs",
      description:
        "Recent journal lines of a monitored systemd service, fetched live from the agent. Empty when the agent has no journal access.",
      inputSchema: z.object({
        ...serviceFields,
        tail: z.number().int().min(1).max(5000).optional().describe("Only return the last N lines."),
      }),
      annotations: READ_ONLY,
    },
    ({ system, service, tail }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const target = await resolveService(client, system, service);
        const result = await client.beszel("GET", "systemd/logs", "read service logs", {
          query: { system: target.systemId, service: target.service },
        });
        let logs = typeof result.logs === "string" ? result.logs : "";
        if (tail !== undefined) {
          logs = logs.split("\n").slice(-tail).join("\n");
        }
        return { system: target.systemId, service: target.service, logs };
      }),
  );

  server.registerTool(
    "get_package_updates",
    {
      title: "Get Pending Package Updates",
      description: "Pending OS package updates of a system (apt, dnf, pacman, ...), fetched live from the agent.",
      inputSchema: z.object({ system: systemRef }),
      annotations: READ_ONLY,
    },
    ({ system }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const ref = await resolveSystem(client, system);
        const result = await client.beszel("GET", "package-updates", "read package updates", {
          query: { system: ref.id },
        });
        return { system: ref, updates: result };
      }),
  );

  server.registerTool(
    "get_proxmox_guest",
    {
      title: "Get Proxmox Guest Details",
      description: "Live configuration and status of one Proxmox VE VM or LXC container, fetched through the agent.",
      inputSchema: z.object({
        system: systemRef,
        vmid: z.number().int().min(1).max(999_999_999).describe("Proxmox VM/CT id."),
      }),
      annotations: READ_ONLY,
    },
    ({ system, vmid }) =>
      guarded([], async (client) => {
        await client.authenticate();
        const ref = await resolveSystem(client, system);
        const result = await client.beszel("GET", "proxmox/guest", "read Proxmox guest details", {
          query: { system: ref.id, vmid },
        });
        return { system: ref, vmid, details: result };
      }),
  );

  server.registerTool(
    "get_notification_settings",
    {
      title: "Get Beszel Notification Settings",
      description:
        "Notification e-mail addresses and webhooks of the logged-in user, plus other UI settings. Webhooks are shown as scheme and fingerprint only (they contain secrets); use the fingerprint with webhook_test or webhook_set.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => guarded([], (client, addSecrets) => getNotificationSettings(client, addSecrets)),
  );

  server.registerTool(
    "get_heartbeat_status",
    {
      title: "Get Beszel Heartbeat Status",
      description:
        "Outbound heartbeat (HEARTBEAT_URL) configuration of the hub: enabled, interval, method and the target host. Admin role only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => guarded([], (client) => heartbeatStatus(client)),
  );
}
