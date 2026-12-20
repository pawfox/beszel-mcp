import { z } from "zod";
import { decodeContainerStats, decodeSystem, decodeSystemStats, slimList } from "./decode.js";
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
        .default(60)
        .describe("Number of results per page (default: 60)"),
};
const detailField = z
    .enum(["summary", "raw"])
    .default("summary")
    .describe('summary (default): decoded, readable values. raw: the records exactly as Beszel stores them (large, short field names).');
function toolResult(data) {
    const shaped = data && typeof data === "object" && !Array.isArray(data)
        ? slimList(data)
        : data;
    return {
        content: [{ type: "text", text: JSON.stringify(shaped) }],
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
        description: "List monitored systems with status and current usage (CPU, memory, disk, load, temperature, uptime, agent version, container and service counts). " +
            "Use get_system for one system's hardware details.",
        inputSchema: z.object({ ...paginationSchema, detail: detailField }),
        annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
    }, async ({ page, per_page, filter, sort, detail }) => {
        const result = await withClient(() => getClient().getList("systems", {
            page,
            perPage: per_page,
            filter,
            sort,
        }));
        if (detail === "raw") {
            return toolResult(result);
        }
        return toolResult({
            page: result.page,
            totalItems: result.totalItems,
            totalPages: result.totalPages,
            items: result.items.map(decodeSystem),
        });
    });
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
        description: "Query time-series statistics for a specific system (CPU, memory, disk, disk I/O, network, load, temperature, GPU), newest first. " +
            "type picks the resolution (default 1m = last hour); use 120m or 480m for days or weeks.",
        inputSchema: z.object({
            system_id: z
                .string()
                .regex(SYSTEM_ID, "must be a 15 character system id from list_systems")
                .describe("The system ID to query statistics for"),
            type: statsType.default("1m"),
            detail: detailField,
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
    }, async ({ system_id, type, detail, start_time, end_time, page, per_page }) => {
        const client = getClient();
        await ensureAuthenticated(client);
        const filters = [`system = '${system_id}'`, `type = '${type}'`];
        const timeFilter = client.buildTimeFilter("created", start_time, end_time);
        if (timeFilter) {
            filters.push(timeFilter);
        }
        const result = await client.getList("system_stats", {
            page,
            perPage: per_page,
            filter: filters.join(" && "),
            sort: "-created",
        });
        if (detail === "raw") {
            return toolResult(result);
        }
        return toolResult({
            system: system_id,
            type,
            page: result.page,
            totalItems: result.totalItems,
            totalPages: result.totalPages,
            items: result.items.map((item) => ({
                created: item.created,
                ...decodeSystemStats(item.stats),
            })),
        });
    });
    server.registerTool("query_container_stats", {
        title: "Query Container Statistics",
        description: "Query time-series statistics (CPU %, memory MB, network MB/s) of the containers of a system, newest first. " +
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
            type: statsType.default("1m"),
            detail: detailField,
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
    }, async ({ system_id, container_id, container_name, type, detail, start_time, end_time, page, per_page, }) => {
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
        const filters = [`system = '${systemId}'`, `type = '${type}'`];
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
        if (detail === "raw") {
            return toolResult({ container: name ?? null, ...result });
        }
        return toolResult({
            system: systemId,
            container: name ?? null,
            type,
            page: result.page,
            totalItems: result.totalItems,
            totalPages: result.totalPages,
            items: result.items.map((item) => ({
                created: item.created,
                containers: decodeContainerStats(item.stats),
            })),
        });
    });
}
