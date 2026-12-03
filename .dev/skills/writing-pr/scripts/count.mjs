#!/usr/bin/env node
// Counts the words of a PR body that a reader sees without opening anything:
// everything outside code fences, collapsed <details> folds (their summary
// counts), HTML comments, headings, images, and the checklist.
import { readFileSync } from 'node:fs';

const BUDGET = 180;
const BULLET_LIMIT = 3;

const file = process.argv[2];
let source;
try {
  source = readFileSync(file ?? '', 'utf8');
} catch {
  console.error('usage: count.mjs <body file>');
  process.exit(2);
}

// A review bot appends its own summary at the end of the body, between these
// markers. The author did not write it. Anywhere else the markers hide nothing.
const BOT_BLOCK = /<!-- This is an auto-generated comment[^>]*-->(?:(?!<!-- end of auto-generated comment)[\s\S])*<!-- end of auto-generated comment[^>]*-->\s*$/;

const lines = source.replace(BOT_BLOCK, '').split(/\r?\n/);

let words = 0;
let fence = null;
let inComment = false;
let heading = '';
// One entry per open <details>: true when its content is hidden, by itself or by a fold around it.
const folds = [];
let inSummary = false;
const bullets = new Map();
const problems = [];

const hidden = () => folds.at(-1) ?? false;

/** A line as inline code spans, delimited by any number of backticks, and the text between them. */
function segments(line) {
  const parts = [];
  let last = 0;
  for (const span of line.matchAll(/(?<!`)(`+)(?!`).+?(?<!`)\1(?!`)/g)) {
    parts.push({ code: false, text: line.slice(last, span.index) }, { code: true, text: span[0] });
    last = span.index + span[0].length;
  }
  parts.push({ code: false, text: line.slice(last) });
  return parts;
}

/**
 * The line without HTML comments. One named in inline code is text, and an
 * unclosed one hides the rest of the body, as GitHub renders it.
 */
function withoutComments(line) {
  let kept = '';
  let rest = line;
  for (;;) {
    if (inComment) {
      const end = rest.indexOf('-->');
      if (end === -1) return kept;
      rest = rest.slice(end + 3);
      inComment = false;
    }
    let start = -1;
    let offset = 0;
    for (const part of segments(rest)) {
      const at = part.code ? -1 : part.text.indexOf('<!--');
      if (at !== -1) {
        start = offset + at;
        break;
      }
      offset += part.text.length;
    }
    if (start === -1) return kept + rest;
    kept += rest.slice(0, start);
    rest = rest.slice(start + 4);
    inComment = true;
  }
}

/** Words in rendered text: list markers and tags outside inline code are markup. */
function visibleWords(text) {
  const rendered = segments(text.replace(/^\s*([-*+]|\d+[.)])\s/, ''))
    .map((part) => (part.code ? part.text : part.text.replace(/<\/?[a-z][^>]*>/gi, ' ')))
    .join('');
  return rendered.split(/[\s|]+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/**
 * The part of a line a reader sees, walking its fold tags in source order.
 * A tag named in inline code is text, a fold that renders open is visible,
 * and the label of a collapsed fold is the one part of it that shows.
 */
function visiblePart(line) {
  let visible = '';
  const show = (text) => {
    if (inSummary ? !(folds.at(-2) ?? false) : !hidden()) visible += text;
  };
  for (const segment of segments(line)) {
    if (segment.code) {
      show(segment.text);
      continue;
    }
    for (const part of segment.text.split(/(<\/?details\b[^>]*>|<\/?summary>)/i)) {
      if (/^<details\b/i.test(part)) folds.push(hidden() || !/\bopen\b/i.test(part));
      else if (/^<\/details>/i.test(part)) folds.pop();
      else if (/^<summary>/i.test(part)) inSummary = true;
      else if (/^<\/summary>/i.test(part)) inSummary = false;
      else show(part);
    }
  }
  return visible;
}

for (const raw of lines) {
  // Inside a fence a comment is code. Outside, it is gone before anything reads the line.
  const line = fence === null ? withoutComments(raw) : raw;
  // A backtick fence has no backtick after it: "```--watch``` selects" is inline code.
  const opening = /^\s*(`{3,})[^`]*$|^\s*(~{3,})/.exec(line);
  if (fence === null && opening) {
    fence = opening[1] ?? opening[2];
    continue;
  }
  if (fence !== null) {
    // Only a bare fence at least as long as the opening one closes it.
    const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
    if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = null;
    continue;
  }

  const wasHidden = hidden();
  const visible = visiblePart(line);
  if (!wasHidden) {
    const headingMatch = /^#{2,}\s+(.*?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      if (line.startsWith('## ')) heading = headingMatch[1].toLowerCase();
      continue;
    }
    if (/^\|[\s:|-]+\|$/.test(line.trim())) continue;
    if (heading !== 'checklist' && /^\s*([-*+]|\d+[.)])\s/.test(line)) bullets.set(heading, (bullets.get(heading) ?? 0) + 1);
  }
  if (heading === 'checklist') continue;

  // An image is evidence, not text to read.
  words += visibleWords(visible.replace(/!\[[^\]]*\]\([^)]*\)/g, ''));
}

if (fence !== null) problems.push('unclosed code fence');
if (folds.length > 0) problems.push('unclosed <details>');
if (words > BUDGET) problems.push(`${words} visible words, budget ${BUDGET}`);
for (const [section, count] of bullets) {
  if (count > BULLET_LIMIT) problems.push(`## ${section}: ${count} visible bullets, limit ${BULLET_LIMIT}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`${words} visible words, budget ${BUDGET}`);
