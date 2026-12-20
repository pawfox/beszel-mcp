import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ALERT_NAMES, ALERT_TYPES } from "../src/alert-types.js";
import { startHarness, type Harness } from "./harness.js";
import { DESTRUCTIVE_TOOLS, READ_TOOLS, WRITE_TOOLS } from "./tool-names.js";

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe("tool list", () => {
  it("marks every read tool read-only", async () => {
    const { tools } = await h.client.listTools();
    for (const name of READ_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
    }
  });

  it("lists exactly the known read and write tools, no write tool read-only", async () => {
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    for (const name of WRITE_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint, name).toBe(false);
      expect(tool?.description, name).toBeTruthy();
    }
  });

  it("marks the tools that discard data as destructive", async () => {
    const { tools } = await h.client.listTools();
    const destructive = (name: string) =>
      tools.find((t) => t.name === name)?.annotations?.destructiveHint;
    for (const name of DESTRUCTIVE_TOOLS) {
      expect(destructive(name), name).toBe(true);
    }
    for (const name of WRITE_TOOLS.filter((n) => !DESTRUCTIVE_TOOLS.includes(n))) {
      expect(destructive(name), name).toBe(false);
    }
  });

  it("offers the Beszel alert types as an enum", async () => {
    const { tools } = await h.client.listTools();
    const create = tools.find((t) => t.name === "alert_create");
    const props = create?.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.name?.enum).toEqual([...ALERT_NAMES]);
    expect(create?.inputSchema.required).toEqual(["system", "name"]);
  });
});

describe("alert types", () => {
  it("match the select values of the Beszel alerts collection", () => {
    // henrygd/beszel 0_collections_snapshot_0_20_0.go (alerts.name) + 1791926360_network_monitor_cert_alert.go,
    // 1791955800_alerts_inodes.go, 1797606010_alerts_reboot.go
    expect([...ALERT_NAMES].sort()).toEqual(
      [
        "Status", "CPU", "Memory", "Disk", "Temperature", "Bandwidth", "GPU",
        "LoadAvg1", "LoadAvg5", "LoadAvg15", "Battery", "ContainerHealth",
        "SystemdFailed", "CPUIOWait", "CPUSteal", "NetworkMonitorLoss",
        "NetworkMonitorCert", "Inodes", "Reboot",
      ].sort(),
    );
    expect(Object.keys(ALERT_TYPES)).toHaveLength(19);
  });
});
