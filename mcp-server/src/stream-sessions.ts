// Node-only persistent stream broker for the stdio MCP server. It holds upstream SSE or WebSocket
// connections and an in-memory buffer per session, so it is not used by the hosted (stateless) server.
import WebSocket, { type RawData } from "ws";

import { oddsApiMockSseMessages, type QueryParams } from "@odds-api/client";

import { consumeSseBuffer, extractResume, safeJson, type SseMessage } from "./sse.js";
import {
  buildStreamUrl,
  streamFamilyForEndpoint,
  streamPath,
  streamQueryParams,
  streamTransport,
  validateStreamArgs,
  type OpenStreamArgs,
  type PersistentStreamEndpoint,
  type PersistentStreamTransport,
  type PublicStreamFamily
} from "./streams.js";
import type { StreamSessionBroker } from "./tools.js";

const DEFAULT_PERSISTENT_BUFFER_LIMIT = 200;
export const HARD_PERSISTENT_BUFFER_LIMIT = 5000;
const DEFAULT_STREAM_READ_MAX_EVENTS = 50;
export const HARD_STREAM_READ_MAX_EVENTS = 500;
export const HARD_STREAM_READ_TIMEOUT_SEC = 60;
const MAX_RECONNECT_DELAY_MS = 30_000;
const PERSISTENT_STREAM_WARNING =
  "Persistent MCP stream sessions maintain direct upstream SSE or WebSocket connections with reconnects and a bounded in-memory buffer. Production browser apps should still use their own backend relay or connect to Odds API with a safe server-side auth flow.";

export interface PersistentStreamManagerOptions {
  baseUrl: string;
  apiKey: () => string | undefined;
  mock: () => boolean;
}

type PersistentStreamStatus = "connecting" | "open" | "reconnecting" | "closed" | "error";


interface PersistentStreamSpec {
  endpoint: PersistentStreamEndpoint;
  transport: PersistentStreamTransport;
  family: PublicStreamFamily;
  baseUrl: string;
  path: string;
  mockPath: string;
  url: string;
  mockUrl: string;
  params: QueryParams;
  bufferLimit: number;
  initialResume?: string;
}

interface BufferedStreamMessage extends SseMessage {
  sequence: number;
}

interface PersistentStreamState {
  id: string;
  spec: PersistentStreamSpec;
  endpoint: PersistentStreamEndpoint;
  transport: PersistentStreamTransport;
  path: string;
  url: string;
  status: PersistentStreamStatus;
  created_at: string;
  updated_at: string;
  events: BufferedStreamMessage[];
  next_sequence: number;
  last_resume?: string;
  reconnect_count: number;
  resync_required: boolean;
  dropped_events: number;
  buffer_limit: number;
  closed_by_client: boolean;
  error?: string;
  controller?: AbortController;
  socket?: WebSocket;
}

interface StreamReadOptions {
  max_events?: number;
  timeout_sec?: number;
  cursor?: number;
  drain?: boolean;
}

export class PersistentStreamManager implements StreamSessionBroker {
  private readonly streams = new Map<string, PersistentStreamState>();

  constructor(private readonly options: PersistentStreamManagerOptions) {}

  private authHeaders(): Record<string, string> {
    const apiKey = this.options.apiKey()?.trim();
    return apiKey ? { "X-API-Key": apiKey } : {};
  }

  async open(args: OpenStreamArgs) {
    const spec = buildPersistentStreamSpec(this.options.baseUrl, args);
    const stream: PersistentStreamState = {
      id: createStreamId(),
      spec,
      endpoint: spec.endpoint,
      transport: spec.transport,
      path: spec.path,
      url: spec.url,
      status: "connecting",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      events: [],
      next_sequence: 1,
      last_resume: spec.initialResume,
      reconnect_count: 0,
      resync_required: false,
      dropped_events: 0,
      buffer_limit: spec.bufferLimit,
      closed_by_client: false
    };
    this.streams.set(stream.id, stream);

    if (this.options.mock()) {
      stream.status = "open";
      this.pushMany(stream, oddsApiMockSseMessages(spec.mockUrl));
      return this.summary(stream, { warning: PERSISTENT_STREAM_WARNING });
    }

    this.startBroker(stream);
    return this.summary(stream, { warning: PERSISTENT_STREAM_WARNING });
  }

  async read(streamId: string, options: StreamReadOptions = {}) {
    const stream = this.requireStream(streamId);
    const maxEvents = boundedInteger(options.max_events, DEFAULT_STREAM_READ_MAX_EVENTS, HARD_STREAM_READ_MAX_EVENTS);
    const timeoutSec = boundedInteger(options.timeout_sec, 0, HARD_STREAM_READ_TIMEOUT_SEC, 0);
    const cursor = normalizeCursor(options.cursor);
    const drain = cursor === undefined ? options.drain !== false : false;
    const deadline = Date.now() + timeoutSec * 1000;

    while (!this.hasReadableEvents(stream, cursor) && stream.status !== "closed" && stream.status !== "error" && Date.now() < deadline) {
      await delay(100);
    }

    const oldestBeforeRead = this.oldestSequence(stream);
    const missedEvents = cursor !== undefined && oldestBeforeRead !== null && cursor < oldestBeforeRead - 1;
    const events =
      cursor === undefined
        ? stream.events.slice(0, maxEvents)
        : stream.events.filter((event) => event.sequence > cursor).slice(0, maxEvents);
    if (drain && cursor === undefined) {
      stream.events.splice(0, events.length);
    }
    if (missedEvents) {
      stream.resync_required = true;
    }
    stream.updated_at = new Date().toISOString();
    const latestSequence = this.latestSequence(stream);
    return {
      ...this.summary(stream),
      count: events.length,
      events,
      cursor: cursor ?? null,
      next_cursor: events.length ? events[events.length - 1].sequence : cursor ?? latestSequence,
      drain,
      missed_events: missedEvents
    };
  }

  list() {
    return {
      count: this.streams.size,
      streams: [...this.streams.values()].map((stream) => this.summary(stream))
    };
  }

  async close(streamId: string) {
    const stream = this.requireStream(streamId);
    stream.closed_by_client = true;
    stream.status = "closed";
    stream.updated_at = new Date().toISOString();
    stream.controller?.abort();
    stream.socket?.close();
    this.streams.delete(streamId);
    return this.summary(stream);
  }

  private startBroker(stream: PersistentStreamState): void {
    void this.runBroker(stream);
  }

  private async runBroker(stream: PersistentStreamState): Promise<void> {
    let attempt = 0;
    while (!stream.closed_by_client) {
      stream.url = this.connectionUrl(stream);
      stream.status = attempt === 0 && stream.next_sequence === 1 ? "connecting" : "reconnecting";
      stream.updated_at = new Date().toISOString();

      try {
        if (stream.transport === "sse") {
          await this.connectSse(stream);
        } else {
          await this.connectWebSocket(stream);
        }
        if (stream.closed_by_client) break;
        if ((stream.status as PersistentStreamStatus) === "open") attempt = 0;
        stream.error = "Upstream stream closed";
      } catch (error) {
        if (stream.closed_by_client) break;
        stream.error = errorMessage(error);
        if (isTerminalStreamError(error)) {
          stream.status = "error";
          stream.updated_at = new Date().toISOString();
          return;
        }
      }

      if (stream.closed_by_client) break;
      stream.reconnect_count += 1;
      attempt += 1;
      stream.status = "reconnecting";
      stream.updated_at = new Date().toISOString();
      await delay(reconnectDelayMs(attempt));
    }

    stream.status = "closed";
    stream.updated_at = new Date().toISOString();
  }

  private async connectSse(stream: PersistentStreamState): Promise<void> {
    const controller = new AbortController();
    stream.controller = controller;
    try {
      const response = await fetch(stream.url, {
        headers: { Accept: "text/event-stream", ...this.authHeaders() },
        signal: controller.signal
      });
      if (!response.ok) {
        const body = await response.text();
        throw new StreamHttpError(response.status, `SSE stream failed with status ${response.status}: ${body}`);
      }
      if (!response.body) {
        throw new Error("SSE stream response did not include a readable body");
      }
      stream.status = "open";
      delete stream.error;
      stream.updated_at = new Date().toISOString();

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stream.closed_by_client) {
        const readResult = await reader.read();
        if (readResult.done) break;
        buffer += decoder.decode(readResult.value, { stream: true });
        const parsed = consumeSseBuffer(buffer);
        buffer = parsed.remainder;
        this.pushMany(stream, parsed.events);
      }
    } finally {
      if (stream.controller === controller) {
        stream.controller = undefined;
      }
      stream.updated_at = new Date().toISOString();
    }
  }

  private connectWebSocket(stream: PersistentStreamState): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(stream.url, {
        headers: this.authHeaders()
      });
      stream.socket = socket;
      let settled = false;
      let socketError: Error | undefined;

      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (stream.socket === socket) {
          stream.socket = undefined;
        }
        stream.updated_at = new Date().toISOString();
        callback();
      };

      socket.on("open", () => {
        stream.status = "open";
        delete stream.error;
        stream.updated_at = new Date().toISOString();
      });
      socket.on("message", (data) => {
        const event = parseWebSocketMessage(data);
        if (event) this.pushMany(stream, [event]);
      });
      socket.on("error", (error) => {
        socketError = error instanceof Error ? error : new Error(String(error));
      });
      socket.on("close", (code, reason) => {
        settle(() => {
          if (stream.closed_by_client) {
            resolve();
            return;
          }
          if (socketError) {
            reject(socketError);
            return;
          }
          if (isTerminalWebSocketClose(code)) {
            reject(new Error(`WebSocket closed with code ${code}: ${rawDataToString(reason)}`));
            return;
          }
          resolve();
        });
      });
    });
  }

  private pushMany(stream: PersistentStreamState, events: SseMessage[]): void {
    for (const event of events) {
      const buffered = { ...event, sequence: stream.next_sequence++ };
      stream.events.push(buffered);
      const resume = extractResume(event);
      if (resume) stream.last_resume = resume;
      if (event.event === "resync") stream.resync_required = true;
      if (stream.events.length > stream.buffer_limit) {
        stream.events.shift();
        stream.dropped_events += 1;
        stream.resync_required = true;
      }
    }
    if (events.length) stream.updated_at = new Date().toISOString();
  }

  private connectionUrl(stream: PersistentStreamState): string {
    if (stream.next_sequence === 1 && stream.reconnect_count === 0) {
      return stream.spec.url;
    }
    const params = { ...stream.spec.params };
    if (stream.last_resume) {
      params.since = stream.last_resume;
      params.catchup = true;
    }
    return buildStreamUrl(stream.spec.baseUrl, stream.spec.path, params, stream.spec.transport);
  }

  private hasReadableEvents(stream: PersistentStreamState, cursor: number | undefined): boolean {
    if (cursor === undefined) return stream.events.length > 0;
    return stream.events.some((event) => event.sequence > cursor);
  }

  private oldestSequence(stream: PersistentStreamState): number | null {
    return stream.events.length ? stream.events[0].sequence : null;
  }

  private latestSequence(stream: PersistentStreamState): number {
    return stream.next_sequence - 1;
  }

  private requireStream(streamId: string): PersistentStreamState {
    const stream = this.streams.get(streamId);
    if (!stream) throw new Error(`Unknown stream_id: ${streamId}`);
    return stream;
  }

  private summary(stream: PersistentStreamState, extra: Record<string, unknown> = {}) {
    return {
      stream_id: stream.id,
      endpoint: stream.endpoint,
      transport: stream.transport,
      path: stream.path,
      url: stream.url,
      status: stream.status,
      sequence: this.latestSequence(stream),
      latest_sequence: this.latestSequence(stream),
      oldest_sequence: this.oldestSequence(stream),
      last_resume: stream.last_resume ?? null,
      reconnect_count: stream.reconnect_count,
      buffered_events: stream.events.length,
      dropped_events: stream.dropped_events,
      resync_required: stream.resync_required,
      buffer_limit: stream.buffer_limit,
      created_at: stream.created_at,
      updated_at: stream.updated_at,
      ...(stream.error ? { error: stream.error } : {}),
      ...extra
    };
  }
}

class StreamHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "StreamHttpError";
  }
}

function buildPersistentStreamSpec(baseUrl: string, args: OpenStreamArgs): PersistentStreamSpec {
  const endpoint = args.endpoint;
  const family = streamFamilyForEndpoint(endpoint);
  validateStreamArgs(family, args);
  const transport = streamTransport(endpoint);
  const path = streamPath(endpoint, args.event_id);
  const mockPath = streamPath(family.sseEndpoint, args.event_id);
  const params = streamQueryParams(args);

  return {
    endpoint,
    transport,
    family,
    baseUrl,
    path,
    mockPath,
    url: buildStreamUrl(baseUrl, path, params, transport),
    mockUrl: buildStreamUrl(baseUrl, mockPath, params, "sse"),
    params,
    bufferLimit: boundedInteger(args.buffer_limit, DEFAULT_PERSISTENT_BUFFER_LIMIT, HARD_PERSISTENT_BUFFER_LIMIT),
    initialResume: typeof args.since === "string" && args.since.trim() ? args.since.trim() : undefined
  };
}

function boundedInteger(value: number | undefined, fallback: number, max: number, min = 1): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(Number(value))));
}

function normalizeCursor(value: number | undefined): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Math.max(0, Math.trunc(Number(value)));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function reconnectDelayMs(attempt: number): number {
  const capped = Math.min(MAX_RECONNECT_DELAY_MS, 500 * 2 ** Math.max(0, attempt - 1));
  return Math.trunc(capped * (0.75 + Math.random() * 0.5));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTerminalStreamError(error: unknown): boolean {
  if (error instanceof StreamHttpError) {
    return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 409 && error.status !== 429;
  }
  return false;
}

function isTerminalWebSocketClose(code: number): boolean {
  return code === 1008;
}

function createStreamId(): string {
  return `stream_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function parseWebSocketMessage(data: RawData): SseMessage | null {
  const text = rawDataToString(data);
  if (!text) return null;
  const parsed = safeJson(text);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if ("event" in record && "data" in record) {
      return {
        event: String(record.event || "message"),
        data: record.data,
        ...(typeof record.id === "string" ? { id: record.id } : {}),
        ...(typeof record.retry === "number" ? { retry: record.retry } : {})
      };
    }
    return { event: "message", data: record };
  }
  return { event: "message", data: parsed };
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return String(data);
}
