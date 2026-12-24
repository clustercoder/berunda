import type { Config } from "../core/config.js";
import { errorMessage } from "../core/errors.js";
import type { DoctorCheck } from "../deepseek/protocol.js";
import { chat, listModels, ollamaVersion, resolveHost } from "./client.js";

/**
 * Ollama checks for `berunda doctor`. Ollama is optional: when it isn't
 * running, `optional` is set and the doctor carries on.
 */
export async function ollamaDoctor(cfg: Config, live: boolean): Promise<{ optional: boolean; checks: DoctorCheck[] }> {
  let host: string;
  try {
    host = resolveHost(cfg.ollama.host);
  } catch (err) {
    return { optional: false, checks: [{ name: "Ollama", ok: false, detail: errorMessage(err), configKey: "ollama.host" }] };
  }
  let version: string;
  try {
    version = await ollamaVersion(host);
  } catch {
    return { optional: true, checks: [{ name: "Ollama", ok: true, detail: `not running at ${host} (optional; /ollama needs it)` }] };
  }
  const models = await listModels(host).catch(() => []);
  const want = cfg.ollama.model;
  if (models.length === 0) return { optional: false, checks: [{ name: "Ollama", ok: false, detail: `Ollama ${version} at ${host} has no models; run \`ollama pull <model>\``, configKey: "ollama.model" }] };
  if (want && !models.some((m) => m.name === want || m.name === `${want}:latest`)) {
    return { optional: false, checks: [{ name: "Ollama", ok: false, detail: `ollama.model "${want}" is not installed (have: ${models.map((m) => m.name).join(", ")})`, configKey: "ollama.model" }] };
  }
  const model = want || models[0]?.name || "";
  const checks: DoctorCheck[] = [{ name: "Ollama", ok: true, detail: `Ollama ${version} at ${host}, ${models.length} model${models.length === 1 ? "" : "s"} (using ${model})` }];
  if (live) {
    try {
      const r = await chat({ host, model, messages: [{ role: "user", content: "This is a connection test. Reply with only the word: pong" }], contextTokens: 2048, think: false, timeoutMs: 120000 }, () => undefined);
      checks.push({ name: "Ollama live", ok: r.answer.trim().length > 0, detail: `${model} replied: "${r.answer.trim().slice(0, 60)}"`, configKey: "ollama.model" });
    } catch (err) {
      checks.push({ name: "Ollama live", ok: false, detail: errorMessage(err), configKey: "ollama.model" });
    }
  }
  return { optional: false, checks };
}
