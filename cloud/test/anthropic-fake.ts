import { expect } from "vitest";
import { llm } from "../src/worker/captions";

// The Anthropic API as the SDK reaches it (`llm.fetch`), the way the fake Dropbox stands in for Dropbox: batches are
// created, looked at and read, and every request is kept so a test can see exactly what was asked. Answers are built
// when the API is "called", inside the object that calls it.

export interface BatchRequest {
  custom_id: string;
  params: {
    model: string; max_tokens: number; system: string; thinking?: unknown; temperature?: unknown;
    output_config: { effort: string; format: { type: string; schema: Record<string, unknown> } };
    messages: { role: string; content: { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[] }[];
  };
}

export interface Usage { input_tokens: number; output_tokens: number }
export type Item = Record<string, unknown>;

const message = (stop_reason: string, text: string, usage: Usage, extra: Record<string, unknown> = {}) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text }],
  stop_reason, stop_sequence: null, usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...usage }, ...extra,
});

export const USAGE: Usage = { input_tokens: 480, output_tokens: 130 };

// One line of a batch's results, as the API writes it.
export const result = {
  ok: (id: string | number, o: { caption?: string; tags?: unknown; usage?: Usage; text?: string } = {}): Item => ({
    custom_id: String(id),
    result: {
      type: "succeeded",
      message: message("end_turn", o.text ?? JSON.stringify({ caption: o.caption ?? `A photo numbered ${id}.`, tags: o.tags ?? ["photo", "test"] }), o.usage ?? USAGE),
    },
  }),
  refusal: (id: string | number): Item => ({
    custom_id: String(id),
    result: { type: "succeeded", message: message("refusal", "", { input_tokens: 480, output_tokens: 3 }, { stop_details: { type: "refusal", category: "general_harms", explanation: null } }) },
  }),
  truncated: (id: string | number): Item => ({
    custom_id: String(id),
    result: { type: "succeeded", message: message("max_tokens", '{"caption": "A bea', { input_tokens: 480, output_tokens: 1024 }) },
  }),
  stop: (id: string | number, reason: string): Item => ({ custom_id: String(id), result: { type: "succeeded", message: message(reason, "", USAGE) } }),
  errored: (id: string | number, type: string): Item => ({
    custom_id: String(id), result: { type: "errored", error: { type: "error", request_id: "req_1", error: { type, message: `${type} happened` } } },
  }),
  expired: (id: string | number): Item => ({ custom_id: String(id), result: { type: "expired" } }),
  canceled: (id: string | number): Item => ({ custom_id: String(id), result: { type: "canceled" } }),
};

interface Batch { id: string; requests: BatchRequest[]; ended: boolean; gone: boolean; items: ((requests: BatchRequest[]) => Item[]) | null }

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const apiError = (status: number, type: string, headers: Record<string, string> = {}) =>
  json({ type: "error", error: { type, message: `${type} (${status})` }, request_id: "req_x" }, status, headers);

let counter = 0;

export function fakeAnthropic() {
  const batches = new Map<string, Batch>();
  const log: { method: string; path: string; headers: Headers }[] = [];
  const on: { create?: (requests: BatchRequest[]) => Response | undefined; retrieve?: (id: string) => Response | undefined; results?: (lines: string[]) => Response } = {};
  const view = (b: Batch) => ({
    id: b.id, type: "message_batch", processing_status: b.ended ? "ended" : "in_progress", created_at: "2026-12-05T10:00:00Z",
    expires_at: "2026-12-06T10:00:00Z", ended_at: b.ended ? "2026-12-05T10:30:00Z" : null, cancel_initiated_at: null, archived_at: null,
    request_counts: { processing: b.ended ? 0 : b.requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
    results_url: b.ended ? `https://api.anthropic.com/v1/messages/batches/${b.id}/results` : null,
  });
  llm.fetch = async (url, init) => {
    const u = new URL(String(url instanceof Request ? url.url : url));
    const method = init?.method ?? "GET";
    log.push({ method, path: u.pathname, headers: new Headers(init?.headers) });
    if (method === "POST" && u.pathname === "/v1/messages/batches") {
      const requests = (JSON.parse(String(init!.body)) as { requests: BatchRequest[] }).requests;
      const refused = on.create?.(requests);
      if (refused) return refused;
      const b: Batch = { id: `msgbatch_${++counter}`, requests, ended: false, gone: false, items: null };
      batches.set(b.id, b);
      return json(view(b));
    }
    const m = /^\/v1\/messages\/batches\/([\w-]+)(\/results)?$/.exec(u.pathname);
    const b = m ? batches.get(m[1]) : undefined;
    if (!m || !b || b.gone) return apiError(404, "not_found_error");
    if (!m[2]) return on.retrieve?.(b.id) ?? json(view(b));
    // The results are JSON lines, in no order that matters: here, the reverse of the order they were asked for.
    const items = b.items ? b.items(b.requests) : b.requests.map((r) => result.ok(r.custom_id));
    const lines = items.reverse().map((i) => JSON.stringify(i) + "\n");
    if (on.results) return on.results(lines);
    return new Response(lines.join(""), { headers: { "content-type": "application/binary" } });
  };
  return {
    batches, log, on,
    // Every batch created, oldest first.
    created: () => [...batches.values()],
    last: () => [...batches.values()].at(-1)!,
    // The batch has ended; `items` says what each request came to (default: every one a caption).
    end(b: Batch = [...batches.values()].at(-1)!, items?: (requests: BatchRequest[]) => Item[]) {
      b.ended = true;
      b.items = items ?? null;
    },
    gone(b: Batch) { b.gone = true; },
    calls: (path: RegExp) => log.filter((l) => path.test(`${l.method} ${l.path}`)).length,
    error: apiError,
    json,
  };
}

// The text of the one image of a request, decoded.
export function sentImage(r: BatchRequest): string {
  const block = r.params.messages[0].content.find((c) => c.type === "image");
  expect(block?.source).toMatchObject({ type: "base64", media_type: "image/jpeg" });
  return atob(block!.source!.data);
}
