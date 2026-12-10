import type { Locator, Page } from "playwright-core";
import type { Selectors } from "../core/config.js";
import { BerundaError } from "../core/errors.js";

export type SelectorKey = keyof Selectors;

export const SELECTOR_LABELS: Record<SelectorKey, string> = {
  input: "message box",
  send: "Send button",
  think_toggle: "DeepThink toggle",
  search_toggle: "Search toggle",
  upload: "upload control",
  reply: "reply area",
  new_chat: "New chat button",
  signed_out: "signed-out marker",
  challenge: "challenge marker",
};

/** A selector setting may list fallbacks separated by "||"; the first that matches wins. */
export function alternatives(spec: string): string[] {
  return spec
    .split("||")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface FindOptions {
  /** Require the element to be visible (hidden file inputs are not). */
  visible?: boolean;
}

/** Returns the first matching locator, or null if none of the alternatives match. */
export async function tryFind(page: Page, selectors: Selectors, key: SelectorKey, opts: FindOptions = {}): Promise<Locator | null> {
  const visible = opts.visible ?? true;
  for (const alt of alternatives(selectors[key])) {
    let loc: Locator;
    try {
      loc = page.locator(alt);
      const n = await loc.count();
      if (n === 0) continue;
      if (!visible) return loc.first();
      for (let i = 0; i < n; i++) {
        const el = loc.nth(i);
        if (await el.isVisible()) return el;
      }
    } catch {
      // An invalid alternative is skipped; doctor reports when nothing matches.
      continue;
    }
  }
  return null;
}

export async function find(page: Page, selectors: Selectors, key: SelectorKey, opts: FindOptions = {}): Promise<Locator> {
  const loc = await tryFind(page, selectors, key, opts);
  if (!loc) {
    throw new BerundaError(
      "deepseek-selectors",
      `Cannot find the DeepSeek ${SELECTOR_LABELS[key]} on the page (tried: ${selectors[key]})`,
      `deepseek.selectors.${key}`,
      "DeepSeek may have changed its page. Update the selector in berunda.toml; `berunda doctor` shows which ones fail.",
    );
  }
  return loc;
}
