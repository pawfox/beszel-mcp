import {
  type AlertName,
  isAlertName,
  resolveAlertSettings,
  validateAlertUpdate,
} from "./alert-types.js";
import { PocketBaseError, ToolError } from "./errors.js";
import {
  type BeszelWriteClient,
  RECORD_ID,
  type RecordData,
} from "./write-client.js";

/**
 * Alert operations on the PocketBase `alerts` collection.
 *
 * Beszel rules (internal/hub/collections.go): a user can list, create, update
 * and delete only their own alerts, a created alert must point at a system the
 * user can access, and `user` and `system` of an existing alert cannot be
 * changed. The collection has a unique index on (user, system, name). Its
 * viewRule is empty, so single records are fetched through filtered lists.
 *
 * Every filter below is built only from ids that matched RECORD_ID and alert
 * names from the fixed list, so user-controlled text never reaches a filter.
 */

const ALERT_FIELDS = "id,system,name,value,min,triggered";

export interface SystemRef {
  id: string;
  name: string;
}

export interface AlertView {
  id: string;
  system: SystemRef;
  name: AlertName;
  value: number;
  min: number;
  triggered: boolean;
}

interface StoredAlert {
  id: string;
  system: string;
  name: AlertName;
  value: number;
  min: number;
  triggered: boolean;
}

function clip(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// ---------------------------------------------------------------- systems

const MAX_SYSTEM_PAGES = 10;

export async function listSystems(client: BeszelWriteClient): Promise<SystemRef[]> {
  const systems: SystemRef[] = [];
  for (let page = 1; page <= MAX_SYSTEM_PAGES; page++) {
    const result = await client.list(
      "systems",
      { fields: "id,name", page, perPage: 200 },
      "list systems",
    );
    for (const item of result.items) {
      if (typeof item.id === "string" && typeof item.name === "string") {
        systems.push({ id: item.id, name: item.name });
      }
    }
    if (page >= result.totalPages) {
      break;
    }
  }
  return systems;
}

export function describeSystem(system: SystemRef): string {
  return `"${clip(system.name, 40)}" (id ${system.id})`;
}

/**
 * Resolve a system given as id or name. An id wins over a name. A name must
 * match exactly one system (case-sensitive first, then case-insensitive);
 * several matches are an error, never a guess.
 */
export async function resolveSystem(
  client: BeszelWriteClient,
  ref: string,
): Promise<SystemRef> {
  const wanted = ref.trim();
  if (wanted === "") {
    throw new ToolError("system must be a system id or name.");
  }
  const systems = await listSystems(client);

  if (RECORD_ID.test(wanted)) {
    const byId = systems.find((s) => s.id === wanted);
    if (byId) {
      return byId;
    }
  }

  const exact = systems.filter((s) => s.name === wanted);
  const matches =
    exact.length > 0
      ? exact
      : systems.filter((s) => s.name.toLowerCase() === wanted.toLowerCase());

  if (matches.length === 1) {
    return matches[0] as SystemRef;
  }
  if (matches.length > 1) {
    throw new ToolError(
      `System name "${clip(wanted)}" is ambiguous, it matches ${matches.length} systems: ` +
        `${matches.map(describeSystem).join(", ")}. Use the system id instead.`,
    );
  }
  const known =
    systems.length > 0
      ? ` Known systems: ${systems.slice(0, 20).map(describeSystem).join(", ")}.`
      : " This account can see no systems.";
  throw new ToolError(
    `No system matches "${clip(wanted)}" (by id or name).${known}`,
  );
}

// ----------------------------------------------------------------- alerts

function toStored(record: RecordData): StoredAlert {
  const { id, system, name, value, min, triggered } = record;
  if (
    typeof id !== "string" ||
    typeof system !== "string" ||
    !isAlertName(name) ||
    typeof value !== "number" ||
    typeof min !== "number"
  ) {
    throw new ToolError("Beszel returned an alert in an unexpected format.");
  }
  return { id, system, name, value, min, triggered: triggered === true };
}

function view(stored: StoredAlert, systems: SystemRef[]): AlertView {
  const system = systems.find((s) => s.id === stored.system) ?? {
    id: stored.system,
    name: "(unknown)",
  };
  return {
    id: stored.id,
    system,
    name: stored.name,
    value: stored.value,
    min: stored.min,
    triggered: stored.triggered,
  };
}

async function findBySystemAndName(
  client: BeszelWriteClient,
  userId: string,
  systemId: string,
  name: AlertName,
): Promise<StoredAlert | null> {
  const result = await client.list(
    "alerts",
    {
      filter: `user='${userId}' && system='${systemId}' && name='${name}'`,
      fields: ALERT_FIELDS,
      perPage: 2,
    },
    "look up alerts",
  );
  const first = result.items[0];
  return first ? toStored(first) : null;
}

async function findById(
  client: BeszelWriteClient,
  userId: string,
  id: string,
): Promise<StoredAlert | null> {
  if (!RECORD_ID.test(id)) {
    throw new ToolError("id must be an alert id as shown by list_alerts.");
  }
  const result = await client.list(
    "alerts",
    {
      filter: `user='${userId}' && id='${id}'`,
      fields: ALERT_FIELDS,
      perPage: 2,
    },
    "look up alerts",
  );
  const first = result.items[0];
  return first ? toStored(first) : null;
}

export interface AlertTarget {
  id?: string | undefined;
  system?: string | undefined;
  name?: AlertName | undefined;
}

/** An alert is identified either by id, or by system together with type. */
function checkTarget(target: AlertTarget): void {
  const hasId = target.id !== undefined;
  const hasPair = target.system !== undefined || target.name !== undefined;
  if (hasId === hasPair) {
    throw new ToolError(
      "Identify the alert either by id, or by system together with name, not both and not neither.",
    );
  }
}

/** Find the alert a target points at: by id, or by system plus type. */
async function locate(
  client: BeszelWriteClient,
  userId: string,
  target: AlertTarget,
): Promise<StoredAlert> {
  checkTarget(target);

  if (target.id !== undefined) {
    const found = await findById(client, userId, target.id);
    if (!found) {
      throw new ToolError(
        `No alert with id ${clip(target.id, 20)} exists for this account. Use list_alerts to see yours.`,
      );
    }
    return found;
  }

  if (target.system === undefined || target.name === undefined) {
    throw new ToolError("Pass both system and name to identify an alert.");
  }
  const system = await resolveSystem(client, target.system);
  const found = await findBySystemAndName(
    client,
    userId,
    system.id,
    target.name,
  );
  if (!found) {
    throw new ToolError(
      `No ${target.name} alert exists for system ${describeSystem(system)}. Use alert_create to add one.`,
    );
  }
  return found;
}

function duplicateError(
  existing: StoredAlert,
  system: SystemRef,
): ToolError {
  return new ToolError(
    `A ${existing.name} alert already exists for system ${describeSystem(system)} ` +
      `(alert id ${existing.id}, value ${existing.value}, min ${existing.min}). ` +
      `Use alert_update with id "${existing.id}" to change it instead of creating a duplicate.`,
  );
}

export interface CreateAlertInput {
  system: string;
  name: AlertName;
  value?: number | undefined;
  min?: number | undefined;
  dryRun: boolean;
}

export async function createAlert(
  client: BeszelWriteClient,
  input: CreateAlertInput,
): Promise<Record<string, unknown>> {
  const settings = resolveAlertSettings(input.name, input.value, input.min);
  const userId = await client.authenticate();
  const system = await resolveSystem(client, input.system);

  const existing = await findBySystemAndName(
    client,
    userId,
    system.id,
    input.name,
  );
  if (existing) {
    throw duplicateError(existing, system);
  }

  const planned = { system, name: input.name, ...settings };
  if (input.dryRun) {
    return { dry_run: true, would_create: planned };
  }

  let record: RecordData;
  try {
    record = await client.create(
      "alerts",
      { user: userId, system: system.id, name: input.name, ...settings },
      "create the alert",
    );
  } catch (error) {
    if (error instanceof PocketBaseError && error.status === 400) {
      // The unique index (user, system, name) also rejects a concurrent duplicate.
      const raced = await findBySystemAndName(
        client,
        userId,
        system.id,
        input.name,
      );
      if (raced) {
        throw duplicateError(raced, system);
      }
    }
    throw error;
  }

  if (typeof record.id !== "string") {
    throw new ToolError("Beszel did not return the id of the new alert.");
  }
  const stored: StoredAlert = {
    id: record.id,
    system: system.id,
    name: input.name,
    ...settings,
    triggered: false,
  };
  return { created: view(stored, [system]) };
}

export interface UpdateAlertInput extends AlertTarget {
  value?: number | undefined;
  min?: number | undefined;
  dryRun: boolean;
}

export async function updateAlert(
  client: BeszelWriteClient,
  input: UpdateAlertInput,
): Promise<Record<string, unknown>> {
  checkTarget(input);
  if (input.value === undefined && input.min === undefined) {
    throw new ToolError("Nothing to update: pass value and/or min.");
  }
  const userId = await client.authenticate();
  const current = await locate(client, userId, input);
  validateAlertUpdate(current.name, input.value, input.min);

  const changes: Record<string, unknown> = {};
  const diff: Record<string, { from: number; to: number }> = {};
  if (input.value !== undefined && input.value !== current.value) {
    changes.value = input.value;
    diff.value = { from: current.value, to: input.value };
  }
  if (input.min !== undefined && input.min !== current.min) {
    changes.min = input.min;
    diff.min = { from: current.min, to: input.min };
  }

  const systems = await listSystems(client);
  const before = view(current, systems);
  if (Object.keys(changes).length === 0) {
    return {
      updated: false,
      reason: "Values already match, nothing sent.",
      alert: before,
    };
  }
  if (input.dryRun) {
    return { dry_run: true, would_update: before, changes: diff };
  }

  await client.update("alerts", current.id, changes, "update the alert");
  const after = view(
    {
      ...current,
      value: input.value ?? current.value,
      min: input.min ?? current.min,
    },
    systems,
  );
  return { updated: true, alert: after, changes: diff };
}

export interface DeleteAlertInput extends AlertTarget {
  dryRun: boolean;
}

export async function deleteAlert(
  client: BeszelWriteClient,
  input: DeleteAlertInput,
): Promise<Record<string, unknown>> {
  const userId = await client.authenticate();
  const current = await locate(client, userId, input);
  const target = view(current, await listSystems(client));

  if (input.dryRun) {
    return { dry_run: true, would_delete: target };
  }
  await client.remove("alerts", current.id, "delete the alert");
  return { deleted: target };
}

export interface BulkAlertInput {
  systems?: string[] | undefined;
  allSystems: boolean;
  name: AlertName;
  value?: number | undefined;
  min?: number | undefined;
  overwrite: boolean;
  dryRun: boolean;
}

async function resolveSystems(
  client: BeszelWriteClient,
  refs: string[] | undefined,
  allSystems: boolean,
): Promise<SystemRef[]> {
  if (allSystems === (refs !== undefined && refs.length > 0)) {
    throw new ToolError(
      "Pass either systems (ids or names) or all_systems: true, not both and not neither.",
    );
  }
  if (allSystems) {
    const systems = await listSystems(client);
    if (systems.length === 0) {
      throw new ToolError("This account can see no systems.");
    }
    return systems;
  }
  const resolved: SystemRef[] = [];
  for (const ref of refs ?? []) {
    const system = await resolveSystem(client, ref);
    if (!resolved.some((s) => s.id === system.id)) {
      resolved.push(system);
    }
  }
  return resolved;
}

async function ownAlertsByName(
  client: BeszelWriteClient,
  userId: string,
  name: AlertName,
): Promise<StoredAlert[]> {
  const stored: StoredAlert[] = [];
  for (let page = 1; page <= MAX_SYSTEM_PAGES; page++) {
    const result = await client.list(
      "alerts",
      {
        filter: `user='${userId}' && name='${name}'`,
        fields: ALERT_FIELDS,
        page,
        perPage: 200,
      },
      "look up alerts",
    );
    stored.push(...result.items.map(toStored));
    if (page >= result.totalPages) {
      break;
    }
  }
  return stored;
}

export async function bulkSetAlerts(
  client: BeszelWriteClient,
  input: BulkAlertInput,
): Promise<Record<string, unknown>> {
  const settings = resolveAlertSettings(input.name, input.value, input.min);
  const userId = await client.authenticate();
  const systems = await resolveSystems(client, input.systems, input.allSystems);
  const existing = await ownAlertsByName(client, userId, input.name);

  const plan = systems.map((system) => {
    const current = existing.find((a) => a.system === system.id);
    let action: "create" | "overwrite" | "skip" | "unchanged" = "create";
    if (current) {
      if (current.value === settings.value && current.min === settings.min) {
        action = "unchanged";
      } else {
        action = input.overwrite ? "overwrite" : "skip";
      }
    }
    return {
      system,
      action,
      ...(current ? { current: { value: current.value, min: current.min } } : {}),
    };
  });

  const summary = {
    name: input.name,
    ...settings,
    overwrite: input.overwrite,
    systems: plan,
  };
  if (!plan.some((p) => p.action === "create" || p.action === "overwrite")) {
    return { changed: false, ...summary, note: "Nothing to create or change." };
  }
  if (input.dryRun) {
    return { dry_run: true, ...summary };
  }
  await client.beszel("POST", "user-alerts", "set alerts on several systems", {
    body: {
      name: input.name,
      value: settings.value,
      min: settings.min,
      systems: systems.map((s) => s.id),
      overwrite: input.overwrite,
    },
  });
  return { changed: true, ...summary };
}

export interface BulkDeleteInput {
  systems?: string[] | undefined;
  allSystems: boolean;
  name: AlertName;
  dryRun: boolean;
}

export async function bulkDeleteAlerts(
  client: BeszelWriteClient,
  input: BulkDeleteInput,
): Promise<Record<string, unknown>> {
  const userId = await client.authenticate();
  const systems = await resolveSystems(client, input.systems, input.allSystems);
  const existing = await ownAlertsByName(client, userId, input.name);
  const targets = systems
    .map((system) => ({
      system,
      alert: existing.find((a) => a.system === system.id),
    }))
    .filter((t) => t.alert !== undefined)
    .map((t) => view(t.alert as StoredAlert, [t.system]));

  if (targets.length === 0) {
    return { deleted: 0, name: input.name, note: "None of these systems has such an alert." };
  }
  if (input.dryRun) {
    return { dry_run: true, would_delete: targets };
  }
  const result = await client.beszel(
    "DELETE",
    "user-alerts",
    "delete alerts on several systems",
    { body: { name: input.name, systems: targets.map((t) => t.system.id) } },
  );
  return {
    deleted: typeof result.count === "number" ? result.count : targets.length,
    alerts: targets,
  };
}

export interface HistoryDeleteInput {
  ids?: string[] | undefined;
  clearResolved: boolean;
  system?: string | undefined;
  dryRun: boolean;
}

const MAX_HISTORY_DELETE = 500;

export async function deleteAlertHistory(
  client: BeszelWriteClient,
  input: HistoryDeleteInput,
): Promise<Record<string, unknown>> {
  const hasIds = input.ids !== undefined && input.ids.length > 0;
  if (hasIds === input.clearResolved) {
    throw new ToolError(
      "Pass either ids, or clear_resolved: true (optionally with system), not both and not neither.",
    );
  }
  if (hasIds && input.system !== undefined) {
    throw new ToolError("system can only be used together with clear_resolved.");
  }
  for (const id of input.ids ?? []) {
    if (!RECORD_ID.test(id)) {
      throw new ToolError("Every id must be an alert history id as shown by list_alert_history.");
    }
  }
  const userId = await client.authenticate();

  let filter = `user='${userId}'`;
  if (hasIds) {
    filter += ` && (${(input.ids ?? []).map((id) => `id='${id}'`).join(" || ")})`;
  } else {
    filter += " && resolved != ''";
    if (input.system !== undefined) {
      const system = await resolveSystem(client, input.system);
      filter += ` && system='${system.id}'`;
    }
  }

  const found = await client.list(
    "alerts_history",
    { filter, fields: "id,system,name,value,created,resolved", perPage: MAX_HISTORY_DELETE },
    "look up alert history",
  );
  const items = found.items;
  if (hasIds) {
    const missing = (input.ids ?? []).filter((id) => !items.some((i) => i.id === id));
    if (missing.length > 0) {
      throw new ToolError(
        `No alert history entry with id ${missing.slice(0, 5).join(", ")} exists for this account; nothing was deleted.`,
      );
    }
  }
  if (items.length === 0) {
    return { deleted: 0, note: "No matching alert history entries." };
  }
  if (input.dryRun) {
    return {
      dry_run: true,
      would_delete: items.length,
      more_remaining: found.totalItems > items.length,
      entries: items,
    };
  }
  let deleted = 0;
  for (const item of items) {
    if (typeof item.id === "string") {
      await client.remove("alerts_history", item.id, "delete alert history");
      deleted += 1;
    }
  }
  return {
    deleted,
    more_remaining: found.totalItems > items.length,
  };
}
