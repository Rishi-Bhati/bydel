import type { BydelAdminClient } from "./client.js";

export async function startBydelMcpServer(_opts: {
  client: BydelAdminClient;
  allowAdmin: boolean;
}): Promise<void> {
  throw new Error("MCP server not initialized");
}
