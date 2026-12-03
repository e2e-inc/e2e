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

/** Words in rendered text: tags outside inline code and list markers are markup. */
function visibleWords(text) {
  const rendered = text
    .replace(/^\s*([-*+]|\d+[.)])\s/, '')
    .split(/(`[^`]*`)/)
    .map((part) => (part.startsWith('`') ? part : part.replace(/<\/?[a-z][^>]*>/gi, ' ')))
    .join('');
  return rendered.split(/[\s|]+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}
let fence = null;
let folds = 0;
let heading = '';
const bullets = new Map();
const problems = [];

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

  // A tag named in inline code is text, not a fold.
  const tags = line.replace(/`[^`]*`/g, '');
  // A fold that renders open is visible, so it counts, unless a collapsed one holds it.
  const collapsed = (tags.match(/<details\b(?![^>]*\bopen\b)[^>]*>/gi) ?? []).length;
  const closed = (tags.match(/<\/details>/gi) ?? []).length;
  // The label of a collapsed fold is the one part of it a reader sees.
  if (folds === 0 && collapsed > 0) {
    for (const summary of tags.matchAll(/<summary>(.*?)<\/summary>/gi)) words += visibleWords(summary[1]);
  }
  if (folds > 0) {
    folds = Math.max(0, folds + (tags.match(/<details\b[^>]*>/gi) ?? []).length - closed);
    continue;
  }
  if (collapsed > 0) {
    folds = Math.max(0, collapsed - closed);
    continue;
  }

  const headingMatch = /^#{2,}\s+(.*?)\s*#*\s*$/.exec(line);
  if (headingMatch) {
    if (line.startsWith('## ')) heading = headingMatch[1].toLowerCase();
    continue;
  }
  if (heading === 'checklist') continue;
  if (/^\|[\s:|-]+\|$/.test(line.trim())) continue;
  if (/^\s*([-*+]|\d+[.)])\s/.test(line)) bullets.set(heading, (bullets.get(heading) ?? 0) + 1);

  // An image is evidence, not text to read.
  words += visibleWords(line.replace(/!\[[^\]]*\]\([^)]*\)/g, ''));
}

if (fence !== null) problems.push('unclosed code fence');
if (folds > 0) problems.push('unclosed <details>');
if (words > BUDGET) problems.push(`${words} visible words, budget ${BUDGET}`);
for (const [section, count] of bullets) {
  if (count > BULLET_LIMIT) problems.push(`## ${section}: ${count} visible bullets, limit ${BULLET_LIMIT}`);
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`${words} visible words, budget ${BUDGET}`);
