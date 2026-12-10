import type { ActionInfo, ActionKind } from "../core/transcript.js";

export type Voice = "you" | "i";

const VERBS: Record<ActionKind, string> = {
  edit: "edited",
  write: "wrote",
  run: "ran",
  read: "read",
  search: "searched for",
  other: "used",
};

function code(s: string): string {
  const t = s.replace(/`/g, "'");
  return "`" + (t.length > 120 ? t.slice(0, 117) + "..." : t) + "`";
}

/** One-line note for a tool action, in the target's own voice. */
export function actionNote(a: ActionInfo, voice: Voice): string {
  const subject = voice === "you" ? "You" : "I";
  const verb = VERBS[a.kind];
  const count = a.count ?? 1;
  switch (a.kind) {
    case "run":
      return `${subject} ran ${code(a.target)}${a.result ? ` → ${a.result}` : ""}`;
    case "read":
      return count > 1 ? `${subject} read ${count} files: ${a.target}` : `${subject} read ${code(a.target)}`;
    case "edit":
    case "write":
      return `${subject} ${verb} ${code(a.target)}${a.result ? ` (${a.result})` : ""}`;
    case "search":
      return `${subject} searched for ${code(a.target)}${a.result ? ` (${a.result})` : ""}`;
    case "other":
      return `${subject} used ${a.target}${a.result ? ` (${a.result})` : ""}`;
  }
}

/** Merge consecutive single reads into one "Read N files: a, b, c" note. */
export function mergeReads(actions: { id: number; action: ActionInfo }[]): { ids: number[]; action: ActionInfo }[] {
  const out: { ids: number[]; action: ActionInfo }[] = [];
  for (const { id, action } of actions) {
    const prev = out.at(-1);
    if (prev && prev.action.kind === "read" && action.kind === "read") {
      const prevCount = prev.action.count ?? 1;
      const names = prevCount === 1 ? [prev.action.target] : prev.action.target.split(", ");
      names.push(action.target);
      prev.ids.push(id);
      prev.action = { kind: "read", target: names.join(", "), result: "", count: prevCount + (action.count ?? 1) };
      continue;
    }
    out.push({ ids: [id], action: { ...action } });
  }
  return out;
}
