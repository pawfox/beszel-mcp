import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * In-process stand-in for the parts of Beszel's PocketBase API that the write
 * tools use. It mimics the rules from henrygd/beszel internal/hub/collections.go:
 * records of `alerts` and `user_settings` belong to the logged-in user, the
 * alert `name` is a fixed select, `min` is an integer up to 60, and
 * (user, system, name) is unique. It never touches a real Beszel.
 */

export const USER_ID = "user00000000001";
export const OTHER_USER_ID = "user00000000002";
export const EMAIL = "tester@example.invalid";
export const PASSWORD = "correct-horse-battery";
export const TOKEN = "fake-session-token-123456";

const ALERT_NAMES = [
  "Status",
  "CPU",
  "Memory",
  "Disk",
  "Temperature",
  "Bandwidth",
  "GPU",
  "LoadAvg1",
  "LoadAvg5",
  "LoadAvg15",
  "Battery",
  "ContainerHealth",
  "SystemdFailed",
  "CPUIOWait",
  "CPUSteal",
  "NetworkMonitorLoss",
  "NetworkMonitorCert",
  "Inodes",
  "Reboot",
];

type Rec = Record<string, unknown> & { id: string };

export interface LoggedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown> | undefined;
}

export interface Injected {
  method: string;
  /** Substring the request path must contain. */
  path: string;
  status: number;
  body?: unknown;
}

export class FakeBeszel {
  private server: Server | undefined;
  url = "";
  requests: LoggedRequest[] = [];
  injected: Injected[] = [];
  /** Runs once, right before the next alert POST is handled. */
  beforeAlertCreate: (() => void) | undefined;

  systems: Rec[] = [];
  alerts: Rec[] = [];
  userSettings: Rec[] = [];
  private counter = 0;

  reset(): void {
    this.requests = [];
    this.injected = [];
    this.beforeAlertCreate = undefined;
    this.counter = 0;
    this.systems = [
      { id: "sysa00000000001", name: "HaOS", users: [USER_ID] },
      { id: "sysb00000000002", name: "Unraid", users: [USER_ID] },
      { id: "sysc00000000003", name: "Oracle", users: [USER_ID] },
      { id: "sysd00000000004", name: "Twin", users: [USER_ID] },
      { id: "syse00000000005", name: "Twin", users: [USER_ID] },
      { id: "sysf00000000006", name: "Foreign", users: [OTHER_USER_ID] },
    ];
    this.alerts = [];
    this.userSettings = [
      {
        id: "sett00000000001",
        user: USER_ID,
        settings: { chartTime: "1h", emails: [EMAIL], unitNet: 1 },
      },
    ];
  }

  newId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${String(this.counter).padStart(15 - prefix.length, "0")}`;
  }

  addAlert(rec: Omit<Rec, "id"> & { id?: string }): Rec {
    const full = {
      triggered: false,
      ...rec,
      id: rec.id ?? this.newId("alrt"),
    } as Rec;
    this.alerts.push(full);
    return full;
  }

  /** Requests that are not the login. */
  get apiRequests(): LoggedRequest[] {
    return this.requests.filter((r) => !r.path.includes("auth-with-password"));
  }

  writes(): LoggedRequest[] {
    return this.requests.filter((r) => r.method !== "GET" && !r.path.includes("auth-with-password"));
  }

  async start(): Promise<void> {
    this.reset();
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = undefined;
  }

  private async readBody(
    req: IncomingMessage,
  ): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  }

  private async handle(
    req: IncomingMessage,
    res: import("node:http").ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    const body = await this.readBody(req);
    this.requests.push({ method, path: url.pathname, query: url.searchParams, body });

    const send = (status: number, data?: unknown) => {
      res.statusCode = status;
      if (data === undefined) {
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    };

    const injectedAt = this.injected.findIndex(
      (i) => i.method === method && url.pathname.includes(i.path),
    );
    if (injectedAt >= 0) {
      const [hit] = this.injected.splice(injectedAt, 1);
      send(hit?.status ?? 500, hit?.body);
      return;
    }

    if (url.pathname === "/api/collections/users/auth-with-password") {
      if (body?.identity === EMAIL && body?.password === PASSWORD) {
        send(200, { token: TOKEN, record: { id: USER_ID, email: EMAIL } });
      } else {
        send(400, {
          message: `Failed to authenticate. identity=${String(body?.identity)} password=${String(body?.password)}`,
          data: {},
        });
      }
      return;
    }

    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      send(401, { message: "The request requires valid record authorization token." });
      return;
    }

    const match = /^\/api\/collections\/([a-z_]+)\/records(?:\/([a-z0-9]+))?$/.exec(url.pathname);
    if (!match) {
      send(404, { message: "Not found." });
      return;
    }
    const [, collection, id] = match;
    if (collection === "systems" && method === "GET") {
      this.list(send, this.systems.filter((s) => (s.users as string[]).includes(USER_ID)), url);
    } else if (collection === "alerts") {
      this.alertsApi(send, method, id, url, body);
    } else if (collection === "user_settings") {
      this.settingsApi(send, method, id, url, body);
    } else {
      send(404, { message: "Not found." });
    }
  }

  private pick(rec: Rec, url: URL): Rec {
    const fields = url.searchParams.get("fields");
    if (!fields) {
      return rec;
    }
    const wanted = fields.split(",");
    return Object.fromEntries(
      Object.entries(rec).filter(([k]) => wanted.includes(k)),
    ) as Rec;
  }

  private list(send: (s: number, d?: unknown) => void, all: Rec[], url: URL): void {
    let items = all;
    const filter = url.searchParams.get("filter");
    if (filter) {
      for (const clause of filter.split(" && ")) {
        const m = /^([a-z]+)='([^']*)'$/.exec(clause.trim());
        if (!m) {
          send(400, { message: "Something went wrong while processing your request. Invalid filter.", data: {} });
          return;
        }
        const [, field, value] = m;
        items = items.filter((r) => r[field as string] === value);
      }
    }
    const perPage = Number(url.searchParams.get("perPage") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    send(200, {
      page,
      perPage,
      totalItems: items.length,
      totalPages: Math.max(1, Math.ceil(items.length / perPage)),
      items: slice.map((r) => this.pick(r, url)),
    });
  }

  private alertsApi(
    send: (s: number, d?: unknown) => void,
    method: string,
    id: string | undefined,
    url: URL,
    body: Record<string, unknown> | undefined,
  ): void {
    const own = this.alerts.filter((a) => a.user === USER_ID);
    if (method === "GET" && !id) {
      this.list(send, own, url);
    } else if (method === "POST" && !id) {
      this.beforeAlertCreate?.();
      this.beforeAlertCreate = undefined;
      const own = this.alerts.filter((a) => a.user === USER_ID);
      const problems: Record<string, unknown> = {};
      if (body?.user !== USER_ID) {
        send(400, { message: "Failed to create record.", data: { user: { code: "validation_invalid_user", message: "Invalid value." } } });
        return;
      }
      const system = this.systems.find((s) => s.id === body.system);
      if (!system || !(system.users as string[]).includes(USER_ID)) {
        problems.system = { code: "validation_invalid_system", message: "Invalid value." };
      }
      if (!ALERT_NAMES.includes(String(body.name))) {
        problems.name = { code: "validation_invalid_name", message: "Invalid value." };
      }
      if (typeof body.min === "number" && (body.min > 60 || !Number.isInteger(body.min))) {
        problems.min = { code: "validation_max_number_constraint", message: "Must be no greater than 60." };
      }
      if (own.some((a) => a.system === body.system && a.name === body.name)) {
        problems.name = { code: "validation_not_unique", message: "Value must be unique." };
      }
      if (Object.keys(problems).length > 0) {
        send(400, { message: "Failed to create record.", data: problems });
        return;
      }
      const rec = this.addAlert({
        user: USER_ID,
        system: body.system,
        name: body.name,
        value: body.value ?? 0,
        min: body.min ?? 0,
      } as Omit<Rec, "id">);
      send(200, { ...rec, collectionName: "alerts" });
    } else if (method === "PATCH" && id) {
      const rec = own.find((a) => a.id === id);
      if (!rec) {
        send(404, { message: "The requested resource wasn't found.", data: {} });
        return;
      }
      if ("user" in (body ?? {}) || "system" in (body ?? {}) || "name" in (body ?? {})) {
        send(400, { message: "Failed to update record.", data: {} });
        return;
      }
      Object.assign(rec, body);
      send(200, rec);
    } else if (method === "DELETE" && id) {
      const at = this.alerts.findIndex((a) => a.id === id && a.user === USER_ID);
      if (at < 0) {
        send(404, { message: "The requested resource wasn't found.", data: {} });
        return;
      }
      this.alerts.splice(at, 1);
      send(204);
    } else {
      send(404, { message: "Not found." });
    }
  }

  private settingsApi(
    send: (s: number, d?: unknown) => void,
    method: string,
    id: string | undefined,
    url: URL,
    body: Record<string, unknown> | undefined,
  ): void {
    const own = this.userSettings.filter((s) => s.user === USER_ID);
    if (method === "GET" && !id) {
      this.list(send, own, url);
    } else if (method === "POST" && !id) {
      if (body?.user !== USER_ID || own.length > 0) {
        send(400, { message: "Failed to create record.", data: { user: { code: "validation_not_unique", message: "Value must be unique." } } });
        return;
      }
      const rec = { id: this.newId("sett"), user: USER_ID, settings: body.settings } as Rec;
      this.userSettings.push(rec);
      send(200, rec);
    } else if (method === "PATCH" && id) {
      const rec = own.find((s) => s.id === id);
      if (!rec) {
        send(404, { message: "The requested resource wasn't found.", data: {} });
        return;
      }
      Object.assign(rec, body);
      send(200, rec);
    } else {
      // user_settings has no delete rule in Beszel.
      send(404, { message: "Not found." });
    }
  }
}
