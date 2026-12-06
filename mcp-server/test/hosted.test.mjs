import assert from "node:assert/strict";
import test from "node:test";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  PERSISTENT_STREAM_TOOL_NAMES,
  UpstreamGuardError,
  capJson,
  createUpstreamFetch,
  registerOddsApiTools
} from "../dist/tools.js";

const BASE = "https://api.example.test/v1";
const KEY = "oa_test_key_1234567890abcdef";

function hostedServer(fetchImpl, extra = {}) {
  const server = new McpServer({ name: "odds-api-test", version: "0.0.0" });
  const { toolNames } = registerOddsApiTools(server, {
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl,
    hosted: true,
    clientTag: "hosted-mcp/test",
    ...extra
  });
  return { server, toolNames };
}

async function call(server, name, args = {}) {
  return server._registeredTools[name].handler(args, {});
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

test("hosted mode drops the persistent stream-session tools and keeps the rest", () => {
  const { server, toolNames } = hostedServer(async () => json({}));
  for (const name of PERSISTENT_STREAM_TOOL_NAMES) {
    assert.equal(toolNames.includes(name), false, `${name} must not be registered in hosted mode`);
    assert.equal(server._registeredTools[name], undefined);
  }
  assert.equal(toolNames.length, 37);
  assert.ok(toolNames.includes("odds_api.sample_odds_stream"));
  assert.ok(toolNames.includes("odds_api.get_odds"));
});

test("stdio-style registration with a broker keeps all 41 tools", () => {
  const server = new McpServer({ name: "t", version: "0" });
  const broker = { open: async () => ({}), read: async () => ({}), list: () => ({}), close: async () => ({}) };
  const { toolNames } = registerOddsApiTools(server, { baseUrl: BASE, streamSessions: broker });
  assert.equal(toolNames.length, 41);
});

test("every hosted tool is annotated read-only and non-destructive", () => {
  const { server, toolNames } = hostedServer(async () => json({}));
  for (const name of toolNames) {
    const annotations = server._registeredTools[name].annotations;
    assert.equal(annotations?.readOnlyHint, true, name);
    assert.equal(annotations?.destructiveHint, false, name);
  }
});

test("works with any registrar exposing registerTool (SDK v2 shape)", () => {
  const seen = [];
  registerOddsApiTools({ registerTool: (name, config) => seen.push([name, config]) }, { baseUrl: BASE, hosted: true });
  assert.equal(seen.length, 37);
  assert.ok(seen.every(([, config]) => config.inputSchema && typeof config.inputSchema.safeParse === "function"));
});

test("hosted calls send only the grant key, the client tag and stay on the API origin", async () => {
  const original = process.env.ODDS_API_KEY;
  process.env.ODDS_API_KEY = "ambient_env_key_should_never_leave";
  const seen = [];
  try {
    const { server } = hostedServer(async (url, init) => {
      seen.push({ url: String(url), headers: init.headers, redirect: init.redirect });
      return json({ account_id: "acct_1" });
    });
    const result = await call(server, "odds_api.get_account");
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), { account_id: "acct_1" });
  } finally {
    if (original === undefined) delete process.env.ODDS_API_KEY;
    else process.env.ODDS_API_KEY = original;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `${BASE}/me`);
  assert.equal(seen[0].headers["X-API-Key"], KEY);
  assert.equal(seen[0].headers["X-Odds-Api-Client"], "hosted-mcp/test");
  assert.equal(seen[0].redirect, "manual");
});

test("hosted list tools default to a bounded first page", async () => {
  const urls = [];
  const { server } = hostedServer(async (url) => {
    urls.push(new URL(String(url)));
    return json({ items: [] });
  });
  await call(server, "odds_api.search_events", { sport: "soccer" });
  await call(server, "odds_api.search_events", { sport: "soccer", limit: 5 });
  assert.equal(urls[0].searchParams.get("limit"), "25");
  assert.equal(urls[1].searchParams.get("limit"), "5");
});

test("upstream guard refuses other hosts, other paths, credentials in URLs and redirects", async () => {
  const guarded = createUpstreamFetch({ baseUrl: BASE, refuseRedirects: true, fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }) });
  await assert.rejects(guarded("https://evil.test/v1/me"), UpstreamGuardError);
  await assert.rejects(guarded("https://api.example.test/internal/admin"), UpstreamGuardError);
  await assert.rejects(guarded("https://api.example.test/v1x/me"), UpstreamGuardError);
  await assert.rejects(guarded("https://user:pw@api.example.test/v1/me"), UpstreamGuardError);
  await assert.rejects(guarded("http://api.example.test/v1/me"), UpstreamGuardError);
  await assert.rejects(guarded(`${BASE}/me`), /redirect/);
});

test("upstream guard bounds the response body", async () => {
  const big = "x".repeat(2048);
  const declared = createUpstreamFetch({ baseUrl: BASE, maxResponseBytes: 1024, fetchImpl: async () => new Response(big, { headers: { "content-length": "2048" } }) });
  await assert.rejects(declared(`${BASE}/me`), /too large/);
  const streamed = createUpstreamFetch({
    baseUrl: BASE,
    maxResponseBytes: 1024,
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(big));
            controller.close();
          }
        })
      )
  });
  const response = await streamed(`${BASE}/me`);
  await assert.rejects(response.text(), /exceeded/);
});

test("hosted output is capped server-side with a narrow-your-query hint", async () => {
  const items = Array.from({ length: 5000 }, (_, i) => ({ i, bookmaker: "book", market_key: "h2h", price: 1.5 + i / 1000 }));
  const { server } = hostedServer(async () => json({ event_id: "e1", items }), { maxOutputChars: 10_000 });
  const result = await call(server, "odds_api.get_odds", { event_id: "e1" });
  const text = result.content[0].text;
  assert.ok(text.length <= 10_000, `got ${text.length}`);
  const parsed = JSON.parse(text);
  assert.equal(parsed.event_id, "e1");
  assert.ok(parsed.items.length > 0 && parsed.items.length < 5000);
  assert.equal(parsed._truncated.arrays[0].path, "items");
  assert.equal(parsed._truncated.arrays[0].total, 5000);
  assert.match(parsed._truncated.hint, /Narrow the query/);
});

test("capJson falls back to a bounded preview for unsplittable values", () => {
  const text = capJson({ blob: "y".repeat(50_000) }, 2_000);
  assert.ok(text.length <= 2_000);
  assert.ok(JSON.parse(text)._truncated);
});

test("rejected keys produce a reconnect hint and never echo the key", async () => {
  const { server } = hostedServer(async () => json({ detail: `invalid api key ${KEY}` }, 401));
  const result = await call(server, "odds_api.get_usage");
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.equal(text.includes(KEY), false);
  assert.match(text, /reconnect/i);
  assert.match(text, /\[redacted\]/);
});

test("unexpected failures return a generic error without internals", async () => {
  const { server } = hostedServer(async () => {
    throw new Error(`socket hang up while sending X-API-Key: ${KEY}`);
  });
  const result = await call(server, "odds_api.get_sports");
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text.includes(KEY), false);
  assert.equal(result.content[0].text.includes("socket hang up"), false);
});

test("hosted sample tools use the guarded fetch with the grant key", async () => {
  let seen;
  const { server } = hostedServer(async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return new Response("event: delta\ndata: {\"i\":1}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const result = await call(server, "odds_api.sample_bets_stream", { strategies: "arbitrage", max_events: 1, timeout_sec: 30 });
  const sample = JSON.parse(result.content[0].text);
  assert.equal(sample.count, 1);
  assert.equal(new URL(seen.url).pathname, "/v1/bets/stream");
  assert.equal(seen.headers["X-API-Key"], KEY);
});

test("hosted mock mode works without a key and makes no network calls", async () => {
  const server = new McpServer({ name: "t", version: "0" });
  registerOddsApiTools(server, {
    baseUrl: BASE,
    hosted: true,
    mock: true,
    fetchImpl: async () => {
      throw new Error("network must not be used in mock mode");
    }
  });
  const result = await call(server, "odds_api.get_sports");
  assert.equal(result.isError, undefined);
  assert.ok(JSON.parse(result.content[0].text));
});

test("hosted streaming info points to the local package for persistent sessions", async () => {
  const { server } = hostedServer(async () => json({}));
  const info = JSON.parse((await call(server, "odds_api.get_streaming_info")).content[0].text);
  assert.match(info.guidance.mcp_persistent, /does not keep persistent stream sessions/);
});

test("capJson never exceeds the cap, even for escape-heavy or deeply nested results", () => {
  const escapey = capJson({ blob: '"\\'.repeat(30_000) }, 4_000);
  assert.ok(escapey.length <= 4_000, `escape-heavy result is ${escapey.length}`);
  JSON.parse(escapey);
  const deep = { a: { b: { c: { items: Array.from({ length: 4000 }, (_, i) => ({ i, s: "x".repeat(20) })) } } } };
  const text = capJson(deep, 5_000);
  assert.ok(text.length <= 5_000, `nested result is ${text.length}`);
  const parsed = JSON.parse(text);
  assert.equal(parsed._truncated.arrays[0].path, "a.b.c.items");
  assert.ok(parsed.a.b.c.items.length > 0);
});

test("path identifiers reject . and .. so URL normalization cannot change the endpoint", async () => {
  const urls = [];
  const { server } = hostedServer(async (url) => {
    urls.push(String(url));
    return json({});
  });
  for (const bad of ["..", "."]) {
    const result = await server._registeredTools["odds_api.get_results"].handler({ event_id: bad }, {}).catch((e) => ({ thrown: e }));
    const parsed = server._registeredTools["odds_api.get_results"].inputSchema.safeParse({ event_id: bad });
    assert.equal(parsed.success, false);
    void result;
  }
  const ok = server._registeredTools["odds_api.get_results"].inputSchema.safeParse({ event_id: "evt..1" });
  assert.equal(ok.success, true);
});
