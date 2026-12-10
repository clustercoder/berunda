import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DeepSeekStreamParser } from "../../src/deepseek/stream-parser.js";
import { FIXTURES } from "../helpers.js";

function feed(text: string, chunkSize?: number): { parser: DeepSeekStreamParser; answer: string; reasoning: string } {
  const parser = new DeepSeekStreamParser();
  let answer = "";
  let reasoning = "";
  const step = chunkSize ?? text.length;
  for (let i = 0; i < text.length; i += step) {
    const d = parser.push(text.slice(i, i + step));
    answer += d.answer;
    reasoning += d.reasoning;
  }
  const d = parser.end();
  answer += d.answer;
  reasoning += d.reasoning;
  return { parser, answer, reasoning };
}

const fragments = [
  'event: ready\ndata: {"request_message_id":1,"response_message_id":2}\n\n',
  'data: {"v":{"response":{"message_id":2,"status":"WIP","fragments":[],"brand_new":{"x":[1,2]}}}}\n\n',
  'data: {"p":"response/fragments","o":"APPEND","v":[{"id":1,"type":"THINK","content":"Hmm"}]}\n\n',
  'data: {"p":"response/fragments/-1/content","v":", ok"}\n\n',
  'data: {"v":"."}\n\n',
  'data: {"p":"response/fragments","o":"APPEND","v":[{"id":2,"type":"SEARCH","results":[]}]}\n\n',
  'data: {"p":"response/fragments","o":"APPEND","v":[{"id":3,"type":"RESPONSE","content":"Hello"}]}\n\n',
  'data: {"p":"response/fragments/-1/content","o":"APPEND","v":" world"}\n\n',
  'data: {"v":"!"}\n\n',
  'data: {"p":"response","o":"BATCH","v":[{"p":"accumulated_token_usage","v":41},{"p":"quasi_status","v":"FINISHED"}]}\n\n',
  'data: {"p":"response/status","o":"SET","v":"FINISHED"}\n\n',
  'event: some_future_event\ndata: {"anything":true}\n\n',
  "event: finish\ndata: {}\n\n",
  "event: close\ndata: {}\n\n",
].join("");

describe("DeepSeek stream parser", () => {
  it("reads answer and reasoning from fragment patches", () => {
    const { parser, answer, reasoning } = feed(fragments);
    expect(answer).toBe("Hello world!");
    expect(reasoning).toBe("Hmm, ok.");
    const s = parser.snapshot();
    expect(s.done).toBe(true);
    expect(s.status).toBe("FINISHED");
    expect(s.responseMessageId).toBe(2);
  });

  it("gives the same result for any chunking, including mid-line and CRLF", () => {
    for (const size of [1, 3, 7, 64]) {
      const { answer, reasoning } = feed(fragments.replace(/\n/g, "\r\n"), size);
      expect(answer).toBe("Hello world!");
      expect(reasoning).toBe("Hmm, ok.");
    }
  });

  it("supports the older content / thinking_content paths", () => {
    const legacy = [
      'data: {"v":{"response":{"content":"","thinking_content":""}}}\n\n',
      'data: {"p":"response/thinking_content","v":"Think"}\n\n',
      'data: {"v":"ing"}\n\n',
      'data: {"p":"response/content","v":"Ans"}\n\n',
      'data: {"v":"wer"}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const { answer, reasoning, parser } = feed(legacy);
    expect(answer).toBe("Answer");
    expect(reasoning).toBe("Thinking");
    expect(parser.snapshot().done).toBe(true);
  });

  it("ignores unknown fields, ops and malformed lines", () => {
    const text = [
      'data: {"v":{"response":{"fragments":[]}}}\n\n',
      "data: <html>oops</html>\n\n",
      'data: {"p":"response/fragments","o":"EXPLODE","v":1}\n\n',
      'data: {"no_v_here":1}\n\n',
      'data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"ok"}]}\n\n',
      ": comment line\n\n",
    ].join("");
    const { parser, answer } = feed(text);
    expect(answer).toBe("ok");
    const s = parser.snapshot();
    expect(s.malformed).toBe(1);
    expect(s.ignored).toBeGreaterThanOrEqual(2);
  });

  it("reports when nothing could be understood", () => {
    const { parser } = feed('data: {"unrelated":1}\n\ndata: nope\n\n');
    expect(parser.understood()).toBe(false);
  });

  it("parses every recorded stream sample", () => {
    const dir = path.join(FIXTURES, "streams");
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sse"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const expected = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.sse$/, ".expected.json")), "utf8")) as { answer: string; reasoning: string };
      const { answer, reasoning } = feed(fs.readFileSync(path.join(dir, f), "utf8"), 37);
      expect({ file: f, answer, reasoning }).toEqual({ file: f, ...expected });
    }
  });
});
