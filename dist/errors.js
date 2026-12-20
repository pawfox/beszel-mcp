/**
 * Error handling shared by the write tools.
 *
 * Write tools never surface raw PocketBase response bodies: PocketBase echoes
 * request data in validation errors and webhook URLs can contain secrets.
 */
/** Error with a message that is safe to hand to the MCP caller as-is. */
export class ToolError extends Error {
    constructor(message) {
        super(message);
        this.name = "ToolError";
    }
}
/** A non-2xx answer from PocketBase, reduced to what is safe to show. */
export class PocketBaseError extends ToolError {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
        this.name = "PocketBaseError";
    }
}
const MAX_DETAIL_LENGTH = 200;
function clip(text) {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > MAX_DETAIL_LENGTH
        ? `${flat.slice(0, MAX_DETAIL_LENGTH)}…`
        : flat;
}
/**
 * Pull "field: message" pairs out of a PocketBase validation error. Only the
 * messages PocketBase generates are used, never submitted values.
 */
function validationDetails(data) {
    if (!data || typeof data !== "object") {
        return [];
    }
    const details = [];
    for (const [field, entry] of Object.entries(data)) {
        if (entry &&
            typeof entry === "object" &&
            typeof entry.message === "string") {
            details.push(`${clip(field)}: ${clip(entry.message)}`);
        }
    }
    return details.slice(0, 5);
}
/** Build a short, secret-free description of a failed PocketBase request. */
export function describePocketBaseFailure(action, status, rawBody) {
    let data;
    try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === "object") {
            data = parsed.data;
        }
    }
    catch {
        // Not JSON (for example a proxy error page): ignore the body entirely.
    }
    const details = validationDetails(data);
    const detail = details.length > 0 ? ` (${details.join("; ")})` : "";
    switch (status) {
        case 400:
            return new PocketBaseError(status, `Beszel rejected the request to ${action} (400 Bad Request)${detail}. ` +
                "Check the values.");
        case 401:
            return new PocketBaseError(status, `Beszel refused to ${action} (401): not authenticated. ` +
                "Check BESZEL_EMAIL and BESZEL_PASSWORD.");
        case 403:
            return new PocketBaseError(status, `Beszel refused to ${action} (403 Forbidden): this account may not change that record. ` +
                "Alerts and settings are per user, and the account needs access to the system.");
        case 404:
            return new PocketBaseError(status, `Beszel could not find the record to ${action} (404 Not Found). ` +
                "It may belong to another user, or it was already deleted.");
        case 429:
            return new PocketBaseError(status, `Beszel is rate limiting requests (429 Too Many Requests) while trying to ${action}. ` +
                "Wait a minute and try again.");
        default:
            return new PocketBaseError(status, `Beszel failed to ${action} (HTTP ${status}).`);
    }
}
/**
 * Replace every occurrence of each secret in `text`. Used on the final error
 * message as a second line of defence, in case a secret slipped into an
 * unexpected place such as a network error message.
 */
export function redact(text, secrets) {
    let out = text;
    for (const secret of secrets) {
        if (secret.length >= 4) {
            out = out.split(secret).join("***");
        }
    }
    return out;
}
