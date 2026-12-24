import type { Turn } from "./core/transcript.js";

const WHO = { user: "You", deepseek: "DeepSeek", claude: "Claude", codex: "Codex", ollama: "Ollama" } as const;

/** The full transcript as Markdown. Reasoning is not part of the transcript and is not exported. */
export function transcriptMarkdown(turns: readonly Turn[], title = "BERUNDA transcript"): string {
  const out = [`# ${title}`, ""];
  for (const t of turns) {
    if (t.role === "action") {
      out.push(`- *${t.head ? WHO[t.head] : "Claude"}:* ${t.text}${t.detail_ref ? ` (detail: \`/detail ${t.id}\`)` : ""}`, "");
      continue;
    }
    const who = t.role === "user" ? WHO.user : WHO[t.head ?? "deepseek"];
    const tag = t.refusal
      ? " · declined"
      : t.withhold?.length
        ? ` · not shared with ${t.withhold.map((h) => WHO[h]).join(", ")}`
        : t.aside?.length
          ? ` · passed to ${t.aside.map((h) => WHO[h]).join(", ")} as your note`
          : "";
    out.push(`## #${t.id} · ${who}${tag}`, "", `<sub>${t.ts}</sub>`, "", t.text, "");
  }
  return out.join("\n");
}
