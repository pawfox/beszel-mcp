import { ToolError, redact } from "./errors.js";
import {
  fingerprint,
  label,
  validateWebhookUrl,
  webhooksOf,
} from "./webhooks.js";
import type { BeszelWriteClient, RecordData } from "./write-client.js";

export const MAX_EMAILS = 20;
const EMAIL = /^[^\s@,;<>"]{1,64}@[^\s@,;<>"]{1,255}$/;

interface LoadedSettings {
  userId: string;
  record: RecordData | undefined;
  settings: Record<string, unknown>;
}

export async function loadUserSettings(
  client: BeszelWriteClient,
): Promise<LoadedSettings> {
  const userId = await client.authenticate();
  const found = await client.list(
    "user_settings",
    { filter: `user='${userId}'`, perPage: 2 },
    "read notification settings",
  );
  const record = found.items[0];
  let settings: Record<string, unknown> = {};
  if (record && record.settings !== null && record.settings !== undefined) {
    if (typeof record.settings !== "object" || Array.isArray(record.settings)) {
      throw new ToolError(
        "The stored user settings have an unexpected format; refusing to use them.",
      );
    }
    settings = record.settings as Record<string, unknown>;
  }
  return { userId, record, settings };
}

async function saveUserSettings(
  client: BeszelWriteClient,
  loaded: LoadedSettings,
  settings: Record<string, unknown>,
): Promise<void> {
  if (loaded.record && typeof loaded.record.id === "string") {
    await client.update(
      "user_settings",
      loaded.record.id,
      { settings },
      "save notification settings",
    );
  } else {
    await client.create(
      "user_settings",
      { user: loaded.userId, settings },
      "save notification settings",
    );
  }
}

export function emailsOf(settings: Record<string, unknown>): string[] {
  const raw = settings.emails;
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
    throw new ToolError(
      "The stored e-mail setting has an unexpected format; refusing to change it.",
    );
  }
  return raw as string[];
}

export async function getNotificationSettings(
  client: BeszelWriteClient,
  onSecrets: (secrets: string[]) => void,
): Promise<Record<string, unknown>> {
  const loaded = await loadUserSettings(client);
  const webhooks = webhooksOf(loaded.settings);
  onSecrets(webhooks);
  const others = Object.fromEntries(
    Object.entries(loaded.settings).filter(
      ([key]) => key !== "webhooks" && key !== "emails",
    ),
  );
  return {
    emails: emailsOf(loaded.settings),
    webhooks: webhooks.map(label),
    other_settings: others,
  };
}

export interface EmailInput {
  mode: "replace" | "add" | "remove";
  emails: string[];
  dryRun: boolean;
}

export async function setEmails(
  client: BeszelWriteClient,
  input: EmailInput,
): Promise<Record<string, unknown>> {
  const requested = input.emails.map((e) => e.trim());
  if (input.mode !== "remove") {
    for (const email of requested) {
      if (!EMAIL.test(email)) {
        throw new ToolError(`"${email.slice(0, 80)}" is not an e-mail address.`);
      }
    }
  }
  if (input.mode !== "replace" && requested.length === 0) {
    throw new ToolError(`mode "${input.mode}" needs at least one address.`);
  }
  const loaded = await loadUserSettings(client);
  const current = emailsOf(loaded.settings);

  let next: string[];
  if (input.mode === "replace") {
    next = [...new Set(requested)];
  } else if (input.mode === "add") {
    next = [...new Set([...current, ...requested])];
  } else {
    const lower = requested.map((e) => e.toLowerCase());
    const unknown = lower.filter(
      (e) => !current.some((c) => c.toLowerCase() === e),
    );
    if (unknown.length > 0) {
      throw new ToolError(
        `Not in the stored list: ${unknown.join(", ")}; nothing was changed.`,
      );
    }
    next = current.filter((c) => !lower.includes(c.toLowerCase()));
  }
  if (next.length > MAX_EMAILS) {
    throw new ToolError(`At most ${MAX_EMAILS} e-mail addresses are allowed.`);
  }
  const added = next.filter((e) => !current.includes(e));
  const removed = current.filter((e) => !next.includes(e));
  const summary = { mode: input.mode, added, removed, emails: next };
  if (added.length === 0 && removed.length === 0) {
    return { changed: false, ...summary, note: "The stored list already matches." };
  }
  if (input.dryRun) {
    return { dry_run: true, would_change: true, ...summary };
  }
  await saveUserSettings(client, loaded, { ...loaded.settings, emails: next });
  return { changed: true, ...summary };
}

export interface WebhookTestInput {
  url?: string | undefined;
  fingerprint?: string | undefined;
}

export async function testWebhook(
  client: BeszelWriteClient,
  input: WebhookTestInput,
  onSecrets: (secrets: string[]) => void,
): Promise<Record<string, unknown>> {
  if ((input.url === undefined) === (input.fingerprint === undefined)) {
    throw new ToolError(
      "Pass either url (a Shoutrrr URL) or fingerprint (of a stored webhook), not both.",
    );
  }
  let url: string;
  if (input.url !== undefined) {
    onSecrets([input.url]);
    validateWebhookUrl(input.url);
    url = input.url;
    await client.authenticate();
  } else {
    const loaded = await loadUserSettings(client);
    const stored = webhooksOf(loaded.settings);
    onSecrets(stored);
    const matches = stored.filter((u) => fingerprint(u) === input.fingerprint);
    if (matches.length !== 1) {
      throw new ToolError(
        matches.length === 0
          ? `No stored webhook has the fingerprint ${input.fingerprint}. Use get_notification_settings to see them.`
          : `The fingerprint ${input.fingerprint} matches several stored webhooks; pass the url instead.`,
      );
    }
    url = matches[0] as string;
  }
  const result = await client.beszel(
    "POST",
    "test-notification",
    "send a test notification",
    { body: { url } },
  );
  const tag = label(url, 0);
  if (result.err === false || result.err === undefined) {
    return { sent: true, scheme: tag.scheme, fingerprint: tag.fingerprint };
  }
  return {
    sent: false,
    scheme: tag.scheme,
    fingerprint: tag.fingerprint,
    error:
      typeof result.err === "string"
        ? redact(result.err, [url, ...client.secrets()]).slice(0, 300)
        : "unknown error",
  };
}
