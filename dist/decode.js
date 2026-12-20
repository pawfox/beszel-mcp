const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
function num(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function round(value, digits = 2) {
    if (value === undefined) {
        return undefined;
    }
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}
function arr(value) {
    return Array.isArray(value) && value.every((v) => typeof v === "number")
        ? value
        : undefined;
}
function obj(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : undefined;
}
function prune(out) {
    for (const [key, value] of Object.entries(out)) {
        if (value === undefined ||
            value === null ||
            (typeof value === "object" && Object.keys(value).length === 0)) {
            delete out[key];
        }
    }
    return out;
}
export function slimRecord(record) {
    const { collectionId: _id, collectionName: _name, ...rest } = record;
    return rest;
}
export function slimList(result) {
    if (!Array.isArray(result.items)) {
        return result;
    }
    return {
        ...result,
        items: result.items.map((item) => {
            const record = obj(item);
            return record ? slimRecord(record) : item;
        }),
    };
}
export function decodeSystemInfo(info) {
    const i = obj(info);
    if (!i) {
        return {};
    }
    const containers = arr(i.cn);
    const services = arr(i.sv);
    const updates = arr(i.pu);
    const battery = arr(i.bat);
    const proxmox = arr(i.pve);
    const extra = obj(i.efs);
    const lastSeen = num(i.ls);
    return prune({
        cpu_percent: round(num(i.cpu)),
        memory_percent: round(num(i.mp)),
        disk_percent: round(num(i.dp)),
        inode_percent: round(num(i.ip)),
        gpu_percent: round(num(i.g)),
        temperature_c: round(num(i.dt)),
        load_avg: arr(i.la)?.map((v) => round(v)),
        network_mb_per_s: num(i.bb) !== undefined ? round(num(i.bb) / MIB) : round(num(i.b)),
        uptime_hours: num(i.u) !== undefined ? round(num(i.u) / 3600, 1) : undefined,
        agent_version: i.v,
        threads: num(i.t),
        last_seen: lastSeen ? new Date(lastSeen * 1000).toISOString() : undefined,
        extra_disks_percent: extra
            ? Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, round(num(v))]))
            : undefined,
        containers: containers
            ? { running: containers[0], with_issues: containers[1] ?? 0 }
            : undefined,
        systemd_services: services
            ? { total: services[0], failed: services[1] ?? 0 }
            : undefined,
        package_updates: updates
            ? prune({ total: updates[0], security: updates[1], phased: updates[2] })
            : undefined,
        battery: battery ? { percent: battery[0], state: battery[1] } : undefined,
        proxmox_guests: proxmox ? { total: proxmox[0], running: proxmox[1] ?? 0 } : undefined,
    });
}
export function decodeSystem(record) {
    return prune({
        id: record.id,
        name: record.name,
        status: record.status,
        host: record.host,
        port: record.port,
        updated: record.updated,
        ...decodeSystemInfo(record.info),
    });
}
export function decodeSystemStats(stats) {
    const s = obj(stats);
    if (!s) {
        return {};
    }
    const mem = arr(s.mem);
    const swap = arr(s.swap);
    const bandwidth = arr(s.b);
    const diskIo = arr(s.dio);
    const temps = obj(s.t);
    const tempValues = temps
        ? Object.values(temps).map(num).filter((v) => v !== undefined)
        : [];
    const gpus = obj(s.g);
    const extra = obj(s.efs);
    const tcp = arr(s.tcp);
    const battery = arr(s.bat);
    return prune({
        cpu_percent: round(num(s.cpu)),
        memory_percent: round(num(s.mp)),
        memory_used_gb: mem ? round((mem[1] ?? 0) / GIB) : round(num(s.mu)),
        memory_total_gb: mem ? round((mem[0] ?? 0) / GIB) : round(num(s.m)),
        swap_used_gb: swap ? round((swap[1] ?? 0) / GIB) : round(num(s.su)),
        disk_percent: round(num(s.dp)),
        disk_used_gb: round(num(s.du)),
        disk_total_gb: round(num(s.d)),
        disk_read_mb_per_s: diskIo ? round((diskIo[0] ?? 0) / MIB) : round(num(s.dr)),
        disk_write_mb_per_s: diskIo ? round((diskIo[1] ?? 0) / MIB) : round(num(s.dw)),
        net_sent_mb_per_s: bandwidth ? round((bandwidth[0] ?? 0) / MIB) : round(num(s.ns)),
        net_recv_mb_per_s: bandwidth ? round((bandwidth[1] ?? 0) / MIB) : round(num(s.nr)),
        load_avg: arr(s.la)?.map((v) => round(v)),
        max_temperature_c: tempValues.length > 0 ? round(Math.max(...tempValues)) : undefined,
        gpu_percent: gpus
            ? Object.fromEntries(Object.entries(gpus).map(([key, gpu]) => {
                const g = obj(gpu) ?? {};
                return [typeof g.n === "string" ? g.n : key, round(num(g.u))];
            }))
            : undefined,
        extra_disks_percent: extra
            ? Object.fromEntries(Object.entries(extra).map(([key, fs]) => {
                const f = obj(fs) ?? {};
                const total = num(f.d);
                const used = num(f.du);
                return [key, total ? round(((used ?? 0) / total) * 100) : undefined];
            }))
            : undefined,
        tcp_connections: tcp ? tcp[2] : undefined,
        battery_percent: battery ? battery[0] : undefined,
    });
}
export function decodeContainerStats(stats) {
    if (!Array.isArray(stats)) {
        return [];
    }
    return stats.map((entry) => {
        const c = obj(entry) ?? {};
        const bandwidth = arr(c.b);
        return prune({
            name: c.n,
            cpu_percent: round(num(c.c)),
            memory_mb: round(num(c.m)),
            net_sent_mb_per_s: bandwidth ? round((bandwidth[0] ?? 0) / MIB) : round(num(c.ns)),
            net_recv_mb_per_s: bandwidth ? round((bandwidth[1] ?? 0) / MIB) : round(num(c.nr)),
            update_available: c.u === true ? true : undefined,
        });
    });
}
