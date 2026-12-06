export interface SseMessage {
  event: string;
  data: unknown;
  id?: string;
  retry?: number;
}

export function extractResume(event: SseMessage): string | undefined {
  const data = event.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const resume = (data as Record<string, unknown>).resume;
    if (typeof resume === "string" && resume.trim()) return resume.trim();
  }
  if (typeof event.id === "string" && event.id.trim()) return event.id.trim();
  return undefined;
}

export function consumeSseBuffer(buffer: string): { events: SseMessage[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const chunks = normalized.split("\n\n");
  const remainder = chunks.pop() ?? "";
  return {
    events: chunks.map(parseSseFrame).filter((event): event is SseMessage => event !== null),
    remainder
  };
}

export function parseSseFrame(frame: string): SseMessage | null {
  const lines = frame.split("\n");
  const dataLines: string[] = [];
  let event = "message";
  let id: string | undefined;
  let retry: number | undefined;
  let sawComment = false;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith(":")) {
      sawComment = true;
      continue;
    }
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const rawValue = separator === -1 ? "" : line.slice(separator + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "event") event = value || "message";
    if (field === "data") dataLines.push(value);
    if (field === "id") id = value;
    if (field === "retry") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed)) retry = parsed;
    }
  }

  if (!dataLines.length) {
    return sawComment ? { event: "heartbeat", data: {} } : null;
  }

  const dataText = dataLines.join("\n");
  return {
    event,
    data: safeJson(dataText),
    ...(id ? { id } : {}),
    ...(retry !== undefined ? { retry } : {})
  };
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
