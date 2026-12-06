import { z } from "zod";

import type { QueryParams } from "@odds-api/client";

export const persistentStreamEndpointSchema = z.enum([
  "event_odds_sse",
  "event_odds_ws",
  "event_odds_history_sse",
  "event_odds_history_ws",
  "exchange_orderbook_sse",
  "exchange_orderbook_ws",
  "prediction_orderbook_sse",
  "prediction_orderbook_ws",
  "bets_sse",
  "bets_ws",
  "racing_events_sse",
  "racing_events_ws",
  "racing_odds_sse",
  "racing_odds_ws"
]);

export type PersistentStreamEndpoint = z.infer<typeof persistentStreamEndpointSchema>;
export type PersistentStreamTransport = "sse" | "websocket";

export interface PublicStreamFamily {
  id: string;
  label: string;
  sseEndpoint: PersistentStreamEndpoint;
  wsEndpoint: PersistentStreamEndpoint;
  snapshotPath: string;
  ssePath: string;
  wsPath: string;
  requiresEventId: boolean;
  requiresSelectionKey: boolean;
  snapshotDescription: string;
}

export const PUBLIC_STREAM_FAMILIES: PublicStreamFamily[] = [
  {
    id: "event_odds",
    label: "Event odds",
    sseEndpoint: "event_odds_sse",
    wsEndpoint: "event_odds_ws",
    snapshotPath: "/events/{event_id}/odds/snapshot",
    ssePath: "/events/{event_id}/odds/stream",
    wsPath: "/events/{event_id}/odds/ws",
    requiresEventId: true,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the event odds snapshot first, then apply stream deltas."
  },
  {
    id: "event_odds_history",
    label: "Event odds history",
    sseEndpoint: "event_odds_history_sse",
    wsEndpoint: "event_odds_history_ws",
    snapshotPath: "/events/{event_id}/odds/history",
    ssePath: "/events/{event_id}/odds/history/stream",
    wsPath: "/events/{event_id}/odds/history/ws",
    requiresEventId: true,
    requiresSelectionKey: true,
    snapshotDescription: "Fetch bounded selection history first, then apply line-movement updates."
  },
  {
    id: "exchange_orderbook",
    label: "Event exchange order book",
    sseEndpoint: "exchange_orderbook_sse",
    wsEndpoint: "exchange_orderbook_ws",
    snapshotPath: "/events/{event_id}/exchange/orderbook/snapshot",
    ssePath: "/events/{event_id}/exchange/orderbook/stream",
    wsPath: "/events/{event_id}/exchange/orderbook/ws",
    requiresEventId: true,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the exchange order book snapshot first, then apply order book upserts."
  },
  {
    id: "prediction_orderbook",
    label: "Prediction-market order book",
    sseEndpoint: "prediction_orderbook_sse",
    wsEndpoint: "prediction_orderbook_ws",
    snapshotPath: "/events/{event_id}/prediction-markets/orderbook/snapshot",
    ssePath: "/events/{event_id}/prediction-markets/orderbook/stream",
    wsPath: "/events/{event_id}/prediction-markets/orderbook/ws",
    requiresEventId: true,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the prediction-market order book snapshot first, then apply order book upserts."
  },
  {
    id: "bets",
    label: "Betting opportunities",
    sseEndpoint: "bets_sse",
    wsEndpoint: "bets_ws",
    snapshotPath: "/bets/snapshot",
    ssePath: "/bets/stream",
    wsPath: "/bets/ws",
    requiresEventId: false,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the scoped betting opportunity snapshot first, then apply insert/update/remove deltas."
  },
  {
    id: "racing_events",
    label: "Racing events",
    sseEndpoint: "racing_events_sse",
    wsEndpoint: "racing_events_ws",
    snapshotPath: "/racing/events",
    ssePath: "/racing/events/stream",
    wsPath: "/racing/events/ws",
    requiresEventId: false,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the racing event list first, then apply event insert/update/remove deltas."
  },
  {
    id: "racing_odds",
    label: "Racing odds",
    sseEndpoint: "racing_odds_sse",
    wsEndpoint: "racing_odds_ws",
    snapshotPath: "/racing/events/{event_id}/odds",
    ssePath: "/racing/events/{event_id}/odds/stream",
    wsPath: "/racing/events/{event_id}/odds/ws",
    requiresEventId: true,
    requiresSelectionKey: false,
    snapshotDescription: "Fetch the racing odds snapshot first, then apply odds changes."
  }
];

const PUBLIC_STREAM_FAMILIES_BY_ENDPOINT = new Map<PersistentStreamEndpoint, PublicStreamFamily>(
  PUBLIC_STREAM_FAMILIES.flatMap((family) => [
    [family.sseEndpoint, family],
    [family.wsEndpoint, family]
  ])
);

export interface OpenStreamArgs extends QueryParams {
  endpoint: PersistentStreamEndpoint;
  event_id?: string;
  selection_key?: string;
  buffer_limit?: number;
}

export function getStreamingInfo(baseUrl: string, options: { persistentSessions?: boolean } = {}) {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  return {
    base_url: normalizedBaseUrl,
    guidance: {
      snapshots: "Use snapshots for one-off answers, page loads, server rendering, and low-frequency refreshes.",
      streams:
        "For production realtime apps, connect directly to the public Odds API SSE or WebSocket URLs returned by odds_api.get_stream_connection.",
      mcp_sampling: "Use odds_api.sample_*_stream tools for bounded inspection only.",
      mcp_persistent: options.persistentSessions === false
        ? "This hosted MCP server does not keep persistent stream sessions. Run the local @odds-api/mcp package (npx @odds-api/mcp) for open_stream/read_stream, or connect to the SSE or WebSocket URL directly from your backend."
        : "Use odds_api.open_stream, odds_api.read_stream, odds_api.list_streams, and odds_api.close_stream when you want the MCP process to act as an optional server-side stream broker with reconnects and a bounded in-memory buffer."
    },
    auth: {
      server_side: "Send X-API-Key with ODDS_API_KEY.",
      browser_or_app: "Use the auth mode allowed for the endpoint and keep secrets out of client-side code."
    },
    common_params: {
      since: "Resume token from a previous snapshot or stream message.",
      catchup: "When supported, include recent changes before live updates.",
      heartbeat_sec: "Heartbeat interval. Typical range is 5-120 seconds."
    },
    stream_families: PUBLIC_STREAM_FAMILIES.map((family) => ({
      id: family.id,
      label: family.label,
      snapshot_path: family.snapshotPath,
      sse_endpoint: family.sseEndpoint,
      sse_url: `${normalizedBaseUrl}${family.ssePath}`,
      websocket_endpoint: family.wsEndpoint,
      websocket_path: family.wsPath,
      requires_event_id: family.requiresEventId,
      requires_selection_key: family.requiresSelectionKey
    })),
    sse_endpoints: PUBLIC_STREAM_FAMILIES.map((family) => `${normalizedBaseUrl}${family.ssePath}`),
    websocket_paths: PUBLIC_STREAM_FAMILIES.map((family) => family.wsPath),
    safety:
      "Treat streamed prices as time-sensitive. Handle disconnects, stale odds, suspended markets, limits, voids, and execution risk."
  };
}

export function getStreamConnection(baseUrl: string, args: OpenStreamArgs, options: { persistentSessions?: boolean } = {}) {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");
  const family = streamFamilyForEndpoint(args.endpoint);
  validateStreamArgs(family, args);
  const snapshotPath = renderPublicStreamPath(family.snapshotPath, args.event_id, args.endpoint);
  const ssePath = renderPublicStreamPath(family.ssePath, args.event_id, family.sseEndpoint);
  const wsPath = renderPublicStreamPath(family.wsPath, args.event_id, family.wsEndpoint);
  const streamParams = streamQueryParams(args);
  const snapshotParams = snapshotQueryParams(args);

  return {
    base_url: normalizedBaseUrl,
    family: family.id,
    label: family.label,
    requested_endpoint: args.endpoint,
    recommended_transport: streamTransport(args.endpoint),
    snapshot: {
      path: snapshotPath,
      url: buildStreamUrl(normalizedBaseUrl, snapshotPath, snapshotParams),
      description: family.snapshotDescription
    },
    sse: {
      endpoint: family.sseEndpoint,
      path: ssePath,
      url: buildStreamUrl(normalizedBaseUrl, ssePath, streamParams, "sse"),
      headers: {
        Accept: "text/event-stream",
        "X-API-Key": "Set from ODDS_API_KEY on your server; the MCP tool intentionally does not return secrets."
      }
    },
    websocket: {
      endpoint: family.wsEndpoint,
      path: wsPath,
      url: buildStreamUrl(normalizedBaseUrl, wsPath, streamParams, "websocket"),
      headers: {
        "X-API-Key": "Set from ODDS_API_KEY on your server; the MCP tool intentionally does not return secrets."
      }
    },
    resume: {
      snapshot_first: "Read the snapshot first and store its resume token when present.",
      reconnect: "On disconnect, reconnect with since=<last_resume> and catchup=true.",
      resync: "If a stream emits event=resync or the MCP broker reports resync_required=true, reload the snapshot before applying more deltas."
    },
    production_guidance: {
      primary_path:
        "Production apps should connect directly to the raw Odds API SSE or WebSocket URL from a backend service.",
      browser_safety:
        "Never expose ODDS_API_KEY in browser code. Use your own backend relay or a safe auth mode approved for the endpoint.",
      mcp_broker: options.persistentSessions === false
        ? "The hosted MCP server has no persistent stream broker; use the local @odds-api/mcp package or connect directly."
        : "MCP open_stream/read_stream can be used as an optional server-side broker. It keeps an in-process bounded buffer, so restart or dropped-buffer recovery requires resnapshot."
    },
    safety:
      "Display timestamps, handle stale odds and suspended markets, back off on 429, and never present betting outcomes as guaranteed."
  };
}

export function streamPath(endpoint: PersistentStreamEndpoint, eventId?: string): string {
  const family = streamFamilyForEndpoint(endpoint);
  const template = streamTransport(endpoint) === "websocket" ? family.wsPath : family.ssePath;
  return renderPublicStreamPath(template, eventId, endpoint);
}

export function streamFamilyForEndpoint(endpoint: PersistentStreamEndpoint): PublicStreamFamily {
  const family = PUBLIC_STREAM_FAMILIES_BY_ENDPOINT.get(endpoint);
  if (!family) throw new Error(`Unsupported public stream endpoint: ${endpoint}`);
  return family;
}

export function streamTransport(endpoint: PersistentStreamEndpoint): PersistentStreamTransport {
  return endpoint.endsWith("_ws") ? "websocket" : "sse";
}

export function validateStreamArgs(family: PublicStreamFamily, args: OpenStreamArgs): void {
  if (family.requiresEventId && !args.event_id) {
    throw new Error(`event_id is required for ${args.endpoint}`);
  }
  if (family.requiresSelectionKey && !args.selection_key) {
    throw new Error("selection_key is required for event odds history streams");
  }
}

function renderPublicStreamPath(template: string, eventId: string | undefined, endpoint: PersistentStreamEndpoint): string {
  if (!template.includes("{event_id}")) return template;
  return template.replace("{event_id}", encodeRequiredEventId(eventId, endpoint));
}

function encodeRequiredEventId(eventId: string | undefined, endpoint: PersistentStreamEndpoint): string {
  if (!eventId) throw new Error(`event_id is required for ${endpoint}`);
  return encodeURIComponent(eventId);
}

export function streamQueryParams(args: OpenStreamArgs): QueryParams {
  const {
    endpoint: _endpoint,
    event_id: _eventId,
    buffer_limit: _bufferLimit,
    ...params
  } = args;
  return cleanQueryParams(params);
}

function snapshotQueryParams(args: OpenStreamArgs): QueryParams {
  const {
    endpoint: _endpoint,
    event_id: _eventId,
    buffer_limit: _bufferLimit,
    since: _since,
    catchup: _catchup,
    heartbeat_sec: _heartbeatSec,
    max_batch: _maxBatch,
    ...params
  } = args;
  return cleanQueryParams(params);
}

export function buildStreamUrl(
  baseUrl: string,
  path: string,
  params: QueryParams = {},
  transport: PersistentStreamTransport = "sse"
): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${normalizedPath}`);
  for (const [key, raw] of Object.entries(params)) {
    if (raw === null || raw === undefined) continue;
    if (Array.isArray(raw)) {
      url.searchParams.set(key, raw.join(","));
    } else {
      url.searchParams.set(key, String(raw));
    }
  }
  if (transport === "websocket") {
    if (url.protocol === "https:") url.protocol = "wss:";
    else if (url.protocol === "http:") url.protocol = "ws:";
  }
  return url.toString();
}

export function cleanQueryParams(params: QueryParams): QueryParams {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined && value !== null));
}
