import {
  ToolError,
  describePocketBaseFailure,
} from "./errors.js";

/**
 * Small PocketBase client for the write tools.
 *
 * It is separate from the read client on purpose: it authenticates strictly
 * (no anonymous fallback), remembers the logged-in user's id, and turns every
 * failure into a ToolError without raw response bodies.
 */

export type RecordData = Record<string, unknown>;

export interface ListResult {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: RecordData[];
}

export interface ListOptions {
  filter?: string | undefined;
  fields?: string | undefined;
  sort?: string | undefined;
  expand?: string | undefined;
  page?: number | undefined;
  perPage?: number | undefined;
}

export type QueryParams = Record<string, string | number | boolean | undefined>;

const REQUEST_TIMEOUT_MS = 15_000;
const SESSION_REUSE_MS = 30 * 60 * 1000;

function decodeTokenUserId(token: string): string | null {
  const part = token.split(".")[1];
  if (!part) {
    return null;
  }
  try {
    const payload = JSON.parse(
      Buffer.from(part, "base64url").toString("utf8"),
    ) as { id?: unknown; type?: unknown };
    return typeof payload.id === "string" && RECORD_ID.test(payload.id)
      ? payload.id
      : null;
  } catch {
    return null;
  }
}

/** PocketBase record ids are 15 characters of [a-z0-9]. */
export const RECORD_ID = /^[a-z0-9]{15}$/;
export const LOOSE_RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class BeszelWriteClient {
  private token: string | null = null;
  private userId: string | null = null;
  private loggedInAt = 0;
  private reusedSession = false;

  constructor(
    private readonly baseUrl: string,
    private readonly email: string | undefined,
    private readonly password: string | undefined,
    private readonly apiKey: string | undefined = undefined,
  ) {}

  /** Values that must never appear in tool output or error messages. */
  secrets(): string[] {
    return [this.password, this.token, this.apiKey].filter(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
  }

  /**
   * Log in and return the id of the logged-in user. Write tools always act on
   * behalf of this user; the id is never taken from tool arguments.
   */
  async authenticate(): Promise<string> {
    if (this.apiKey) {
      const id = decodeTokenUserId(this.apiKey);
      if (!id) {
        throw new ToolError(
          "BESZEL_TOKEN is not a Beszel API key (expected a user auth token).",
        );
      }
      this.token = this.apiKey;
      this.userId = id;
      this.reusedSession = false;
      return id;
    }
    if (!this.email || !this.password) {
      throw new ToolError(
        "This tool needs a Beszel login: set BESZEL_EMAIL and BESZEL_PASSWORD (or BESZEL_TOKEN with an API key).",
      );
    }
    if (
      this.token &&
      this.userId &&
      Date.now() - this.loggedInAt < SESSION_REUSE_MS
    ) {
      this.reusedSession = true;
      return this.userId;
    }
    return this.login();
  }

  private async login(): Promise<string> {
    if (!this.email || !this.password) {
      throw new ToolError(
        "This tool needs a Beszel login: set BESZEL_EMAIL and BESZEL_PASSWORD (or BESZEL_TOKEN with an API key).",
      );
    }
    this.token = null;
    this.userId = null;

    const response = await this.fetchSafe(
      `${this.baseUrl}/api/collections/users/auth-with-password`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identity: this.email, password: this.password }),
      },
      "log in",
    );

    if (!response.ok) {
      throw new ToolError(
        `Beszel login failed (HTTP ${response.status}). Check BESZEL_EMAIL and BESZEL_PASSWORD.`,
      );
    }

    let data: { token?: unknown; record?: { id?: unknown } };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      throw new ToolError("Beszel login returned an unreadable answer.");
    }
    const id = data.record?.id;
    if (
      typeof data.token !== "string" ||
      typeof id !== "string" ||
      !RECORD_ID.test(id)
    ) {
      throw new ToolError("Beszel login returned an unexpected answer.");
    }

    this.token = data.token;
    this.userId = id;
    this.loggedInAt = Date.now();
    this.reusedSession = false;
    return id;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async fetchSafe(
    url: string,
    init: RequestInit,
    action: string,
  ): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // Network error messages can contain the URL; keep them out.
      throw new ToolError(
        `Could not reach Beszel to ${action}. Check BESZEL_URL and that the server is running.`,
      );
    }
  }

  private async send(
    method: string,
    path: string,
    body: RecordData | undefined,
    action: string,
  ): Promise<RecordData> {
    if (!this.token) {
      throw new ToolError("Internal error: not authenticated.");
    }
    const doFetch = () =>
      this.fetchSafe(
        `${this.baseUrl}${path}`,
        {
          method,
          headers: this.headers(),
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        action,
      );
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
      return (await response.json()) as RecordData;
    } catch {
      throw new ToolError(`Beszel returned an unreadable answer to ${action}.`);
    }
  }

  async list(
    collection: string,
    options: ListOptions,
    action: string,
  ): Promise<ListResult> {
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
    const result = await this.send(
      "GET",
      `/api/collections/${collection}/records?${params}`,
      undefined,
      action,
    );
    if (!Array.isArray(result.items)) {
      throw new ToolError(`Beszel returned an unexpected list for ${action}.`);
    }
    return result as unknown as ListResult;
  }

  async view(
    collection: string,
    id: string,
    action: string,
  ): Promise<RecordData> {
    this.assertId(id);
    return this.send(
      "GET",
      `/api/collections/${collection}/records/${id}`,
      undefined,
      action,
    );
  }

  beszel(
    method: "GET" | "POST" | "DELETE",
    endpoint: string,
    action: string,
    options: { query?: QueryParams; body?: RecordData } = {},
  ): Promise<RecordData> {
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

  create(
    collection: string,
    body: RecordData,
    action: string,
  ): Promise<RecordData> {
    return this.send(
      "POST",
      `/api/collections/${collection}/records`,
      body,
      action,
    );
  }

  update(
    collection: string,
    id: string,
    body: RecordData,
    action: string,
  ): Promise<RecordData> {
    this.assertId(id);
    return this.send(
      "PATCH",
      `/api/collections/${collection}/records/${id}`,
      body,
      action,
    );
  }

  async remove(collection: string, id: string, action: string): Promise<void> {
    this.assertId(id);
    await this.send(
      "DELETE",
      `/api/collections/${collection}/records/${id}`,
      undefined,
      action,
    );
  }

  private assertId(id: string): void {
    if (!LOOSE_RECORD_ID.test(id)) {
      throw new ToolError("Invalid record id.");
    }
  }
}

let writeClient: BeszelWriteClient | null = null;

export function getWriteClient(): BeszelWriteClient {
  if (writeClient) {
    return writeClient;
  }
  const baseUrl = process.env.BESZEL_URL;
  if (!baseUrl) {
    throw new ToolError(
      "BESZEL_URL environment variable is required (e.g. http://localhost:8090)",
    );
  }
  writeClient = new BeszelWriteClient(
    baseUrl.replace(/\/$/, ""),
    process.env.BESZEL_EMAIL,
    process.env.BESZEL_PASSWORD,
    process.env.BESZEL_TOKEN || undefined,
  );
  return writeClient;
}

/** Forget the cached client (used by tests after changing the environment). */
export function resetWriteClient(): void {
  writeClient = null;
}
