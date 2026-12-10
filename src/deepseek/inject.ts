/**
 * Script injected into the DeepSeek page before its own code runs. It only
 * copies the reply stream of completion requests and forwards each chunk to
 * BERUNDA. It never reads cookies or storage, and never alters requests or
 * responses: it reads from a clone of the response.
 */
export const EMIT_BINDING = "__berundaEmit";

export interface PageStreamEvent {
  kind: "start" | "chunk" | "end";
  id: string;
  url?: string;
  status?: number;
  text?: string;
  error?: string;
}

export function injectedScript(urlPattern: string): string {
  return `(() => {
  if (window.__berundaInstalled) return;
  window.__berundaInstalled = true;
  const PATTERN = new RegExp(${JSON.stringify(urlPattern)});
  const emit = (m) => { try { const f = window[${JSON.stringify(EMIT_BINDING)}]; if (f) f(m); } catch (_) {} };
  let seq = 0;
  const pump = async (id, stream) => {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        emit({ kind: "chunk", id, text: dec.decode(r.value, { stream: true }) });
      }
      const tail = dec.decode();
      if (tail) emit({ kind: "chunk", id, text: tail });
      emit({ kind: "end", id });
    } catch (e) {
      emit({ kind: "end", id, error: String(e) });
    }
  };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) ? input.url : String(input);
    const p = origFetch.apply(this, arguments);
    if (!PATTERN.test(url)) return p;
    return p.then((res) => {
      try {
        if (res.body) {
          const id = "f" + (++seq);
          emit({ kind: "start", id, url, status: res.status });
          pump(id, res.clone().body);
        }
      } catch (_) {}
      return res;
    });
  };
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__berundaUrl = String(u); return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    try {
      if (this.__berundaUrl && PATTERN.test(this.__berundaUrl)) {
        const id = "x" + (++seq);
        let seen = 0;
        const flush = () => { try { const t = this.responseText || ""; if (t.length > seen) { emit({ kind: "chunk", id, text: t.slice(seen) }); seen = t.length; } } catch (_) {} };
        emit({ kind: "start", id, url: this.__berundaUrl });
        this.addEventListener("progress", flush);
        this.addEventListener("loadend", () => { flush(); emit({ kind: "end", id }); });
      }
    } catch (_) {}
    return XS.apply(this, arguments);
  };
  // Self-test for 'berunda doctor': runs a synthetic chunk through the same path.
  window.__berundaProbe = (text) => {
    const id = "probe" + (++seq);
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
    emit({ kind: "start", id, url: "probe" });
    return pump(id, body);
  };
})();`;
}
