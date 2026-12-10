/** An app log line, recorded redacted and clipped, redacted again as model input with the ledger as it is now. */

import { boundIsAmbiguous, CUT_MARK } from '../internal/text.ts';
import { MARKER_OPEN } from '../internal/redact.ts';
import { MAX_EVENT_DETAIL_CHARS } from './steps.ts';

/**
 * The word a cut stopped inside: what follows the last whitespace. No
 * serializer leaves whitespace inside a value it spells (percent-encoding,
 * base64), while URL and markup delimiters can stay: `encodeURIComponent`
 * keeps `'`, `(`, and `)`, base64 keeps `/`, `+`, and `=`.
 */
const PARTIAL_TAIL = /\S+$/u;

/**
 * A recorded line redacted again with the ledger as it is now: whole values
 * through `redact`. A line `bound` cut goes through `redactCut`, which finds
 * the head of a value the cut stopped partway through as the value is
 * written, then loses the word the cut stopped inside: that head may be
 * spelled as a serializer wrote it (percent-encoded in a request URL), which
 * no prefix match reads, and a cut word is no evidence anyway. A line is
 * taken as cut when `bound` could have made it (`boundIsAmbiguous`): an app's
 * own trailing ellipsis on a shorter line (`Saving…`) is text, not a cut.
 */
export function redactClipped(
  text: string,
  ledger: { readonly redact: (text: string) => string; readonly redactCut: (text: string) => string; readonly secretNames: () => readonly string[] },
): string {
  if (!boundIsAmbiguous(text, MAX_EVENT_DETAIL_CHARS)) return ledger.redact(text);
  const markers = new Set(ledger.secretNames().map((name) => `${MARKER_OPEN}${name}>`));
  return `${ledger.redactCut(text.slice(0, -CUT_MARK.length)).replace(PARTIAL_TAIL, (word) => keptMarker(word, markers))}${CUT_MARK}`;
}

/**
 * What a cut word keeps: a marker of a registered value it ends with, which
 * says a value stood there, and nothing before it. Marker-shaped text the
 * app wrote under any other name goes with the rest of the word.
 */
function keptMarker(word: string, markers: ReadonlySet<string>): string {
  const marker = word.slice(word.lastIndexOf(MARKER_OPEN));
  return markers.has(marker) ? marker : '';
}
