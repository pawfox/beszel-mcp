import { createHash } from "node:crypto";
import { ToolError } from "./errors.js";
/**
 * Notification targets of the logged-in Beszel user.
 *
 * Beszel keeps them in the `user_settings` collection, one record per user
 * (unique index on `user`), field `settings` (JSON). Inside it `webhooks` is a
 * list of Shoutrrr URLs, next to `emails` and many UI preferences
 * (internal/alerts/alerts.go UserNotificationSettings, internal/site/src/types.d.ts
 * UserSettings). Only `webhooks` is touched here; every other key is kept.
 *
 * Webhook URLs usually contain tokens, so nothing in this module ever returns
 * or logs one. Results show the scheme and a short fingerprint instead.
 */
export const MAX_WEBHOOKS = 20;
const MAX_URL_LENGTH = 2048;
const FINGERPRINT = /^[0-9a-f]{6}$/;
export function fingerprint(url) {
    return createHash("sha256").update(url).digest("hex").slice(0, 6);
}
export function schemeOf(url) {
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
    return match?.[1]?.toLowerCase() ?? "?";
}
export function label(url, index) {
    return { index, scheme: schemeOf(url), fingerprint: fingerprint(url) };
}
/**
 * Schemes Beszel can send to: the Shoutrrr services of Beszel v0.21.2 and current
 * main (Shoutrrr v0.23 to v0.26; the service map is identical in all of them).
 * Beszel hands the URL to Shoutrrr (nicholas-fedor/shoutrrr,
 * pkg/router/servicemap.go), which picks the service by the part of the scheme
 * before the first "+". Those are the keys of its service map, except `logger`:
 * Beszel never calls shoutrrr.SetLogger, so a `logger://` URL writes into the void.
 */
const SERVICE_SCHEMES = [
    "bark",
    "discord",
    "generic",
    "gotify",
    "googlechat",
    "hangouts",
    "homeassistant",
    "ifttt",
    "join",
    "lark",
    "matrix",
    "mattermost",
    "mqtt",
    "mqtts",
    "notifiarr",
    "ntfy",
    "opsgenie",
    "pagerduty",
    "pushbullet",
    "pushover",
    "rocketchat",
    "signal",
    "signalgrid",
    "slack",
    "smtp",
    "teams",
    "telegram",
    "twilio",
    "wecom",
    "xmpp",
    "xmpps",
    "zulip",
];
/**
 * Only `generic` and `notifiarr` accept a `+` suffix ("custom URLs": the part
 * after the plus is the real URL scheme of the endpoint). Every other
 * `service+x` makes Shoutrrr fail, so it is refused here. `http` is allowed:
 * Beszel sends it as is (to public hosts for non-admin users, to any host for
 * admins), so the endpoint then gets the alert text without TLS.
 */
const CUSTOM_URL_SERVICES = ["generic", "notifiarr"];
const CUSTOM_URL_SUFFIXES = ["http", "https"];
export const ALLOWED_WEBHOOK_SCHEMES = [
    ...SERVICE_SCHEMES,
    ...CUSTOM_URL_SERVICES.flatMap((service) => CUSTOM_URL_SUFFIXES.map((suffix) => `${service}+${suffix}`)),
].sort();
/** `scheme` is the part before `://`, compared case-insensitively. */
export function isAllowedWebhookScheme(scheme) {
    return ALLOWED_WEBHOOK_SCHEMES.includes(scheme.toLowerCase());
}
/**
 * Check that a string can be a Shoutrrr URL. The error never includes the URL.
 */
export function validateWebhookUrl(url) {
    if (url.length === 0 || url.length > MAX_URL_LENGTH) {
        throw new ToolError(`A webhook URL must be 1 to ${MAX_URL_LENGTH} characters long.`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f]/.test(url)) {
        throw new ToolError("A webhook URL must not contain spaces or control characters.");
    }
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        throw new ToolError("A webhook URL must be a Shoutrrr URL such as ntfy://host/topic or generic+https://host/path.");
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        throw new ToolError("Plain http(s) URLs are not Shoutrrr URLs and Beszel could not send to them. " +
            "Use a service scheme, for example generic+https://host/path or ntfy://host/topic.");
    }
    if (!url.includes("://")) {
        throw new ToolError("A webhook URL must look like scheme://..., for example ntfy://host/topic.");
    }
    // Judge only the part before "://"; the error does not repeat any of the value.
    if (!isAllowedWebhookScheme(url.slice(0, url.indexOf("://")))) {
        throw new ToolError("This URL scheme is not one Beszel can send to. Allowed schemes: " +
            `${ALLOWED_WEBHOOK_SCHEMES.join(", ")}.`);
    }
}
/** Read the `webhooks` list out of a stored settings object. */
export function webhooksOf(settings) {
    const raw = settings.webhooks;
    if (raw === undefined || raw === null) {
        return [];
    }
    if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string")) {
        throw new ToolError("The stored webhooks setting has an unexpected format; refusing to change it.");
    }
    return raw;
}
function unique(urls) {
    return [...new Set(urls)];
}
/**
 * Compute the new list. `remove` entries may be a full URL or the 6 digit
 * fingerprint shown in earlier results; every entry must match something.
 */
export function applyMode(mode, current, requested) {
    if (mode === "replace") {
        return unique(requested);
    }
    if (requested.length === 0) {
        throw new ToolError(`mode "${mode}" needs at least one entry in urls.`);
    }
    if (mode === "add") {
        return unique([...current, ...requested]);
    }
    const drop = new Set();
    for (const entry of requested) {
        const matches = FINGERPRINT.test(entry)
            ? current.filter((url) => fingerprint(url) === entry)
            : current.filter((url) => url === entry);
        if (matches.length === 0) {
            throw new ToolError(FINGERPRINT.test(entry)
                ? `No stored webhook has the fingerprint ${entry}; nothing was changed.`
                : `One of the URLs to remove is not in the stored list (fingerprint ${fingerprint(entry)}); nothing was changed.`);
        }
        for (const match of matches) {
            drop.add(match);
        }
    }
    return current.filter((url) => !drop.has(url));
}
/**
 * Replace, extend or shrink the webhook list. `onSecrets` is told about every
 * URL that is read or about to be written, so the caller can scrub them from
 * error messages.
 */
export async function setWebhooks(client, input, onSecrets) {
    if (input.urls.length > MAX_WEBHOOKS) {
        throw new ToolError(`At most ${MAX_WEBHOOKS} webhook URLs are allowed.`);
    }
    if (input.mode !== "remove") {
        input.urls.forEach(validateWebhookUrl);
    }
    const userId = await client.authenticate();
    const found = await client.list("user_settings", { filter: `user='${userId}'`, perPage: 2 }, "read notification settings");
    const record = found.items[0];
    let settings = {};
    if (record && record.settings !== null && record.settings !== undefined) {
        if (typeof record.settings !== "object" || Array.isArray(record.settings)) {
            throw new ToolError("The stored user settings have an unexpected format; refusing to change them.");
        }
        settings = record.settings;
    }
    const current = webhooksOf(settings);
    // From here on the stored URLs are secrets too.
    // (Entries to remove may be bare fingerprints, which are not secrets.)
    onSecrets([...input.urls.filter((u) => u.includes("://")), ...current]);
    const next = applyMode(input.mode, current, input.urls);
    if (next.length > MAX_WEBHOOKS) {
        throw new ToolError(`At most ${MAX_WEBHOOKS} webhook URLs are allowed.`);
    }
    const added = next.filter((url) => !current.includes(url)).length;
    const removed = current.filter((url) => !next.includes(url)).length;
    const summary = {
        mode: input.mode,
        added,
        removed,
        webhooks: next.map(label),
    };
    if (added === 0 && removed === 0) {
        return { changed: false, ...summary, note: "The stored list already matches." };
    }
    if (input.dryRun) {
        return { dry_run: true, would_change: true, ...summary };
    }
    const newSettings = { ...settings, webhooks: next };
    if (record && typeof record.id === "string") {
        await client.update("user_settings", record.id, { settings: newSettings }, "save notification settings");
    }
    else {
        await client.create("user_settings", { user: userId, settings: newSettings }, "save notification settings");
    }
    return { changed: true, ...summary };
}
