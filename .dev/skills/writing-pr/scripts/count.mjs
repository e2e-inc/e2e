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

// An unclosed comment hides the rest of the body, as GitHub renders it.
const lines = source.replace(/<!--[\s\S]*?(-->|$)/g, '').split(/\r?\n/);

let words = 0;
let fence = null;
let heading = '';
// One entry per open <details>: true when its content is hidden, by itself or by a fold around it.
const folds = [];
let inSummary = false;
const bullets = new Map();
const problems = [];

const hidden = () => folds.at(-1) ?? false;

/** Words in rendered text: list markers and tags outside inline code are markup. */
function visibleWords(text) {
  const rendered = text
    .replace(/^\s*([-*+]|\d+[.)])\s/, '')
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith('`') ? part : part.replace(/<\/?[a-z][^>]*>/gi, ' ')))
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
  for (const part of line.split(/(`[^`]*`|<\/?details\b[^>]*>|<\/?summary>)/i)) {
    if (/^<details\b/i.test(part)) folds.push(hidden() || !/\bopen\b/i.test(part));
    else if (/^<\/details>/i.test(part)) folds.pop();
    else if (/^<summary>/i.test(part)) inSummary = true;
    else if (/^<\/summary>/i.test(part)) inSummary = false;
    else if (inSummary ? !(folds.at(-2) ?? false) : !hidden()) visible += part;
  }
  return visible;
}

for (const line of lines) {
  const opening = /^\s*(`{3,}|~{3,})/.exec(line);
  if (fence === null && opening) {
    fence = opening[1];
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
