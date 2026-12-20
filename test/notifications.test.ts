import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EMAIL } from "./fake-beszel.js";
import { call, startHarness, type Harness } from "./harness.js";

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.close();
});

const NTFY = "ntfy://user:SECRETPASS9@ntfy.example.invalid/alerts";

function stored(): { settings: Record<string, unknown> } {
  return h.fake.userSettings[0] as unknown as { settings: Record<string, unknown> };
}

describe("get_notification_settings", () => {
  it("shows e-mails and other settings, and webhooks only as fingerprints", async () => {
    stored().settings.webhooks = [NTFY];
    const r = await call(h, "get_notification_settings", {});
    expect(r.isError, r.text).toBe(false);
    expect(r.json.emails).toEqual([EMAIL]);
    expect(r.json.other_settings).toMatchObject({ chartTime: "1h" });
    expect(r.json.webhooks).toEqual([
      expect.objectContaining({ index: 0, scheme: "ntfy" }),
    ]);
    expect(r.text).not.toContain("SECRETPASS9");
    expect(r.text).not.toContain("ntfy.example.invalid");
  });
});

describe("email_set", () => {
  it("adds an address and keeps other settings", async () => {
    const r = await call(h, "email_set", { mode: "add", emails: ["ops@example.invalid"] });
    expect(r.isError, r.text).toBe(false);
    expect(stored().settings.emails).toEqual([EMAIL, "ops@example.invalid"]);
    expect(stored().settings.chartTime).toBe("1h");
  });

  it("does not write on dry_run", async () => {
    const r = await call(h, "email_set", {
      mode: "replace",
      emails: ["ops@example.invalid"],
      dry_run: true,
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.json.dry_run).toBe(true);
    expect(h.fake.writes()).toHaveLength(0);
  });

  it("refuses to remove an address that is not stored", async () => {
    const r = await call(h, "email_set", { mode: "remove", emails: ["nobody@example.invalid"] });
    expect(r.isError).toBe(true);
    expect(h.fake.writes()).toHaveLength(0);
  });

  it("rejects something that is not an address before any request", async () => {
    const r = await call(h, "email_set", { mode: "add", emails: ["not an address"] });
    expect(r.isError).toBe(true);
    expect(h.fake.requests).toHaveLength(0);
  });
});

describe("session reuse", () => {
  it("logs in once for several tool calls", async () => {
    await call(h, "get_notification_settings", {});
    await call(h, "email_set", { mode: "add", emails: ["ops@example.invalid"] });
    await call(h, "alert_create", { system: "HaOS", name: "CPU", value: 90 });
    const logins = h.fake.requests.filter((r) => r.path.includes("auth-with-password"));
    expect(logins).toHaveLength(1);
  });
});

describe("new alert types", () => {
  it("creates an Inodes alert with a threshold and a Reboot alert without one", async () => {
    const inodes = await call(h, "alert_create", { system: "HaOS", name: "Inodes", value: 90 });
    expect(inodes.isError, inodes.text).toBe(false);
    const reboot = await call(h, "alert_create", { system: "HaOS", name: "Reboot" });
    expect(reboot.isError, reboot.text).toBe(false);
    expect(h.fake.alerts.map((a) => [a.name, a.value, a.min])).toEqual([
      ["Inodes", 90, 10],
      ["Reboot", 0, 0],
    ]);
  });

  it("rejects min for Reboot", async () => {
    const r = await call(h, "alert_create", { system: "HaOS", name: "Reboot", min: 5 });
    expect(r.isError).toBe(true);
    expect(h.fake.requests).toHaveLength(0);
  });
});
