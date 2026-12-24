import http from "node:http";
import type { AddressInfo } from "node:net";

export interface OllamaChatRequest {
  model: string;
  messages: { role: string; content: string }[];
  stream?: boolean;
  options?: { num_ctx?: number };
  think?: boolean;
}

export interface MockOllama {
  url: string;
  requests: OllamaChatRequest[];
  close(): Promise<void>;
}

/** What the mock model says: "Local: " and the last line of the last user message. */
export function mockOllamaAnswer(req: OllamaChatRequest): string {
  const last = [...req.messages].reverse().find((m) => m.role === "user")?.content.trim().split("\n").at(-1) ?? "";
  return `Local: ${last}`;
}

/** A stand-in for a local Ollama server: /api/version, /api/tags and a streamed /api/chat. */
export async function startMockOllama(models = ["mock-llm:latest"]): Promise<MockOllama> {
  const requests: OllamaChatRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/api/version") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: "0.9.9-mock" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: models.map((name) => ({ name, model: name, size: 1, details: { family: "mock", parameter_size: "1B" } })) }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/chat") {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString("utf8")));
      req.on("end", () => {
        const r = JSON.parse(body) as OllamaChatRequest;
        requests.push(r);
        if (!models.includes(r.model)) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `model "${r.model}" not found, try pulling it first` }));
          return;
        }
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        const words = mockOllamaAnswer(r).match(/\S+\s*/g) ?? [];
        for (const w of words) res.write(JSON.stringify({ model: r.model, message: { role: "assistant", content: w }, done: false }) + "\n");
        res.end(JSON.stringify({ model: r.model, message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: words.length }) + "\n");
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
