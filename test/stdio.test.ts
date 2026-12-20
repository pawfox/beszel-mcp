import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EMAIL, FakeBeszel, PASSWORD } from "./fake-beszel.js";
import { READ_TOOLS, WRITE_TOOLS } from "./tool-names.js";

/**
 * Starts the built server (`node dist/index.js`, the command a gateway runs)
 * against the fake Beszel and talks to it over stdio. `npm test` builds first.
 */

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fake = new FakeBeszel();
let client: Client;

beforeAll(async () => {
  await fake.start();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      PATH: process.env.PATH ?? "",
      BESZEL_URL: fake.url,
      BESZEL_EMAIL: EMAIL,
      BESZEL_PASSWORD: PASSWORD,
    },
    stderr: "pipe",
  });
  client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close();
  await fake.stop();
});

describe("built server over stdio", () => {
  it("lists the read and write tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...READ_TOOLS, ...WRITE_TOOLS].sort(),
    );
  });

  it("runs a write tool end to end", async () => {
    const result = await client.callTool({
      name: "alert_create",
      arguments: { system: "Oracle", name: "Disk", value: 85 },
    });
    expect(result.isError).not.toBe(true);
    expect(fake.alerts).toHaveLength(1);
    expect(fake.alerts[0]).toMatchObject({ name: "Disk", value: 85, min: 10 });
  });
});
