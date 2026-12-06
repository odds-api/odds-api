# Changelog: @odds-api/mcp

## 0.3.0 - Unreleased (release together with the other two packages)

Depends on `@odds-api/client` `^0.3.0`. Includes the 0.2.0 changes below, which were never published on their own.

### Added

- `registerOddsApiTools(server, { apiKey, baseUrl, ... })`, exported from `@odds-api/mcp` and the Node-free subpath `@odds-api/mcp/tools`. It registers the tool set on any MCP server with `registerTool` (SDK v1 or v2), so the same tools serve stdio and the hosted Streamable HTTP server at `https://mcp.odds-api.net/mcp`.
- Hosted mode (`hosted: true`): the persistent stream-session tools (`open_stream`, `read_stream`, `list_streams`, `close_stream`) are not registered; results are capped (default 40,000 characters) with a `_truncated` note and a "narrow your query" hint; list tools default to `limit=25`; stream samples stop after 20 s; every upstream request must stay under the configured API origin and base path, redirects are refused and response bodies are bounded (2 MiB); only the caller's own key is sent; the key is redacted from every result.
- Tool annotations: data tools are marked `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, so chat clients do not ask for confirmation on every call.
- Optional `clientTag` sent upstream as `X-Odds-Api-Client`.
- Type declarations (`dist/*.d.ts`) and an `exports` map.

### Changed

- Tool failures return a structured `isError` result (`{"error": {"message", "status", "detail"}}`); a 401 or 403 tells the user to reconnect with a current key. Upstream detail is cut to 500 characters.
- `@modelcontextprotocol/sdk` `^1.32.2` and `zod` `^4.2.0` (was `^1.20.0` and `^3.24.1`).
- The stdio entry point detects being run through an `npx` bin symlink.
- Source split into `tools.ts` (shared tools), `streams.ts`, `sse.ts`, `stream-sessions.ts` (Node-only broker) and `index.ts` (stdio). `createServer()` and the stdio behavior are unchanged.

## 0.2.0 - Never published (shipped in 0.3.0)

Released at the same version as `@odds-api/client` and the Python SDK `odds-api-client`. Depends on `@odds-api/client` `^0.2.0`.

### Added

- 25 new tools (41 in total, up from 16): `get_api_metadata`, `get_status`, `get_coverage`, `get_account`, `get_usage`, `get_limits`, `list_live_events`, `get_event`, `get_event_bookmakers`, `get_bookmaker_countries`, `get_racing_event`, `get_exchange_orderbook`, `get_exchange_markets`, `get_betfair_event_markets`, `get_prediction_market_orderbook`, `get_stream_connection`, the bounded stream samplers `sample_event_odds_history_stream`, `sample_exchange_orderbook_stream`, `sample_prediction_orderbook_stream`, `sample_racing_events_stream` and `sample_racing_odds_stream`, and the persistent stream broker tools `open_stream`, `read_stream`, `list_streams` and `close_stream`.
- Stream families for odds, odds history, exchange order books, prediction-market order books, bets, racing events and racing odds over SSE and WebSocket.
- `ws` runtime dependency for WebSocket stream sessions.
- This changelog; README links now point to absolute GitHub URLs so they work on npmjs.com.

## 0.1.0 - 2026-05-02

- First npm release with 16 tools for events, odds, bookmaker comparison, arbitrage, positive EV, line movement, catalog metadata, results, racing, streaming info, bounded odds and bets stream samples, and the market schema; mock mode.
