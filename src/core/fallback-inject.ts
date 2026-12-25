import type { Head } from "./transcript.js";

/** Key for the metadata marker on injected records (session files, not the transcript). */
export const FALLBACK_MARKER = "_berunda_fallback";

/** Provenance stored in the marker field, invisible to the head's own transcript. */
export interface FallbackMeta {
  source: Head;
  original_text: string;
  injected_at: string;
}

export type FallbackInjectionResult =
  | { injected: true }
  | { injected: false; reason: string };
