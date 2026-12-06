#!/usr/bin/env node
// stdio entry point: `npx @odds-api/mcp`. Tool definitions live in ./tools.ts (shared with the hosted server).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { OddsApiClient } from "@odds-api/client";

import { PersistentStreamManager } from "./stream-sessions.js";
import { DEFAULT_BASE_URL, ODDS_API_MCP_VERSION, registerOddsApiTools, type OddsApiClientLike } from "./tools.js";

export { consumeSseBuffer, parseSseFrame, type SseMessage } from "./sse.js";
export {
  DEFAULT_BASE_URL,
  HOSTED_DEFAULT_MAX_OUTPUT_CHARS,
  ODDS_API_MCP_VERSION,
  PERSISTENT_STREAM_TOOL_NAMES,
  UpstreamGuardError,
  capJson,
  createUpstreamFetch,
  registerOddsApiTools,
  type OddsApiClientLike,
  type OddsApiToolRegistrar,
  type RegisterOddsApiToolsOptions,
  type StreamSessionBroker
} from "./tools.js";
export { PersistentStreamManager } from "./stream-sessions.js";

/**
 * Build the stdio MCP server. Reads ODDS_API_KEY, ODDS_API_BASE_URL and ODDS_API_MOCK from the environment,
 * exactly as 0.2.0 did, and keeps the persistent stream-session tools.
 */
export function createServer(client: OddsApiClientLike = new OddsApiClient()) {
  const server = new McpServer({ name: "odds-api", version: ODDS_API_MCP_VERSION });
  const apiKey = () => process.env.ODDS_API_KEY;
  const mock = () => process.env.ODDS_API_MOCK === "1";
  registerOddsApiTools(server, {
    client,
    apiKey,
    mock,
    streamSessions: new PersistentStreamManager({ baseUrl: resolveBaseUrl(client), apiKey, mock })
  });
  return server;
}

function resolveBaseUrl(client: OddsApiClientLike): string {
  return (client.baseUrl || process.env.ODDS_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
