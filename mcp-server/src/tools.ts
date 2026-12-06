// Transport-independent Odds API MCP tools. No Node-only imports: this module is shared by the stdio
// server (src/index.ts) and the hosted Streamable HTTP server that runs on Cloudflare Workers.
import { z } from "zod";

import { OddsApiClient, oddsApiMockFetch, oddsApiMockSseMessages, type FetchLike, type QueryParams } from "@odds-api/client";

import { consumeSseBuffer, type SseMessage } from "./sse.js";
import {
  buildStreamUrl,
  getStreamConnection,
  getStreamingInfo,
  persistentStreamEndpointSchema,
  streamPath,
  type OpenStreamArgs
} from "./streams.js";

export const ODDS_API_MCP_VERSION = "0.3.0";
export const DEFAULT_BASE_URL = "https://api.odds-api.net/v1";

const DEFAULT_STREAM_MAX_EVENTS = 10;
const DEFAULT_STREAM_TIMEOUT_SEC = 15;
const HARD_STREAM_MAX_EVENTS = 25;
const HARD_STREAM_TIMEOUT_SEC = 30;
const HOSTED_STREAM_TIMEOUT_SEC = 20;
const HOSTED_DEFAULT_LIST_LIMIT = 25;
export const HOSTED_DEFAULT_MAX_OUTPUT_CHARS = 40_000;
export const HOSTED_DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 500;
const HARD_PERSISTENT_BUFFER_LIMIT = 5000;
const HARD_STREAM_READ_MAX_EVENTS = 500;
const HARD_STREAM_READ_TIMEOUT_SEC = 60;
const STREAM_SAMPLE_WARNING =
  "MCP stream samples are bounded debugging snapshots. Production apps should consume SSE or WebSocket streams directly.";

/** The subset of an MCP SDK server this module needs. Both SDK v1 and SDK v2 `McpServer` satisfy it. */
export interface OddsApiToolRegistrar {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerTool(name: string, config: any, cb: (...args: any[]) => any): unknown;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** Persistent stream broker (stdio only). Implemented by `PersistentStreamManager` in `stream-sessions.ts`. */
export interface StreamSessionBroker {
  open(args: OpenStreamArgs): Promise<unknown>;
  read(streamId: string, options: { max_events?: number; timeout_sec?: number; cursor?: number; drain?: boolean }): Promise<unknown>;
  list(): unknown;
  close(streamId: string): Promise<unknown>;
}

/** Methods of `OddsApiClient` the tools call. Tests may pass a stub. */
export type OddsApiClientLike = Pick<OddsApiClient, "baseUrl"> & Partial<OddsApiClient>;

export interface RegisterOddsApiToolsOptions {
  /** The caller's own Odds API key. A function is read on every call (the stdio server reads the environment). */
  apiKey?: string | (() => string | undefined);
  /** Odds API base URL. Every upstream request must stay under this origin and path. */
  baseUrl?: string;
  /** fetch implementation used for every upstream request. Defaults to the global fetch, bound late. */
  fetchImpl?: FetchLike;
  /** Use an existing client (tests, or the stdio server's default client). Its fetch is not wrapped. */
  client?: OddsApiClientLike;
  /** Serve built-in mock data instead of calling the API. */
  mock?: boolean | (() => boolean);
  /**
   * Hosted (multi-tenant, stateless) mode: no persistent stream tools, output capped, upstream redirects refused,
   * response bodies bounded, the API key redacted from every tool result.
   */
  hosted?: boolean;
  /** Maximum characters in one tool result. Hosted default 40,000; unlimited otherwise. */
  maxOutputChars?: number;
  /** Maximum bytes read from one upstream response (hosted default 2 MiB). */
  maxResponseBytes?: number;
  /** Sent upstream as `X-Odds-Api-Client` to measure adoption, e.g. `hosted-mcp/0.3.0`. */
  clientTag?: string;
  /** Registers open_stream/read_stream/list_streams/close_stream. Ignored in hosted mode. */
  streamSessions?: StreamSessionBroker;
}

export class UpstreamGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamGuardError";
  }
}

/** A path-segment identifier: non-empty, bounded, never "." or ".." (which URL normalization would collapse). */
const pathIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^(?!\.{1,2}$)/, "must not be . or ..");

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
};
const LOCAL_READ_ONLY: ToolAnnotations = { ...READ_ONLY, openWorldHint: false };

const sampleControlsSchema = {
  since: z.string().optional(),
  catchup: z.boolean().optional(),
  heartbeat_sec: z.number().int().min(5).max(120).optional(),
  max_batch: z.number().int().min(1).max(2000).optional(),
  max_events: z.number().int().min(1).max(HARD_STREAM_MAX_EVENTS).optional(),
  timeout_sec: z.number().int().min(1).max(HARD_STREAM_TIMEOUT_SEC).optional()
};

const compactFieldSchema = {
  price_fields: z.string().optional(),
  include_links: z.boolean().optional(),
  include_raw_payload: z.boolean().optional(),
  include_source: z.boolean().optional(),
  include_bookmaker_ids: z.boolean().optional(),
  include_debug_ids: z.boolean().optional(),
  include_unavailable: z.boolean().optional()
};

const oddsFilterSchema = {
  bookmakers: z.string().optional(),
  market_keys: z.string().optional(),
  types: z.string().optional(),
  periods: z.string().optional(),
  ...compactFieldSchema
};

const historyFilterSchema = {
  selection_key: pathIdSchema,
  market_group_id: z.string().optional(),
  bookmakers: z.string().optional(),
  price_type: z.string().optional(),
  ...compactFieldSchema
};

const racingEventFilterSchema = {
  race_type: z.string().optional(),
  race_state: z.string().optional(),
  race_country: z.string().optional(),
  status: z.string().optional(),
  start_from: z.number().optional(),
  start_to: z.number().optional(),
  cursor: z.string().optional(),
  limit: z.number().optional(),
  country: z.string().optional(),
  track: z.string().optional(),
  include_links: z.boolean().optional(),
  include_source: z.boolean().optional()
};

const racingStreamFieldSchema = {
  include_links: z.boolean().optional(),
  include_raw_payload: z.boolean().optional(),
  include_source: z.boolean().optional(),
  include_unavailable: z.boolean().optional()
};

const betsStreamFieldSchema = {
  strategies: z.string().optional(),
  price_fields: z.string().optional(),
  include_links: z.boolean().optional(),
  include_raw_payload: z.boolean().optional(),
  include_source: z.boolean().optional(),
  include_debug_ids: z.boolean().optional()
};

const exchangeOrderBookFilterSchema = {
  exchanges: z.string().optional(),
  market_keys: z.string().optional(),
  selection_keys: z.string().optional(),
  depth: z.number().int().min(1).max(20).optional(),
  include_source: z.boolean().optional(),
  include_unavailable: z.boolean().optional()
};

const predictionOrderBookFilterSchema = {
  providers: z.string().optional(),
  market_keys: z.string().optional(),
  contract_ids: z.string().optional(),
  depth: z.number().int().min(1).max(20).optional(),
  include_source: z.boolean().optional(),
  include_unavailable: z.boolean().optional()
};

const streamConnectionSchema = {
  endpoint: persistentStreamEndpointSchema,
  event_id: pathIdSchema.optional(),
  selection_key: z.string().optional(),
  market_group_id: z.string().optional(),
  bookmakers: z.string().optional(),
  market_keys: z.string().optional(),
  types: z.string().optional(),
  periods: z.string().optional(),
  price_type: z.string().optional(),
  exchanges: z.string().optional(),
  providers: z.string().optional(),
  selection_keys: z.string().optional(),
  contract_ids: z.string().optional(),
  depth: z.number().int().min(1).max(20).optional(),
  strategies: z.string().optional(),
  price_fields: z.string().optional(),
  include_links: z.boolean().optional(),
  include_raw_payload: z.boolean().optional(),
  include_source: z.boolean().optional(),
  include_debug_ids: z.boolean().optional(),
  include_unavailable: z.boolean().optional(),
  since: z.string().optional(),
  catchup: z.boolean().optional(),
  heartbeat_sec: z.number().int().min(5).max(120).optional(),
  max_batch: z.number().int().min(1).max(2000).optional()
};

/** Tools that hold per-process state and are never registered by the hosted server. */
export const PERSISTENT_STREAM_TOOL_NAMES = [
  "odds_api.open_stream",
  "odds_api.read_stream",
  "odds_api.list_streams",
  "odds_api.close_stream"
] as const;

/**
 * Register the Odds API tools on an MCP server. One tool set, two transports: the stdio package and the hosted
 * Streamable HTTP server both call this.
 */
export function registerOddsApiTools(server: OddsApiToolRegistrar, options: RegisterOddsApiToolsOptions = {}): { toolNames: string[] } {
  const hosted = options.hosted === true;
  const baseUrl = normalizeBaseUrl(options.client?.baseUrl || options.baseUrl || DEFAULT_BASE_URL);
  const readApiKey = typeof options.apiKey === "function" ? options.apiKey : () => options.apiKey as string | undefined;
  const isMock = typeof options.mock === "function" ? options.mock : () => options.mock === true;
  const maxOutputChars = options.maxOutputChars ?? (hosted ? HOSTED_DEFAULT_MAX_OUTPUT_CHARS : Number.POSITIVE_INFINITY);
  const maxSampleTimeoutSec = hosted ? HOSTED_STREAM_TIMEOUT_SEC : HARD_STREAM_TIMEOUT_SEC;

  const upstreamFetch = createUpstreamFetch({
    baseUrl,
    fetchImpl: options.fetchImpl,
    clientTag: options.clientTag,
    refuseRedirects: hosted,
    // Hosted: the grant's key is the only credential that can leave the server (never an ambient env value).
    apiKey: hosted ? readApiKey : undefined,
    maxResponseBytes: options.maxResponseBytes ?? (hosted ? HOSTED_DEFAULT_MAX_RESPONSE_BYTES : undefined)
  });

  const client: OddsApiClientLike =
    options.client ??
    new OddsApiClient({
      baseUrl,
      // Without a key the client falls back to process.env.ODDS_API_KEY (stdio behavior). In hosted mode
      // createUpstreamFetch overwrites X-API-Key with the grant's key, so an ambient value can never be sent.
      apiKey: readApiKey()?.trim() || undefined,
      fetchImpl: isMock() ? oddsApiMockFetch : upstreamFetch
    });

  const call = <K extends keyof OddsApiClient>(method: K): OddsApiClient[K] => {
    const fn = client[method];
    if (typeof fn !== "function") throw new Error(`Odds API client method ${String(method)} is unavailable`);
    return (fn as (...args: unknown[]) => unknown).bind(client) as OddsApiClient[K];
  };

  const toolNames: string[] = [];
  const respond = async (run: () => unknown): Promise<ToolResult> => {
    let result: ToolResult;
    try {
      result = textResult(capJson(await run(), maxOutputChars, hosted ? undefined : 2));
    } catch (error) {
      result = errorResult(error);
    }
    return redactResult(result, readApiKey());
  };

  const tool = (
    name: string,
    description: string,
    shape: z.ZodRawShape,
    run: (args: Record<string, unknown>) => unknown,
    annotations: ToolAnnotations = READ_ONLY
  ) => {
    server.registerTool(
      name,
      { description, inputSchema: z.object(shape), annotations },
      async (args: Record<string, unknown> | undefined) => respond(() => run(args ?? {}))
    );
    toolNames.push(name);
  };

  // Hosted chat clients get a bounded first page when they omit `limit`.
  const withDefaultLimit = (args: Record<string, unknown>) =>
    hosted && args.limit === undefined ? { ...args, limit: HOSTED_DEFAULT_LIST_LIMIT } : args;

  const sample = (endpointPath: string, params: Record<string, unknown>) => {
    const { max_events, timeout_sec, ...query } = params;
    return sampleSseStream(
      {
        baseUrl,
        fetchImpl: upstreamFetch,
        apiKey: readApiKey,
        mock: isMock
      },
      endpointPath,
      query as QueryParams,
      {
        max_events: max_events as number | undefined,
        timeout_sec: timeout_sec as number | undefined,
        hard_timeout_sec: maxSampleTimeoutSec
      }
    );
  };

  tool("odds_api.get_api_metadata", "Retrieve Odds API root metadata, reference, and OpenAPI links.", {}, () => call("getApiMetadata")());

  tool(
    "odds_api.get_status",
    "Retrieve the public Odds API health summary: component status, rate-limit pressure, and data freshness.",
    {},
    () => call("getStatus")()
  );

  tool(
    "odds_api.get_coverage",
    "Retrieve bookmaker, sport, league, and recently seen market coverage.",
    {
      bookmaker: z.string().optional(),
      sport: z.string().optional(),
      league: z.string().optional(),
      country_code: z.string().optional(),
      lookback_days: z.number().int().min(1).max(90).optional()
    },
    (args) => call("getCoverage")(args as QueryParams)
  );

  tool("odds_api.get_account", "Retrieve the authenticated Odds API identity and enabled product capabilities.", {}, () => call("getMe")());

  tool("odds_api.get_usage", "Retrieve quota and API-credit usage counters for the authenticated API key.", {}, () => call("getUsage")());

  tool(
    "odds_api.get_limits",
    "Retrieve response, stream, add-on, and account limits for the authenticated API key.",
    {},
    () => call("getLimits")()
  );

  tool(
    "odds_api.search_events",
    "Retrieve sports event data from Odds API for custom apps and workflows.",
    {
      sport: z.string().optional(),
      league: z.string().optional(),
      start_from: z.number().optional(),
      start_to: z.number().optional(),
      cursor: z.string().optional(),
      limit: z.number().optional(),
      include_bookmaker_ids: z.boolean().optional(),
      include_source: z.boolean().optional(),
      include_opportunity_counts: z.boolean().optional(),
      event_states: z.string().optional(),
      not_started_only: z.boolean().optional(),
      live_candidates: z.boolean().optional()
    },
    (args) => call("searchEvents")(withDefaultLimit(args) as QueryParams)
  );

  tool(
    "odds_api.list_live_events",
    "Retrieve sports events that have started and may still be in play. A live candidate is not confirmation of current play.",
    {
      sport: z.string().optional(),
      league: z.string().optional(),
      cursor: z.string().optional(),
      limit: z.number().optional(),
      include_bookmaker_ids: z.boolean().optional(),
      include_source: z.boolean().optional(),
      include_opportunity_counts: z.boolean().optional()
    },
    (args) => call("listLiveEvents")(withDefaultLimit(args) as QueryParams)
  );

  tool(
    "odds_api.get_event",
    "Retrieve detail for one canonical sports event.",
    {
      event_id: pathIdSchema,
      include_links: z.boolean().optional(),
      include_raw_payload: z.boolean().optional(),
      include_source: z.boolean().optional(),
      include_bookmaker_ids: z.boolean().optional(),
      include_debug_ids: z.boolean().optional()
    },
    ({ event_id, ...params }) => call("getEvent")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_event_bookmakers",
    "Retrieve bookmakers currently attached to one sports event.",
    { event_id: pathIdSchema },
    ({ event_id }) => call("getEventBookmakers")(String(event_id))
  );

  tool(
    "odds_api.get_odds",
    hosted
      ? "Retrieve a normalized odds snapshot for an event. Filter with bookmakers, market_keys, types or periods: a full snapshot can be very large and is truncated."
      : "Retrieve a normalized odds snapshot for an event.",
    {
      event_id: pathIdSchema,
      limit: z.number().optional(),
      cursor: z.string().optional(),
      ...oddsFilterSchema
    },
    ({ event_id, ...params }) => call("getOddsSnapshot")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.compare_odds",
    "Retrieve bookmaker comparison data for an event.",
    {
      event_id: pathIdSchema,
      bookmakers: z.array(z.string()).min(1)
    },
    ({ event_id, bookmakers }) => call("compareBookmakers")(String(event_id), bookmakers as string[])
  );

  tool(
    "odds_api.find_arbitrage",
    "Retrieve arbitrage opportunity data from the bets snapshot.",
    { limit: z.number().optional() },
    (args) => call("findArbitrage")(withDefaultLimit(args) as QueryParams)
  );

  tool(
    "odds_api.find_positive_ev",
    "Retrieve positive EV opportunity data from the bets snapshot.",
    { limit: z.number().optional() },
    (args) => call("findPositiveEv")(withDefaultLimit(args) as QueryParams)
  );

  tool(
    "odds_api.get_line_movement",
    "Retrieve odds history and line-movement data for a selection.",
    {
      event_id: pathIdSchema,
      selection_key: pathIdSchema,
      market_group_id: z.string().optional(),
      price_type: z.string().optional(),
      from_ts: z.string().optional(),
      to_ts: z.string().optional(),
      limit_points_per_bookmaker: z.number().optional(),
      ...compactFieldSchema,
      bookmakers: z.string().optional()
    },
    ({ event_id, selection_key, ...params }) =>
      call("getLineMovement")(String(event_id), String(selection_key), params as QueryParams)
  );

  tool(
    "odds_api.get_exchange_orderbook",
    "Retrieve back/lay exchange order books (Betfair, Smarkets, Matchbook) for one sports event.",
    {
      event_id: pathIdSchema,
      ...exchangeOrderBookFilterSchema,
      refresh: z.boolean().optional(),
      refresh_timeout_seconds: z.number().min(0.5).max(10).optional()
    },
    ({ event_id, ...params }) => call("getExchangeOrderBook")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_exchange_markets",
    "Discover in-play exchange markets for one sports event and the opaque market IDs used by the multiplexed order book WebSocket.",
    {
      event_id: pathIdSchema,
      id_type: z
        .literal("betfair")
        .optional()
        .describe("Set to betfair when event_id is a native numeric Betfair event ID; omit for Odds API event IDs."),
      market_types: z.string().optional(),
      refresh: z.boolean().optional()
    },
    ({ event_id, ...params }) => call("getExchangeMarkets")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_betfair_event_markets",
    "Discover in-play exchange markets from a native numeric Betfair event ID.",
    {
      betfair_event_id: pathIdSchema,
      market_types: z.string().optional(),
      refresh: z.boolean().optional()
    },
    ({ betfair_event_id, ...params }) => call("getBetfairEventMarkets")(String(betfair_event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_prediction_market_orderbook",
    "Retrieve Polymarket and Kalshi probability order books linked to one sports event, with gross and fee-adjusted decimal odds.",
    {
      event_id: pathIdSchema,
      ...predictionOrderBookFilterSchema
    },
    ({ event_id, ...params }) => call("getPredictionMarketOrderBook")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_leagues",
    "Retrieve available league metadata, optionally filtered by sport.",
    { sport: z.string().optional() },
    (args) => call("listLeagues")(args as QueryParams)
  );

  tool(
    "odds_api.get_bookmakers",
    "Retrieve available bookmaker metadata.",
    { country_code: z.string().optional() },
    (args) => call("listBookmakers")(args as QueryParams)
  );

  tool(
    "odds_api.get_bookmaker_countries",
    "Retrieve country codes and bookmakers represented in the active bookmaker catalog.",
    {},
    () => call("listBookmakerCountries")()
  );

  tool("odds_api.get_sports", "Retrieve available sports metadata.", {}, () => call("listSports")());

  tool("odds_api.get_results", "Retrieve event result data.", { event_id: pathIdSchema }, ({ event_id }) =>
    call("getResults")(String(event_id))
  );

  tool("odds_api.search_racing_events", "Retrieve racing event data for custom apps and workflows.", racingEventFilterSchema, (args) =>
    call("searchRacingEvents")(withDefaultLimit(args) as QueryParams)
  );

  tool(
    "odds_api.get_racing_event",
    "Retrieve detail for one canonical racing event.",
    {
      event_id: pathIdSchema,
      include_links: z.boolean().optional(),
      include_raw_payload: z.boolean().optional(),
      include_source: z.boolean().optional()
    },
    ({ event_id, ...params }) => call("getRacingEvent")(String(event_id), params as QueryParams)
  );

  tool(
    "odds_api.get_racing_odds",
    "Retrieve normalized racing odds for a racing event.",
    {
      event_id: pathIdSchema,
      bookmakers: z.string().optional(),
      market_keys: z.string().optional(),
      ...racingStreamFieldSchema
    },
    ({ event_id, ...params }) => call("getRacingOdds")(String(event_id), params as QueryParams)
  );

  const persistentSessions = !hosted && options.streamSessions !== undefined;

  tool(
    "odds_api.get_streaming_info",
    "Explain Odds API SSE and WebSocket streaming options for realtime apps.",
    {},
    () => getStreamingInfo(baseUrl, { persistentSessions }),
    LOCAL_READ_ONLY
  );

  tool(
    "odds_api.get_stream_connection",
    "Return production connection details for one public Odds API stream family without exposing API secrets.",
    streamConnectionSchema,
    (args) => getStreamConnection(baseUrl, args as OpenStreamArgs, { persistentSessions }),
    LOCAL_READ_ONLY
  );

  tool(
    "odds_api.sample_odds_stream",
    "Collect a bounded SSE sample from an event odds stream for debugging.",
    { event_id: pathIdSchema, ...oddsFilterSchema, ...sampleControlsSchema },
    ({ event_id, ...params }) => sample(streamPath("event_odds_sse", String(event_id)), params)
  );

  tool(
    "odds_api.sample_event_odds_history_stream",
    "Collect a bounded SSE sample from an event odds history stream for debugging.",
    { event_id: pathIdSchema, ...historyFilterSchema, ...sampleControlsSchema },
    ({ event_id, ...params }) => sample(streamPath("event_odds_history_sse", String(event_id)), params)
  );

  tool(
    "odds_api.sample_exchange_orderbook_stream",
    "Collect a bounded SSE sample from an event exchange order book stream for debugging.",
    { event_id: pathIdSchema, ...exchangeOrderBookFilterSchema, ...sampleControlsSchema },
    ({ event_id, ...params }) => sample(streamPath("exchange_orderbook_sse", String(event_id)), params)
  );

  tool(
    "odds_api.sample_prediction_orderbook_stream",
    "Collect a bounded SSE sample from an event prediction-market order book stream for debugging.",
    { event_id: pathIdSchema, ...predictionOrderBookFilterSchema, ...sampleControlsSchema },
    ({ event_id, ...params }) => sample(streamPath("prediction_orderbook_sse", String(event_id)), params)
  );

  tool(
    "odds_api.sample_bets_stream",
    "Collect a bounded SSE sample from the betting opportunities stream for debugging.",
    { ...betsStreamFieldSchema, ...sampleControlsSchema },
    (params) => sample(streamPath("bets_sse"), params)
  );

  tool(
    "odds_api.sample_racing_events_stream",
    "Collect a bounded SSE sample from the racing events stream for debugging.",
    { ...racingStreamFieldSchema, ...sampleControlsSchema },
    (params) => sample(streamPath("racing_events_sse"), params)
  );

  tool(
    "odds_api.sample_racing_odds_stream",
    "Collect a bounded SSE sample from a racing event odds stream for debugging.",
    { event_id: pathIdSchema, ...racingStreamFieldSchema, ...sampleControlsSchema },
    ({ event_id, ...params }) => sample(streamPath("racing_odds_sse", String(event_id)), params)
  );

  if (persistentSessions && options.streamSessions) {
    const sessions = options.streamSessions;
    const sessionAnnotations: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

    tool(
      "odds_api.open_stream",
      "Open a persistent MCP-managed SSE or WebSocket stream session.",
      { ...streamConnectionSchema, buffer_limit: z.number().int().min(1).max(HARD_PERSISTENT_BUFFER_LIMIT).optional() },
      (args) => sessions.open(args as OpenStreamArgs),
      sessionAnnotations
    );

    tool(
      "odds_api.read_stream",
      "Read buffered events from a persistent MCP stream session. Default behavior drains for compatibility; pass cursor for non-destructive reads.",
      {
        stream_id: z.string(),
        max_events: z.number().int().min(1).max(HARD_STREAM_READ_MAX_EVENTS).optional(),
        timeout_sec: z.number().int().min(0).max(HARD_STREAM_READ_TIMEOUT_SEC).optional(),
        cursor: z.number().int().min(0).optional(),
        drain: z.boolean().optional()
      },
      (args) => sessions.read(String(args.stream_id), args),
      sessionAnnotations
    );

    tool("odds_api.list_streams", "List persistent MCP stream sessions opened by this server process.", {}, () => sessions.list(), LOCAL_READ_ONLY);

    tool(
      "odds_api.close_stream",
      "Close a persistent MCP stream session and release its connection.",
      { stream_id: z.string() },
      ({ stream_id }) => sessions.close(String(stream_id)),
      sessionAnnotations
    );
  }

  tool(
    "odds_api.get_market_schema",
    "Explain normalized market fields used by odds responses.",
    {},
    () => call("getMarketSchema")(),
    LOCAL_READ_ONLY
  );

  return { toolNames };
}

// ---------------------------------------------------------------------------------------------------------------
// Upstream fetch guard
// ---------------------------------------------------------------------------------------------------------------

export interface UpstreamFetchOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  clientTag?: string;
  refuseRedirects?: boolean;
  maxResponseBytes?: number;
  /** When set, X-API-Key is always replaced by this value (or removed when it returns nothing). */
  apiKey?: () => string | undefined;
}

/**
 * Wrap fetch so that every request stays under the configured API origin and base path, optionally refuses
 * redirects (which could leave that origin) and bounds the response body.
 */
export function createUpstreamFetch(options: UpstreamFetchOptions): FetchLike {
  const base = new URL(normalizeBaseUrl(options.baseUrl));
  const basePath = base.pathname.replace(/\/+$/, "");
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  return async (input, init = {}) => {
    const target = new URL(String(input));
    if (target.origin !== base.origin) {
      throw new UpstreamGuardError("Refused an upstream request outside the configured Odds API origin");
    }
    if (basePath && target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) {
      throw new UpstreamGuardError("Refused an upstream request outside the configured Odds API base path");
    }
    if (target.username || target.password) {
      throw new UpstreamGuardError("Refused an upstream request with credentials in the URL");
    }
    const headers = headersToRecord(init.headers as HeadersInit | undefined);
    if (options.clientTag) setHeader(headers, "X-Odds-Api-Client", options.clientTag);
    if (options.apiKey) {
      setHeader(headers, "X-API-Key", options.apiKey()?.trim() || undefined);
      setHeader(headers, "Authorization", undefined);
    }
    const response = await fetchImpl(target.toString(), {
      ...init,
      headers,
      ...(options.refuseRedirects ? { redirect: "manual" as RequestRedirect } : {})
    });
    if (options.refuseRedirects && response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpstreamGuardError(`Refused an upstream redirect (status ${response.status})`);
    }
    return options.maxResponseBytes ? limitResponseBody(response, options.maxResponseBytes) : response;
  };
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (Array.isArray(headers)) return Object.fromEntries(headers.map(([key, value]) => [key, value]));
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const record: Record<string, string> = {};
    (headers as Headers).forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  return { ...(headers as Record<string, string>) };
}

/** Set (or with `undefined`, remove) a header in a plain record, case-insensitively. */
function setHeader(headers: Record<string, string>, name: string, value: string | undefined): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
  }
  if (value !== undefined) headers[name] = value;
}

function limitResponseBody(response: Response, maxBytes: number): Response {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new UpstreamGuardError(`Upstream response too large (${declared} bytes; limit ${maxBytes}). Narrow the query.`);
  }
  if (!response.body) return response;
  let seen = 0;
  const limited = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > maxBytes) {
          controller.error(new UpstreamGuardError(`Upstream response exceeded ${maxBytes} bytes. Narrow the query.`));
          return;
        }
        controller.enqueue(chunk);
      }
    })
  );
  return new Response(limited, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// ---------------------------------------------------------------------------------------------------------------
// Results: output cap, errors, redaction
// ---------------------------------------------------------------------------------------------------------------

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

/**
 * Serialize a tool value under `maxChars`. Oversized results keep their shape: the largest array (up to four levels
 * deep) is shortened and a `_truncated` note with a "narrow your query" hint is added. A result
 * that cannot be shortened that way returns a bounded text preview.
 */
export function capJson(value: unknown, maxChars: number, indent?: number): string {
  const serialize = (v: unknown) => JSON.stringify(v, null, indent) ?? "null";
  const full = serialize(value);
  if (!Number.isFinite(maxChars) || full.length <= maxChars) return full;

  const hint = `Result exceeded the ${maxChars}-character output limit (${full.length} characters). Narrow the query (bookmakers, market_keys, types, periods, limit or cursor) to see the rest.`;
  let current: unknown = Array.isArray(value) ? { items: value } : value;
  const notes: { path: string; returned: number; total: number }[] = [];

  for (let round = 0; round < 4 && current && typeof current === "object"; round += 1) {
    const target = largestArray(current as Record<string, unknown>, notes.map((n) => n.path));
    if (!target) break;
    const total = target.array.length;
    const build = (count: number) =>
      withTruncation(setAtPath(current as Record<string, unknown>, target.path, target.array.slice(0, count)), [
        ...notes,
        { path: target.path.join("."), returned: count, total }
      ], hint);
    let lo = 0;
    let hi = total;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (serialize(build(mid)).length <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    current = setAtPath(current as Record<string, unknown>, target.path, target.array.slice(0, lo));
    notes.push({ path: target.path.join("."), returned: lo, total });
    const candidate = serialize(withTruncation(current as Record<string, unknown>, notes, hint));
    if (candidate.length <= maxChars) return candidate;
  }

  // Last resort: a text preview. Escaping can grow the preview when it is serialized again, so shrink until it fits.
  const envelope = { _truncated: { hint, original_chars: full.length }, preview: "" };
  let room = Math.max(0, maxChars - serialize(envelope).length);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    envelope.preview = full.slice(0, room);
    const text = serialize(envelope);
    if (text.length <= maxChars) return text;
    room = Math.max(0, room - (text.length - maxChars) - 16);
  }
  envelope.preview = "";
  return serialize(envelope).slice(0, maxChars);
}

function withTruncation(value: Record<string, unknown>, notes: { path: string; returned: number; total: number }[], hint: string) {
  return { ...value, _truncated: { arrays: notes, hint } };
}

const MAX_ARRAY_SEARCH_DEPTH = 4;

function largestArray(value: Record<string, unknown>, exclude: string[]): { path: string[]; array: unknown[] } | null {
  let best: { path: string[]; array: unknown[]; size: number } | null = null;
  const visit = (node: Record<string, unknown>, path: string[], depth: number) => {
    for (const [key, child] of Object.entries(node)) {
      if (depth === 0 && key === "_truncated") continue;
      const childPath = [...path, key];
      if (Array.isArray(child)) {
        if (child.length > 0 && !exclude.includes(childPath.join("."))) {
          const size = JSON.stringify(child)?.length ?? 0;
          if (!best || size > best.size) best = { path: childPath, array: child, size };
        }
      } else if (child && typeof child === "object" && depth + 1 < MAX_ARRAY_SEARCH_DEPTH) {
        visit(child as Record<string, unknown>, childPath, depth + 1);
      }
    }
  };
  visit(value, [], 0);
  return best;
}

function setAtPath(value: Record<string, unknown>, path: string[], replacement: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  if (!rest.length) return { ...value, [head]: replacement };
  return { ...value, [head]: setAtPath(value[head] as Record<string, unknown>, rest, replacement) };
}

/** Map any failure to a tool error result without stack traces, request headers or credentials. */
export function errorResult(error: unknown): ToolResult {
  const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : undefined;
  let message: string;
  if (error instanceof UpstreamGuardError) {
    message = error.message;
  } else if (status === 401 || status === 403) {
    message =
      `The Odds API rejected this API key (status ${status}). If the key was rotated, deleted or downgraded, reconnect ` +
      "the Odds API connector with a current key from https://odds-api.net/account.";
  } else if (status === 429) {
    message = "The Odds API rate limit or credit quota for this key was reached (status 429). Wait and retry, or check odds_api.get_usage.";
  } else if (status !== undefined) {
    message = `Odds API request failed with status ${status}.`;
  } else if (error instanceof Error && (error.name === "ZodError" || /required|Unsupported public stream endpoint/.test(error.message))) {
    message = error.message;
  } else {
    message = "The Odds API request failed. Try again, or narrow the query.";
  }
  const detail = status !== undefined ? upstreamDetail((error as { body?: unknown }).body) : undefined;
  const payload = { error: { message, ...(status !== undefined ? { status } : {}), ...(detail ? { detail } : {}) } };
  return { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
}

function upstreamDetail(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  let text: string;
  if (typeof body === "string") text = body;
  else if (typeof body === "object") {
    const record = body as Record<string, unknown>;
    const candidate = record.detail ?? record.message ?? record.error;
    text = typeof candidate === "string" ? candidate : JSON.stringify(candidate ?? record);
  } else text = String(body);
  return text.length > MAX_ERROR_DETAIL_CHARS ? `${text.slice(0, MAX_ERROR_DETAIL_CHARS)}...` : text;
}

/** Remove the caller's API key from every text block (defense in depth: upstream bodies should never echo it). */
export function redactResult(result: ToolResult, apiKey: string | undefined): ToolResult {
  const key = apiKey?.trim();
  if (!key || key.length < 8) return result;
  return {
    ...result,
    content: result.content.map((block) =>
      block.type === "text" && block.text.includes(key) ? { ...block, text: block.text.split(key).join("[redacted]") } : block
    )
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Bounded SSE samples
// ---------------------------------------------------------------------------------------------------------------

interface SampleTransport {
  baseUrl: string;
  fetchImpl: FetchLike;
  apiKey: () => string | undefined;
  mock: () => boolean;
}

interface StreamSampleOptions {
  max_events?: number;
  timeout_sec?: number;
  hard_timeout_sec?: number;
}

export interface StreamSampleResult {
  endpoint: string;
  elapsed_ms: number;
  stopped_reason: "max_events" | "timeout" | "stream_closed";
  count: number;
  events: SseMessage[];
  warning: string;
}

async function sampleSseStream(
  transport: SampleTransport,
  path: string,
  params: QueryParams,
  options: StreamSampleOptions = {}
): Promise<StreamSampleResult> {
  const maxEvents = boundedInteger(options.max_events, DEFAULT_STREAM_MAX_EVENTS, HARD_STREAM_MAX_EVENTS);
  const hardTimeout = options.hard_timeout_sec ?? HARD_STREAM_TIMEOUT_SEC;
  const timeoutSec = boundedInteger(options.timeout_sec, Math.min(DEFAULT_STREAM_TIMEOUT_SEC, hardTimeout), hardTimeout);
  const endpoint = buildStreamUrl(transport.baseUrl, path, params);
  const startedAt = Date.now();

  if (transport.mock()) {
    const events = oddsApiMockSseMessages(endpoint).slice(0, maxEvents);
    return {
      endpoint,
      elapsed_ms: Date.now() - startedAt,
      stopped_reason: events.length >= maxEvents ? "max_events" : "stream_closed",
      count: events.length,
      events,
      warning: STREAM_SAMPLE_WARNING
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutSec * 1000);
  const events: SseMessage[] = [];
  let stoppedReason: StreamSampleResult["stopped_reason"] = "stream_closed";
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  const apiKey = transport.apiKey()?.trim();
  if (apiKey) headers["X-API-Key"] = apiKey;

  try {
    const response = await transport.fetchImpl(endpoint, { headers, signal: controller.signal });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw Object.assign(new Error(`SSE sample request failed with status ${response.status}`), {
        status: response.status,
        body: text.slice(0, MAX_ERROR_DETAIL_CHARS)
      });
    }
    if (!response.body) {
      throw new Error("SSE sample response did not include a readable body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (events.length < maxEvents) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (error) {
        if (controller.signal.aborted) {
          stoppedReason = "timeout";
          break;
        }
        throw error;
      }

      if (readResult.done) {
        stoppedReason = "stream_closed";
        break;
      }

      buffer += decoder.decode(readResult.value, { stream: true });
      const parsed = consumeSseBuffer(buffer);
      buffer = parsed.remainder;
      for (const event of parsed.events) {
        events.push(event);
        if (events.length >= maxEvents) {
          stoppedReason = "max_events";
          break;
        }
      }
    }

    if (events.length >= maxEvents) {
      stoppedReason = "max_events";
      await reader.cancel().catch(() => undefined);
    }
  } catch (error) {
    if (controller.signal.aborted) {
      stoppedReason = "timeout";
    } else {
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }

  return {
    endpoint,
    elapsed_ms: Date.now() - startedAt,
    stopped_reason: stoppedReason,
    count: events.length,
    events,
    warning: STREAM_SAMPLE_WARNING
  };
}

function boundedInteger(value: number | undefined, fallback: number, max: number, min = 1): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(Number(value))));
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}
