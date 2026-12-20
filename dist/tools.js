import { z } from "zod";
import { statsType } from "./extra-read-tools.js";
import { ensureAuthenticated, getClient, } from "./pocketbase-client.js";
const SYSTEM_ID = /^[a-z0-9]{15}$/;
const CONTAINER_ID = /^[a-fA-F0-9]{12,64}$/;
const paginationSchema = {
    page: z
        .number()
        .int()
        .min(1)
        .default(1)
        .describe("Page number (default: 1)"),
    per_page: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(50)
        .describe("Number of results per page (default: 50)"),
    filter: z
        .string()
        .optional()
        .describe("PocketBase filter string (e.g. \"name ~ 'server'\" or \"status = 'up'\")"),
    sort: z
        .string()
        .optional()
        .describe("Sort order (e.g. \"-created\" for descending by created date)"),
};
const statsPaginationSchema = {
    page: z
        .number()
        .int()
        .min(1)
        .default(1)
        .describe("Page number (default: 1)"),
    per_page: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(100)
        .describe("Number of results per page (default: 100)"),
};
function toolResult(data) {
    const text = JSON.stringify(data, null, 2);
    return {
        content: [{ type: "text", text }],
        structuredContent: data,
    };
}
async function withClient(fn) {
    const client = getClient();
    await ensureAuthenticated(client);
    return fn();
}
export function registerTools(server) {
    server.registerTool("list_systems", {
        title: "List Beszel Systems",
        description: "List all monitored systems in Beszel with their status and metadata.",
        inputSchema: z.object(paginationSchema),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ page, per_page, filter, sort }) => toolResult(await withClient(() => getClient().getList("systems", {
        page,
        perPage: per_page,
        filter,
        sort,
    }))));
    server.registerTool("list_containers", {
        title: "List Beszel Containers",
        description: "List all monitored containers running on Beszel-managed systems.",
        inputSchema: z.object(paginationSchema),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ page, per_page, filter, sort }) => toolResult(await withClient(() => getClient().getList("containers", {
        page,
        perPage: per_page,
        filter,
        sort,
    }))));
    server.registerTool("list_alerts", {
        title: "List Beszel Alerts",
        description: "List all configured alerts in Beszel including thresholds and notification settings.",
        inputSchema: z.object(paginationSchema),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ page, per_page, filter, sort }) => toolResult(await withClient(() => getClient().getList("alerts", {
        page,
        perPage: per_page,
        filter,
        sort,
    }))));
    server.registerTool("list_alert_history", {
        title: "List Beszel Alert History",
        description: "List historical records of triggered alerts in Beszel.",
        inputSchema: z.object(paginationSchema),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ page, per_page, filter, sort }) => toolResult(await withClient(() => getClient().getList("alerts_history", {
        page,
        perPage: per_page,
        filter,
        sort,
    }))));
    server.registerTool("query_system_stats", {
        title: "Query System Statistics",
        description: "Query time-series statistics for a specific system (CPU, memory, disk, network, temperatures, GPU, load). " +
            "Pass type to pick one resolution; without it records of every resolution are mixed.",
        inputSchema: z.object({
            system_id: z
                .string()
                .regex(SYSTEM_ID, "must be a 15 character system id from list_systems")
                .describe("The system ID to query statistics for"),
            type: statsType.optional(),
            start_time: z
                .string()
                .optional()
                .describe("Start time in ISO 8601 format (e.g. 2024-01-01T00:00:00Z)"),
            end_time: z
                .string()
                .optional()
                .describe("End time in ISO 8601 format"),
            ...statsPaginationSchema,
        }),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ system_id, type, start_time, end_time, page, per_page }) => {
        const client = getClient();
        await ensureAuthenticated(client);
        const filters = [`system = '${system_id}'`];
        if (type) {
            filters.push(`type = '${type}'`);
        }
        const timeFilter = client.buildTimeFilter("created", start_time, end_time);
        if (timeFilter) {
            filters.push(timeFilter);
        }
        return toolResult(await client.getList("system_stats", {
            page,
            perPage: per_page,
            filter: filters.join(" && "),
            sort: "-created",
        }));
    });
    server.registerTool("query_container_stats", {
        title: "Query Container Statistics",
        description: "Query time-series statistics (CPU %, memory MB, network bytes) of the containers of a system. " +
            "Beszel stores one record per system and interval holding every container; pass container_id or container_name " +
            "to keep only that container in each record. With only container_id the system is looked up.",
        inputSchema: z.object({
            system_id: z
                .string()
                .regex(SYSTEM_ID, "must be a 15 character system id from list_systems")
                .optional()
                .describe("The system whose containers to query"),
            container_id: z
                .string()
                .regex(CONTAINER_ID, "must be a container id (12 or more hex characters)")
                .optional()
                .describe("Container id as shown by list_containers"),
            container_name: z
                .string()
                .max(200)
                .optional()
                .describe("Container name; keeps only this container in each record"),
            type: statsType.optional(),
            start_time: z
                .string()
                .optional()
                .describe("Start time in ISO 8601 format (e.g. 2024-01-01T00:00:00Z)"),
            end_time: z
                .string()
                .optional()
                .describe("End time in ISO 8601 format"),
            ...statsPaginationSchema,
        }),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ system_id, container_id, container_name, type, start_time, end_time, page, per_page, }) => {
        const client = getClient();
        await ensureAuthenticated(client);
        let systemId = system_id;
        let name = container_name;
        if (container_id) {
            const found = await client.getList("containers", {
                perPage: 1,
                filter: `id = '${container_id.slice(0, 12).toLowerCase()}'`,
            });
            const container = found.items[0];
            if (!container) {
                throw new Error("No container with that id. Use list_containers to see container ids.");
            }
            systemId ??= String(container.system);
            name ??= String(container.name);
        }
        if (!systemId) {
            throw new Error("Pass system_id, or container_id to look the system up.");
        }
        const filters = [`system = '${systemId}'`];
        if (type) {
            filters.push(`type = '${type}'`);
        }
        const timeFilter = client.buildTimeFilter("created", start_time, end_time);
        if (timeFilter) {
            filters.push(timeFilter);
        }
        const result = await client.getList("container_stats", {
            page,
            perPage: per_page,
            filter: filters.join(" && "),
            sort: "-created",
        });
        if (name) {
            result.items = result.items.map((item) => ({
                ...item,
                stats: Array.isArray(item.stats)
                    ? item.stats.filter((s) => s.n === name)
                    : item.stats,
            }));
        }
        return toolResult({ container: name ?? null, ...result });
    });
}
