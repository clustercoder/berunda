import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export type StreamFormat = "fragments" | "legacy" | "garbage";

export interface CompletionRequest {
  chat_session_id: string | null;
  prompt: string;
  thinking_enabled: boolean;
  search_enabled: boolean;
  ref_file_ids: string[];
}

export interface MockOptions {
  signedIn?: boolean;
  challenge?: boolean;
  format?: StreamFormat;
  /** Milliseconds between stream chunks. */
  delayMs?: number;
}

export interface MockServer {
  url: string;
  requests: CompletionRequest[];
  uploads: { name: string; body: string }[];
  options: Required<MockOptions>;
  close(): Promise<void>;
}

const page = fs.readFileSync(path.join(import.meta.dirname, "page.html"), "utf8");
const signin = fs.readFileSync(path.join(import.meta.dirname, "signin.html"), "utf8");

/** What the mock model says: echo the last line, with markers for the toggles. */
export function mockAnswer(req: CompletionRequest): string {
  const lines = req.prompt.trim().split("\n");
  const last = lines[lines.length - 1] ?? "";
  return `Echo: ${last}${req.search_enabled ? " [searched]" : ""}${req.ref_file_ids.length ? ` [files: ${req.ref_file_ids.length}]` : ""}`;
}

function sse(obj: unknown, event?: string): string {
  return `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(obj)}\n\n`;
}

function chunks(req: CompletionRequest, format: StreamFormat, msgId: number): string[] {
  const answer = mockAnswer(req);
  const words = answer.match(/\S+\s*/g) ?? [answer];
  const thinking = req.thinking_enabled ? ["Let me ", "think about ", "this."] : [];
  // A future format the parser doesn't know, which the page itself still renders.
  if (format === "garbage") return ["data: <<not json>>\n\n", ...words.map((w) => sse({ x_text: w })), "event: close\ndata: {}\n\n"];
  const out: string[] = [sse({ request_message_id: msgId - 1, response_message_id: msgId }, "ready")];
  if (format === "legacy") {
    out.push(sse({ v: { response: { message_id: msgId, content: "", thinking_content: "", status: "WIP" } } }));
    thinking.forEach((t, i) => out.push(sse(i === 0 ? { p: "response/thinking_content", v: t } : { v: t })));
    words.forEach((w, i) => out.push(sse(i === 0 ? { p: "response/content", v: w } : { v: w })));
    out.push(sse({ p: "response/status", v: "FINISHED" }));
  } else {
    // Sequence recorded from the live site (Dec 2026), see test/fixtures/streams/live-*.sse.
    out.push(sse({ updated_at: 1 }, "update_session"));
    const first = thinking.length ? { id: 2, type: "THINK", content: thinking[0], elapsed_secs: null, references: [], stage_id: 1 } : { id: 3, type: "RESPONSE", content: words[0] ?? "", references: [], stage_id: 1 };
    out.push(sse({ v: { response: { message_id: msgId, parent_id: msgId - 1, model: "", role: "ASSISTANT", thinking_enabled: req.thinking_enabled, status: "WIP", search_enabled: req.search_enabled, fragments: [first], conversation_mode: "DEFAULT", unknown_field: { nested: true } } } }));
    const rest = thinking.length ? thinking.slice(1) : words.slice(1);
    rest.forEach((t, i) => out.push(sse(i === 0 ? { p: "response/fragments/-1/content", o: "APPEND", v: t } : { v: t })));
    if (thinking.length) {
      out.push(sse({ p: "response/fragments/-1/elapsed_secs", o: "SET", v: 0.24 }));
      const think = { id: 2, type: "THINK", content: thinking.join(""), elapsed_secs: 0.24, references: [], stage_id: 1 };
      const tail: unknown[] = req.search_enabled ? [{ id: 4, type: "SEARCH", results: [{ url: "https://example.com" }] }] : [];
      out.push(sse({ p: "response/fragments", v: [think, ...tail, { id: 3, type: "RESPONSE", content: words[0] ?? "", references: [], stage_id: 1 }] }));
      words.slice(1).forEach((w, i) => out.push(sse(i === 0 ? { p: "response/fragments/-1/content", o: "APPEND", v: w } : { v: w })));
    } else if (req.search_enabled) {
      out.push(sse({ p: "response/fragments", o: "APPEND", v: [{ id: 4, type: "SEARCH", results: [] }] }));
    }
    out.push(sse({ p: "response", o: "BATCH", v: [{ p: "accumulated_token_usage", v: 42 }, { p: "quasi_status", v: "FINISHED" }, { p: "usage_breakdown", v: { title: "Quota used" } }] }));
    out.push(sse({ generated_at: 1, mute: null, quotas: [] }, "update_chat_status"));
    out.push(sse({ p: "response/status", o: "SET", v: "FINISHED" }));
    out.push(sse({ content: "Mock title" }, "title"));
  }
  out.push(sse({}, "finish"), sse({ updated_at: 1 }, "update_session"), sse({ click_behavior: "none" }, "close"));
  return out;
}

export async function startMock(opts: MockOptions = {}): Promise<MockServer> {
  const options: Required<MockOptions> = { signedIn: true, challenge: false, format: "fragments", delayMs: 15, ...opts };
  const requests: CompletionRequest[] = [];
  const uploads: { name: string; body: string }[] = [];
  let chatSeq = 0;
  let msgSeq = 1;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const body: Buffer[] = [];
    req.on("data", (d: Buffer) => body.push(d));
    req.on("end", () => {
      const text = Buffer.concat(body).toString("utf8");
      if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/a/chat/s/"))) {
        if (!options.signedIn) {
          res.writeHead(302, { location: "/sign_in" }).end();
          return;
        }
        const html = options.challenge ? page.replace("<body>", '<body><script>document.cookie="challenge=1"</script>') : page.replace("<body>", '<body><script>document.cookie="challenge=0"</script>');
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/sign_in") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(signin);
        return;
      }
      if (req.method === "POST" && url.pathname === "/mock/login") {
        options.signedIn = true;
        res.writeHead(302, { location: "/" }).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/mock/solve") {
        options.challenge = false;
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v0/file/upload_file") {
        uploads.push({ name: String(req.headers["x-file-name"] ?? ""), body: text });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: `file-${uploads.length}` }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/v0/chat/completion") {
        const r = JSON.parse(text) as CompletionRequest;
        requests.push(r);
        const chatId = r.chat_session_id ?? `mock-${++chatSeq}`;
        msgSeq += 2;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "x-chat-id": chatId });
        const parts = chunks(r, options.format, msgSeq);
        let i = 0;
        const tick = (): void => {
          if (i >= parts.length) {
            res.end();
            return;
          }
          res.write(parts[i++]);
          setTimeout(tick, options.delayMs);
        };
        tick();
        return;
      }
      res.writeHead(404).end("not found");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    uploads,
    options,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
