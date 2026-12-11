/**
 * FIXME: Stands in for chromium-bidi's `bidiMapper/modules/log/logHelper.js`,
 * which the mapper process loads in its place (`mapper-process.ts`). Upstream's
 * `logMessageFormatter` throws when a console call's arguments do not match its
 * format specifiers, `console.log('%cstack', 'color: red', 'extra')` or
 * `console.log('https://example.com/%d0%bf')`, and when `%o` meets an object
 * that holds the same object twice: the `log.entryAdded` event is lost, and
 * the rejection can go unhandled and end the mapper. This formats `%`
 * specifiers as Chrome DevTools does (`format` in
 * `front_end/panels/console/ConsoleFormat.ts`): a specifier with no argument
 * stays as text, `%%` is one `%`, `%_` takes an argument and writes nothing,
 * the text `%s`, `%d`, `%i`, and `%f` write is formatted again with the
 * arguments left, and the unused arguments follow, separated by spaces. ANSI
 * escape sequences stay as text, where DevTools turns them into styles. `%c`
 * and its style argument write nothing, by choice: the text has no styles to
 * apply. Each specifier still writes its argument as upstream does, falling
 * back to the argument's plain text where that throws. Remove this file and
 * the hook once a chromium-bidi release formats these calls as Chrome
 * DevTools does.
 */

import type { Script } from 'chromium-bidi/out/Default/gen/src/protocol/protocol.js';
import * as upstream from 'chromium-bidi/out/Default/gen/src/bidiMapper/modules/log/logHelper.js';

const SPECIFIER = /%[sdifoOc_%]/;

const FORMATTED_AGAIN = new Set(['%s', '%d', '%i', '%f']);

/** One specifier filled with its argument, as upstream writes it, or the argument's plain text where upstream throws. */
function substitute(specifier: string, value: Script.RemoteValue): string {
  try {
    return upstream.getRemoteValuesText([{ type: 'string', value: specifier }, value], true);
  } catch {
    return upstream.getRemoteValuesText([value], false);
  }
}

/** The text of a console call's arguments, formatted from the first one when `formatText` is set and it is a string. */
export function getRemoteValuesText(args: Script.RemoteValue[], formatText: boolean): string {
  const [format, ...values] = args;
  if (!formatText || format?.type !== 'string') return upstream.getRemoteValuesText(args, formatText);

  let text = '';
  let rest = format.value;
  for (let match = SPECIFIER.exec(rest); match !== null; match = SPECIFIER.exec(rest)) {
    const [specifier] = match;
    text += rest.slice(0, match.index);
    rest = rest.slice(match.index + specifier.length);
    if (specifier === '%%') {
      text += '%';
      continue;
    }

    const value = values.shift();
    if (value === undefined) text += specifier;
    else if (FORMATTED_AGAIN.has(specifier)) rest = substitute(specifier, value) + rest;
    else if (specifier === '%o' || specifier === '%O') text += substitute(specifier, value);
  }

  return [text + rest, ...values.map((value) => upstream.getRemoteValuesText([value], false))].join(' ');
}
