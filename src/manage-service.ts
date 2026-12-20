import { randomUUID } from "node:crypto";

import { resolveSystem } from "./alerts-service.js";
import { ToolError } from "./errors.js";
import {
  type BeszelWriteClient,
  LOOSE_RECORD_ID,
  type RecordData,
} from "./write-client.js";

type Result = Record<string, unknown>;

const HOSTNAME = /^[A-Za-z0-9._:\-\[\]\/%]{1,255}$/;
const PORT_TEXT = /^\d{1,5}$/;

function checkHost(host: string): void {
  if (!HOSTNAME.test(host)) {
    throw new ToolError(
      "host must be a hostname, an IP address or a unix socket path, without spaces.",
    );
  }
}

function checkPort(port: string): void {
  const n = Number(port);
  if (!PORT_TEXT.test(port) || n < 1 || n > 65535) {
    throw new ToolError("port must be a number from 1 to 65535.");
  }
}

async function systemRecord(
  client: BeszelWriteClient,
  ref: string,
): Promise<RecordData> {
  const system = await resolveSystem(client, ref);
  return client.view("systems", system.id, "read the system");
}

function systemView(record: RecordData): Result {
  return {
    id: record.id,
    name: record.name,
    status: record.status,
    host: record.host,
    port: record.port,
  };
}

export interface SystemCreateInput {
  name: string;
  host: string;
  port: string;
  dryRun: boolean;
}

export async function createSystem(
  client: BeszelWriteClient,
  input: SystemCreateInput,
  onSecrets: (secrets: string[]) => void,
): Promise<Result> {
  checkHost(input.host);
  checkPort(input.port);
  const userId = await client.authenticate();
  const planned = { name: input.name, host: input.host, port: input.port };
  if (input.dryRun) {
    return { dry_run: true, would_create: planned };
  }
  const info = await client.beszel("GET", "info", "read the hub public key");
  const created = await client.create(
    "systems",
    { ...planned, users: [userId] },
    "create the system",
  );
  if (typeof created.id !== "string") {
    throw new ToolError("Beszel did not return the id of the new system.");
  }
  const token = randomUUID();
  onSecrets([token]);
  await client.create(
    "fingerprints",
    { system: created.id, token },
    "register the agent token",
  );
  return {
    created: systemView(created),
    agent_setup: {
      KEY: typeof info.key === "string" ? info.key : undefined,
      TOKEN: token,
      LISTEN: input.port,
      note:
        "Configure the agent with these environment variables (plus HUB_URL for outbound mode). " +
        "TOKEN is a secret that lets an agent register as this system.",
    },
  };
}

export interface SystemUpdateInput {
  system: string;
  name?: string | undefined;
  host?: string | undefined;
  port?: string | undefined;
  paused?: boolean | undefined;
  dryRun: boolean;
}

export async function updateSystem(
  client: BeszelWriteClient,
  input: SystemUpdateInput,
): Promise<Result> {
  if (
    input.name === undefined &&
    input.host === undefined &&
    input.port === undefined &&
    input.paused === undefined
  ) {
    throw new ToolError("Nothing to update: pass name, host, port and/or paused.");
  }
  if (input.host !== undefined) {
    checkHost(input.host);
  }
  if (input.port !== undefined) {
    checkPort(input.port);
  }
  const current = await systemRecord(client, input.system);
  const changes: Result = {};
  for (const key of ["name", "host", "port"] as const) {
    const value = input[key];
    if (value !== undefined && value !== current[key]) {
      changes[key] = value;
    }
  }
  const isPaused = current.status === "paused";
  if (input.paused === true && !isPaused) {
    changes.status = "paused";
  } else if (input.paused === false && isPaused) {
    changes.status = "pending";
  } else if (
    (changes.host !== undefined || changes.port !== undefined) &&
    !isPaused
  ) {
    changes.status = "pending";
  }
  if (Object.keys(changes).length === 0) {
    return { updated: false, reason: "Values already match.", system: systemView(current) };
  }
  if (input.dryRun) {
    return { dry_run: true, would_update: systemView(current), changes };
  }
  const updated = await client.update(
    "systems",
    current.id as string,
    changes,
    "update the system",
  );
  return { updated: true, system: systemView(updated), changes };
}

export async function deleteSystem(
  client: BeszelWriteClient,
  ref: string,
  dryRun: boolean,
): Promise<Result> {
  const current = await systemRecord(client, ref);
  if (dryRun) {
    return {
      dry_run: true,
      would_delete: systemView(current),
      note: "Deleting a system also deletes its stats, containers, alerts and monitors.",
    };
  }
  await client.remove("systems", current.id as string, "delete the system");
  return { deleted: systemView(current) };
}

export async function refreshSystemData(
  client: BeszelWriteClient,
  kind: "smart" | "zfs",
  ref: string,
): Promise<Result> {
  await client.authenticate();
  const system = await resolveSystem(client, ref);
  await client.beszel(
    "POST",
    `${kind}/refresh`,
    kind === "smart" ? "refresh SMART data" : "refresh ZFS data",
    { query: { system: system.id } },
  );
  return { refreshed: kind, system };
}

export async function deleteSmartDevice(
  client: BeszelWriteClient,
  id: string,
  dryRun: boolean,
): Promise<Result> {
  await client.authenticate();
  const device = await client.view("smart_devices", id, "read the SMART device");
  const summary = {
    id: device.id,
    system: device.system,
    name: device.name,
    model: device.model,
    serial: device.serial,
  };
  if (dryRun) {
    return { dry_run: true, would_delete: summary };
  }
  await client.remove("smart_devices", id, "delete the SMART device");
  return { deleted: summary };
}

export const MONITOR_PROTOCOLS = ["icmp", "tcp", "http", "dns"] as const;
export type MonitorProtocol = (typeof MONITOR_PROTOCOLS)[number];
const STATUS_CODES = /^[1-5]\d{2}(-[1-5]\d{2})?(,[1-5]\d{2}(-[1-5]\d{2})?)*$/;

export interface MonitorFields {
  target?: string | undefined;
  protocol?: MonitorProtocol | undefined;
  port?: number | undefined;
  interval?: number | undefined;
  name?: string | undefined;
  server?: string | undefined;
  skipTlsVerify?: boolean | undefined;
  ipVersion?: 0 | 4 | 6 | undefined;
  statusCodes?: string | undefined;
  enabled?: boolean | undefined;
}

function monitorBody(fields: MonitorFields): Result {
  const body: Result = {};
  if (fields.target !== undefined) body.target = fields.target;
  if (fields.protocol !== undefined) body.protocol = fields.protocol;
  if (fields.port !== undefined) body.port = fields.port;
  if (fields.interval !== undefined) body.interval = fields.interval;
  if (fields.name !== undefined) body.name = fields.name;
  if (fields.server !== undefined) body.server = fields.server;
  if (fields.skipTlsVerify !== undefined) body.skipTlsVerify = fields.skipTlsVerify;
  if (fields.ipVersion !== undefined) body.ipVersion = fields.ipVersion;
  if (fields.statusCodes !== undefined) body.statusCodes = fields.statusCodes;
  if (fields.enabled !== undefined) body.enabled = fields.enabled;
  return body;
}

function checkMonitor(merged: Result, explicit: Result): void {
  const protocol = merged.protocol as MonitorProtocol;
  const target = String(merged.target ?? "");
  if (target.trim() === "" || /\s/.test(target)) {
    throw new ToolError("target must be a host, IP address or URL without spaces.");
  }
  if (protocol === "http" && !/^https?:\/\//i.test(target)) {
    throw new ToolError("For http monitors, target must be an http:// or https:// URL.");
  }
  if (protocol === "tcp") {
    const port = Number(merged.port ?? 0);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ToolError("tcp monitors need a port from 1 to 65535.");
    }
  }
  if (explicit.server && protocol !== "dns") {
    throw new ToolError("server is only used by dns monitors.");
  }
  if ((explicit.skipTlsVerify || explicit.statusCodes) && protocol !== "http") {
    throw new ToolError("skip_tls_verify and status_codes are only used by http monitors.");
  }
  const codes = explicit.statusCodes;
  if (typeof codes === "string" && codes !== "") {
    if (!STATUS_CODES.test(codes)) {
      throw new ToolError('status_codes must look like "200-299,401".');
    }
    for (const entry of codes.split(",")) {
      const [low, high] = entry.split("-").map(Number);
      if (high !== undefined && low !== undefined && low > high) {
        throw new ToolError(`Invalid status code range ${entry}.`);
      }
    }
  }
}

function monitorView(record: RecordData): Result {
  const out: Result = {};
  for (const key of [
    "id",
    "system",
    "name",
    "target",
    "protocol",
    "port",
    "server",
    "interval",
    "ipVersion",
    "statusCodes",
    "skipTlsVerify",
    "enabled",
  ]) {
    if (record[key] !== undefined && record[key] !== "") {
      out[key] = record[key];
    }
  }
  return out;
}

export async function createMonitor(
  client: BeszelWriteClient,
  system: string,
  fields: MonitorFields,
  dryRun: boolean,
): Promise<Result> {
  await client.authenticate();
  const resolved = await resolveSystem(client, system);
  const body: Result = {
    interval: 30,
    enabled: true,
    ...monitorBody(fields),
    system: resolved.id,
  };
  if (body.protocol !== "tcp") {
    delete body.port;
  }
  checkMonitor(body, body);
  if (dryRun) {
    return { dry_run: true, would_create: body, system: resolved };
  }
  const created = await client.create(
    "network_monitors",
    body,
    "create the network monitor",
  );
  return { created: monitorView(created), system: resolved };
}

function checkMonitorId(id: string): void {
  if (!LOOSE_RECORD_ID.test(id)) {
    throw new ToolError("id must be a network monitor id as shown by list_network_monitors.");
  }
}

export async function updateMonitor(
  client: BeszelWriteClient,
  id: string,
  fields: MonitorFields,
  dryRun: boolean,
): Promise<Result> {
  checkMonitorId(id);
  const changes = monitorBody(fields);
  if (Object.keys(changes).length === 0) {
    throw new ToolError("Nothing to update.");
  }
  await client.authenticate();
  const current = await client.view("network_monitors", id, "read the network monitor");
  const merged = { ...current, ...changes };
  checkMonitor(merged, changes);
  if (dryRun) {
    return { dry_run: true, would_update: monitorView(current), changes };
  }
  const updated = await client.update(
    "network_monitors",
    id,
    changes,
    "update the network monitor",
  );
  return {
    updated: true,
    monitor: monitorView({ ...merged, ...updated }),
    note:
      "Changing target, protocol, port, server or ip_version gives the monitor a new id; use list_network_monitors to find it.",
  };
}

export async function deleteMonitor(
  client: BeszelWriteClient,
  id: string,
  dryRun: boolean,
): Promise<Result> {
  checkMonitorId(id);
  await client.authenticate();
  const current = await client.view("network_monitors", id, "read the network monitor");
  if (dryRun) {
    return { dry_run: true, would_delete: monitorView(current) };
  }
  await client.remove("network_monitors", id, "delete the network monitor");
  return { deleted: monitorView(current) };
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

function toInstant(value: string, type: "one-time" | "daily", field: string): string {
  if (type === "daily" && CLOCK.test(value)) {
    const today = new Date().toISOString().slice(0, 10);
    return new Date(`${today}T${value}:00Z`).toISOString();
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ToolError(
      type === "daily"
        ? `${field} must be a UTC time "HH:MM" or an ISO 8601 date-time.`
        : `${field} must be an ISO 8601 date-time such as 2026-12-24T18:00:00Z.`,
    );
  }
  return date.toISOString();
}

export interface QuietHoursInput {
  system?: string | undefined;
  type?: "one-time" | "daily" | undefined;
  start?: string | undefined;
  end?: string | undefined;
}

function quietView(record: RecordData): Result {
  const out: Result = {
    id: record.id,
    system: record.system || "(all systems)",
    type: record.type,
    start: record.start,
    end: record.end,
  };
  if (record.type === "daily") {
    const clock = (v: unknown) =>
      typeof v === "string" && v.length >= 16 ? `${v.slice(11, 16)} UTC` : v;
    out.daily_window = `${clock(record.start)} - ${clock(record.end)}`;
  }
  return out;
}

export async function createQuietHours(
  client: BeszelWriteClient,
  input: QuietHoursInput & { type: "one-time" | "daily"; start: string; end: string },
  dryRun: boolean,
): Promise<Result> {
  const start = toInstant(input.start, input.type, "start");
  const end = toInstant(input.end, input.type, "end");
  if (input.type === "one-time" && new Date(end) <= new Date(start)) {
    throw new ToolError("end must be after start.");
  }
  const userId = await client.authenticate();
  let system = "";
  let systemLabel: unknown = "(all systems)";
  if (input.system !== undefined) {
    const resolved = await resolveSystem(client, input.system);
    system = resolved.id;
    systemLabel = resolved;
  }
  const body = { user: userId, system, type: input.type, start, end };
  if (dryRun) {
    return { dry_run: true, would_create: { ...body, system: systemLabel } };
  }
  const created = await client.create("quiet_hours", body, "create the quiet hours window");
  return { created: quietView(created) };
}

export async function updateQuietHours(
  client: BeszelWriteClient,
  id: string,
  input: QuietHoursInput & { allSystems?: boolean | undefined },
  dryRun: boolean,
): Promise<Result> {
  await client.authenticate();
  const current = await client.view("quiet_hours", id, "read the quiet hours window");
  const type = (input.type ?? current.type) as "one-time" | "daily";
  const changes: Result = {};
  if (input.type !== undefined) changes.type = input.type;
  if (input.start !== undefined) changes.start = toInstant(input.start, type, "start");
  if (input.end !== undefined) changes.end = toInstant(input.end, type, "end");
  if (input.system !== undefined && input.allSystems) {
    throw new ToolError("Pass system or all_systems, not both.");
  }
  if (input.system !== undefined) {
    changes.system = (await resolveSystem(client, input.system)).id;
  } else if (input.allSystems) {
    changes.system = "";
  }
  if (Object.keys(changes).length === 0) {
    throw new ToolError("Nothing to update.");
  }
  const merged = { ...current, ...changes };
  if (
    type === "one-time" &&
    new Date(String(merged.end)) <= new Date(String(merged.start))
  ) {
    throw new ToolError("end must be after start.");
  }
  if (dryRun) {
    return { dry_run: true, would_update: quietView(current), changes };
  }
  const updated = await client.update("quiet_hours", id, changes, "update the quiet hours window");
  return { updated: quietView(updated) };
}

export async function deleteQuietHours(
  client: BeszelWriteClient,
  id: string,
  dryRun: boolean,
): Promise<Result> {
  await client.authenticate();
  const current = await client.view("quiet_hours", id, "read the quiet hours window");
  if (dryRun) {
    return { dry_run: true, would_delete: quietView(current) };
  }
  await client.remove("quiet_hours", id, "delete the quiet hours window");
  return { deleted: quietView(current) };
}

export function maskUrl(url: unknown): unknown {
  if (typeof url !== "string" || url === "") {
    return url;
  }
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}/…`;
  } catch {
    return "(set)";
  }
}

export async function heartbeatStatus(client: BeszelWriteClient): Promise<Result> {
  await client.authenticate();
  const result = await client.beszel("GET", "heartbeat-status", "read the heartbeat status");
  return { ...result, url: maskUrl(result.url) };
}

export async function heartbeatTest(client: BeszelWriteClient): Promise<Result> {
  await client.authenticate();
  const result = await client.beszel("POST", "test-heartbeat", "send a test heartbeat");
  if (result.err === false) {
    return { sent: true };
  }
  return {
    sent: false,
    error:
      typeof result.err === "string"
        ? result.err.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(url)").slice(0, 300)
        : "unknown error",
  };
}

