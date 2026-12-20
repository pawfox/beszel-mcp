export interface ListParams {
  page?: number;
  perPage?: number;
  filter?: string;
  sort?: string;
  expand?: string;
}

export interface PaginatedResult<T = Record<string, unknown>> {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
}

const SESSION_REUSE_MS = 30 * 60 * 1000;

export class PocketBaseClient {
  private token: string | null = null;
  private loggedInAt = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly email?: string,
    private readonly password?: string,
    private readonly apiKey?: string,
  ) {
    if (apiKey) {
      this.token = apiKey;
    }
  }

  async authenticate(force = false): Promise<void> {
    if (this.apiKey) {
      return;
    }
    if (!this.email || !this.password) {
      return;
    }
    if (
      !force &&
      this.token &&
      Date.now() - this.loggedInAt < SESSION_REUSE_MS
    ) {
      return;
    }

    const response = await fetch(
      `${this.baseUrl}/api/collections/users/auth-with-password`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identity: this.email,
          password: this.password,
        }),
      },
    );

    if (!response.ok) {
      throw new Error(
        `Failed to authenticate with Beszel (HTTP ${response.status}). Check BESZEL_EMAIL and BESZEL_PASSWORD.`,
      );
    }

    const data = (await response.json()) as { token?: string };
    this.token = data.token ?? null;
    this.loggedInAt = Date.now();
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    return headers;
  }

  async getList<T = Record<string, unknown>>(
    collection: string,
    params: ListParams = {},
  ): Promise<PaginatedResult<T>> {
    const searchParams = new URLSearchParams();

    searchParams.set("page", String(params.page ?? 1));
    searchParams.set("perPage", String(params.perPage ?? 50));

    if (params.filter) {
      searchParams.set("filter", params.filter);
    }
    if (params.sort) {
      searchParams.set("sort", params.sort);
    }
    if (params.expand) {
      searchParams.set("expand", params.expand);
    }

    const url = `${this.baseUrl}/api/collections/${collection}/records?${searchParams}`;

    let response = await fetch(url, {
      headers: this.getHeaders(),
    });

    if (response.status === 401 && !this.apiKey && this.email && this.password) {
      await response.text().catch(() => "");
      await this.authenticate(true);
      response = await fetch(url, { headers: this.getHeaders() });
    }

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to get records from ${collection}: ${text}`);
    }

    return (await response.json()) as PaginatedResult<T>;
  }

  buildTimeFilter(
    field: string,
    startTime?: string,
    endTime?: string,
  ): string {
    const filters: string[] = [];

    if (startTime) {
      filters.push(`${field} >= '${toPocketBaseDate(startTime, "start_time")}'`);
    }
    if (endTime) {
      filters.push(`${field} <= '${toPocketBaseDate(endTime, "end_time")}'`);
    }

    return filters.join(" && ");
  }
}

function toPocketBaseDate(value: string, field: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`${field} must be an ISO 8601 date-time.`);
  }
  return date.toISOString().replace("T", " ");
}

let client: PocketBaseClient | null = null;

export function getClient(): PocketBaseClient {
  if (client) {
    return client;
  }

  const baseUrl = process.env.BESZEL_URL;
  if (!baseUrl) {
    throw new Error(
      "BESZEL_URL environment variable is required (e.g. http://localhost:8090)",
    );
  }

  client = new PocketBaseClient(
    baseUrl.replace(/\/$/, ""),
    process.env.BESZEL_EMAIL,
    process.env.BESZEL_PASSWORD,
    process.env.BESZEL_TOKEN || undefined,
  );

  return client;
}

export async function ensureAuthenticated(
  pbClient: PocketBaseClient,
): Promise<void> {
  await pbClient.authenticate();
}
