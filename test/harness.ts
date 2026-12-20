import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerExtraReadTools } from "../src/extra-read-tools.js";
import { registerManageTools } from "../src/manage-tools.js";
import { registerTools } from "../src/tools.js";
import { registerWriteTools } from "../src/write-tools.js";
import { resetWriteClient } from "../src/write-client.js";
import { EMAIL, FakeBeszel, PASSWORD } from "./fake-beszel.js";

export interface Harness {
  fake: FakeBeszel;
  client: Client;
  close(): Promise<void>;
}

export interface Outcome {
  isError: boolean;
  text: string;
  json: Record<string, unknown>;
}

/** Start a fake Beszel and an MCP server wired to it through an in-memory transport. */
export async function startHarness(
  options: { email?: string | undefined; password?: string | undefined } = {},
): Promise<Harness> {
  const fake = new FakeBeszel();
  await fake.start();

  process.env.BESZEL_URL = fake.url;
  setOrDelete("BESZEL_EMAIL", "email" in options ? options.email : EMAIL);
  setOrDelete(
    "BESZEL_PASSWORD",
    "password" in options ? options.password : PASSWORD,
  );
  delete process.env.BESZEL_TOKEN;
  resetWriteClient();

  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server);
  registerWriteTools(server);
  registerExtraReadTools(server);
  registerManageTools(server);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientSide);

  return {
    fake,
    client,
    async close() {
      await client.close();
      await server.close();
      await fake.stop();
      resetWriteClient();
    },
  };
}

function setOrDelete(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

export async function call(
  harness: Harness,
  name: string,
  args: Record<string, unknown>,
): Promise<Outcome> {
  const result = await harness.client.callTool({ name, arguments: args });
  const content = result.content as { type: string; text: string }[];
  const text = content.map((c) => c.text).join("\n");
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // error results are plain text
  }
  return { isError: result.isError === true, text, json };
}
