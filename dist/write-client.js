import { ToolError, describePocketBaseFailure, } from "./errors.js";
const REQUEST_TIMEOUT_MS = 15_000;
const SESSION_REUSE_MS = 30 * 60 * 1000;
function decodeTokenUserId(token) {
    const part = token.split(".")[1];
    if (!part) {
        return null;
    }
    try {
        const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
        return typeof payload.id === "string" && RECORD_ID.test(payload.id)
            ? payload.id
            : null;
    }
    catch {
        return null;
    }
}
/** PocketBase record ids are 15 characters of [a-z0-9]. */
export const RECORD_ID = /^[a-z0-9]{15}$/;
export const LOOSE_RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
export class BeszelWriteClient {
    baseUrl;
    email;
    password;
    apiKey;
    token = null;
    userId = null;
    loggedInAt = 0;
    reusedSession = false;
    constructor(baseUrl, email, password, apiKey = undefined) {
        this.baseUrl = baseUrl;
        this.email = email;
        this.password = password;
        this.apiKey = apiKey;
    }
    /** Values that must never appear in tool output or error messages. */
    secrets() {
        return [this.password, this.token, this.apiKey].filter((v) => typeof v === "string" && v.length > 0);
    }
    /**
     * Log in and return the id of the logged-in user. Write tools always act on
     * behalf of this user; the id is never taken from tool arguments.
     */
    async authenticate() {
        if (this.apiKey) {
            const id = decodeTokenUserId(this.apiKey);
            if (!id) {
                throw new ToolError("BESZEL_TOKEN is not a Beszel API key (expected a user auth token).");
            }
            this.token = this.apiKey;
            this.userId = id;
            this.reusedSession = false;
            return id;
        }
        if (!this.email || !this.password) {
            throw new ToolError("This tool needs a Beszel login: set BESZEL_EMAIL and BESZEL_PASSWORD (or BESZEL_TOKEN with an API key).");
        }
        if (this.token &&
            this.userId &&
            Date.now() - this.loggedInAt < SESSION_REUSE_MS) {
            this.reusedSession = true;
            return this.userId;
        }
        return this.login();
    }
    async login() {
        if (!this.email || !this.password) {
            throw new ToolError("This tool needs a Beszel login: set BESZEL_EMAIL and BESZEL_PASSWORD (or BESZEL_TOKEN with an API key).");
        }
        this.token = null;
        this.userId = null;
        const response = await this.fetchSafe(`${this.baseUrl}/api/collections/users/auth-with-password`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ identity: this.email, password: this.password }),
        }, "log in");
        if (!response.ok) {
            throw new ToolError(`Beszel login failed (HTTP ${response.status}). Check BESZEL_EMAIL and BESZEL_PASSWORD.`);
        }
        let data;
        try {
            data = (await response.json());
        }
        catch {
            throw new ToolError("Beszel login returned an unreadable answer.");
        }
        const id = data.record?.id;
        if (typeof data.token !== "string" ||
            typeof id !== "string" ||
            !RECORD_ID.test(id)) {
            throw new ToolError("Beszel login returned an unexpected answer.");
        }
        this.token = data.token;
        this.userId = id;
        this.loggedInAt = Date.now();
        this.reusedSession = false;
        return id;
    }
    headers() {
        const headers = {
            "Content-Type": "application/json",
        };
        if (this.token) {
            headers.Authorization = `Bearer ${this.token}`;
        }
        return headers;
    }
    async fetchSafe(url, init, action) {
        try {
            return await fetch(url, {
                ...init,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        }
        catch {
            // Network error messages can contain the URL; keep them out.
            throw new ToolError(`Could not reach Beszel to ${action}. Check BESZEL_URL and that the server is running.`);
        }
    }
    async send(method, path, body, action) {
        if (!this.token) {
            throw new ToolError("Internal error: not authenticated.");
        }
        const doFetch = () => this.fetchSafe(`${this.baseUrl}${path}`, {
            method,
            headers: this.headers(),
            body: body === undefined ? undefined : JSON.stringify(body),
        }, action);
        let response = await doFetch();
        if (response.status === 401 && this.reusedSession && !this.apiKey) {
            await response.text().catch(() => "");
            this.reusedSession = false;
            await this.login();
            response = await doFetch();
        }
        if (!response.ok) {
            const text = await response.text().catch(() => "");
            throw describePocketBaseFailure(action, response.status, text);
        }
        if (response.status === 204) {
            return {};
        }
        try {
            return (await response.json());
        }
        catch {
            throw new ToolError(`Beszel returned an unreadable answer to ${action}.`);
        }
    }
    async list(collection, options, action) {
        const params = new URLSearchParams();
        params.set("page", String(options.page ?? 1));
        params.set("perPage", String(options.perPage ?? 100));
        if (options.filter) {
            params.set("filter", options.filter);
        }
        if (options.fields) {
            params.set("fields", options.fields);
        }
        if (options.sort) {
            params.set("sort", options.sort);
        }
        if (options.expand) {
            params.set("expand", options.expand);
        }
        const result = await this.send("GET", `/api/collections/${collection}/records?${params}`, undefined, action);
        if (!Array.isArray(result.items)) {
            throw new ToolError(`Beszel returned an unexpected list for ${action}.`);
        }
        return result;
    }
    async view(collection, id, action) {
        this.assertId(id);
        return this.send("GET", `/api/collections/${collection}/records/${id}`, undefined, action);
    }
    beszel(method, endpoint, action, options = {}) {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(options.query ?? {})) {
            if (value !== undefined) {
                params.set(key, String(value));
            }
        }
        const encoded = params.toString();
        const qs = encoded ? `?${encoded}` : "";
        return this.send(method, `/api/beszel/${endpoint}${qs}`, options.body, action);
    }
    create(collection, body, action) {
        return this.send("POST", `/api/collections/${collection}/records`, body, action);
    }
    update(collection, id, body, action) {
        this.assertId(id);
        return this.send("PATCH", `/api/collections/${collection}/records/${id}`, body, action);
    }
    async remove(collection, id, action) {
        this.assertId(id);
        await this.send("DELETE", `/api/collections/${collection}/records/${id}`, undefined, action);
    }
    assertId(id) {
        if (!LOOSE_RECORD_ID.test(id)) {
            throw new ToolError("Invalid record id.");
        }
    }
}
let writeClient = null;
export function getWriteClient() {
    if (writeClient) {
        return writeClient;
    }
    const baseUrl = process.env.BESZEL_URL;
    if (!baseUrl) {
        throw new ToolError("BESZEL_URL environment variable is required (e.g. http://localhost:8090)");
    }
    writeClient = new BeszelWriteClient(baseUrl.replace(/\/$/, ""), process.env.BESZEL_EMAIL, process.env.BESZEL_PASSWORD, process.env.BESZEL_TOKEN || undefined);
    return writeClient;
}
/** Forget the cached client (used by tests after changing the environment). */
export function resetWriteClient() {
    writeClient = null;
}
