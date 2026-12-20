import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  createAlert,
  deleteAlert,
  updateAlert,
} from "./alerts-service.js";
import { ALERT_NAMES, describeAlertTypes } from "./alert-types.js";
import { ToolError, redact } from "./errors.js";
import { setWebhooks } from "./webhooks.js";
import { type BeszelWriteClient, getWriteClient } from "./write-client.js";

/**
 * Write tools: Beszel alerts and the notification webhooks of the logged-in
 * user. They only ever touch that user's own records; PocketBase enforces the
 * same rule on the server and is never worked around.
 *
 * All of them carry readOnlyHint: false so a gateway (for example MCPortal)
 * can lock them as write tools. alert_delete and webhook_set are marked
 * destructive because they discard stored data.
 */

export const recordId = z
  .string()
  .regex(/^[a-z0-9]{15}$/, "must be a 15 character Beszel record id");

export const alertName = z.enum(ALERT_NAMES);

export const systemRef = z
  .string()
  .min(1)
  .max(100)
  .describe(
    "System id (15 characters) or exact system name, as shown by list_systems. " +
      "A name that matches more than one system is rejected.",
  );

export const valueField = z
  .number()
  .finite()
  .describe(
    "Threshold. Unit depends on the alert type (percent for CPU/Memory/Disk/Inodes/GPU/Battery, " +
      "MB/s for Bandwidth, degrees Celsius for Temperature, load for LoadAvg*, days for NetworkMonitorCert). " +
      "Omit for Status, ContainerHealth, SystemdFailed and Reboot.",
  );

export const minField = z
  .number()
  .int()
  .min(1)
  .max(60)
  .describe(
    "Minutes the condition must hold before Beszel notifies (1-60). " +
      "Defaults to 10 on create, like the Beszel web UI. Omit for SystemdFailed, Reboot, NetworkMonitorLoss and NetworkMonitorCert.",
  );

export const dryRunField = z
  .boolean()
  .default(false)
  .describe(
    "When true, validate and resolve everything and report what would happen, but change nothing.",
  );

function textResult(data: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(data, null, 2) },
    ],
    structuredContent: data,
  };
}

function errorResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Run a write operation and turn every failure into an error result. Messages
 * are scrubbed of the account password, the session token and any webhook URL
 * seen so far, as a second line of defence behind the errors' own wording.
 */
export async function guarded(
  extraSecrets: string[],
  operation: (
    client: BeszelWriteClient,
    addSecrets: (more: string[]) => void,
  ) => Promise<Record<string, unknown>>,
) {
  const secrets = [...extraSecrets];
  let client: BeszelWriteClient | undefined;
  try {
    client = getWriteClient();
    return textResult(
      await operation(client, (more) => {
        secrets.push(...more);
      }),
    );
  } catch (error) {
    const all = [...secrets, ...(client?.secrets() ?? [])];
    const message =
      error instanceof ToolError
        ? error.message
        : "Unexpected error while talking to Beszel.";
    return errorResult(redact(message, all));
  }
}

const targetFields = {
  id: recordId
    .optional()
    .describe(
      "Alert id as shown by list_alerts. Use either id, or system together with name.",
    ),
  system: systemRef.optional(),
  name: alertName
    .optional()
    .describe("Alert type. Use together with system when no id is given."),
};

export function registerWriteTools(server: McpServer): void {
  server.registerTool(
    "alert_create",
    {
      title: "Create Beszel Alert",
      description:
        "Create one alert for the logged-in Beszel user on one system. " +
        "Fails if the same alert (user, system, type) already exists; use alert_update for that. " +
        "Alerts notify through the webhooks and e-mail address of the account (see webhook_set). " +
        `Alert types: ${describeAlertTypes()}.`,
      inputSchema: z.object({
        system: systemRef,
        name: alertName.describe("Alert type."),
        value: valueField.optional(),
        min: minField.optional(),
        dry_run: dryRunField,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ system, name, value, min, dry_run }) =>
      guarded([], (client) =>
        createAlert(client, { system, name, value, min, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "alert_update",
    {
      title: "Update Beszel Alert",
      description:
        "Change the threshold (value) and/or duration (min) of an existing alert of the logged-in user. " +
        "Identify it by id, or by system together with name. Only changed fields are sent; " +
        "the system and type of an alert cannot be changed (delete and create instead).",
      inputSchema: z.object({
        ...targetFields,
        value: valueField.optional(),
        min: minField.optional(),
        dry_run: dryRunField,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ id, system, name, value, min, dry_run }) =>
      guarded([], (client) =>
        updateAlert(client, { id, system, name, value, min, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "alert_delete",
    {
      title: "Delete Beszel Alert",
      description:
        "Permanently delete one alert of the logged-in user. Identify it by id, or by system together with name. " +
        "The result names the alert that was deleted (type, system, threshold). " +
        "Use dry_run first to see what would be deleted.",
      inputSchema: z.object({
        ...targetFields,
        dry_run: dryRunField,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ id, system, name, dry_run }) =>
      guarded([], (client) =>
        deleteAlert(client, { id, system, name, dryRun: dry_run }),
      ),
  );

  server.registerTool(
    "webhook_set",
    {
      title: "Set Beszel Notification Webhooks",
      description:
        "Replace, extend or shrink the list of notification webhooks (Shoutrrr URLs such as ntfy://host/topic " +
        "or generic+https://host/path) of the logged-in user. Other user settings are kept. " +
        'mode "replace" sets the list to urls (an empty list clears it), "add" appends urls, ' +
        '"remove" deletes entries; each entry to remove is either the full URL or the 6 digit fingerprint from an earlier result. ' +
        "Webhook URLs usually contain secrets: results and errors only show the scheme and a fingerprint, never the URL. " +
        "Only schemes of the Shoutrrr services of Beszel v0.21.2 and current main (Shoutrrr v0.23 to v0.26) are accepted (for example ntfy, discord, slack, " +
        "telegram, generic, generic+https, generic+http); other schemes such as file: or ftp: are refused, and so are " +
        "plain http(s) URLs. " +
        "Beszel only lets admin users send to internal (LAN) addresses and to some services; " +
        "for other roles such webhooks are saved but fail at delivery time.",
      inputSchema: z.object({
        mode: z
          .enum(["replace", "add", "remove"])
          .describe("How to apply urls to the stored list."),
        urls: z
          .array(z.string().min(1).max(2048))
          .max(20)
          .describe(
            "Shoutrrr URLs (replace/add) or URLs or fingerprints to remove (remove).",
          ),
        dry_run: dryRunField,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ mode, urls, dry_run }) =>
      guarded(urls.filter((u) => u.includes("://")), (client, addSecrets) =>
        setWebhooks(client, { mode, urls, dryRun: dry_run }, addSecrets),
      ),
  );
}
