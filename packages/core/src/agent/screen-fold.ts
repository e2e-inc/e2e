/**
 * A large screen folded to what a coding agent needs to see to act.
 *
 * A desktop app's screen can list over a thousand nodes (a file panel's
 * rows, a table's cells), and a coding agent's every later turn sends the
 * listing again with the conversation. Folding keeps the listing small and
 * leaves the rest to code, which reads anything it needs
 * (`allTextContents()`, `count()`, `screen.tree()`):
 *
 * - A node the app reports hidden (scrolled out, collapsed) is counted, not
 *   listed, with what is under it.
 * - A run of more than `FOLD_RUN` siblings of one role keeps its first
 *   `FOLD_HEAD` and its last `FOLD_TAIL`, and one line counts the rest.
 * - A run of controls folds only past `FOLD_CONTROL_RUN`: each control is
 *   something to act on, and a keypad folded at twelve hides the keys.
 * - The whole listing stops at `MAX_LINES` lines or `MAX_CHARS` characters,
 *   with a line that counts the lines left out.
 *
 * Folding changes only what is shown. Node ids, the diffs later screens are
 * compared by, and locators read the whole listing. The structure is read off
 * the indentation, which `formatNode` caps at a depth: nodes past it read as
 * siblings of each other, so a run there can fold across levels.
 */

/** A run of siblings of one role longer than this is folded. */
const FOLD_RUN = 12;
/** A run of controls is folded only past this. */
const FOLD_CONTROL_RUN = 60;
/** The roles of controls, which fold only in far longer runs. */
const CONTROLS: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'disclosure', 'menubutton', 'colorwell', 'incrementor',
]);
/** How many nodes of a folded run are listed at its start. */
const FOLD_HEAD = 6;
/** How many nodes of a folded run are listed at its end. */
const FOLD_TAIL = 2;
/** The most lines a folded listing has, its notes included. */
const MAX_LINES = 250;
/** The most characters a folded listing has: a line holds up to a few hundred characters of text. */
const MAX_CHARS = 24_000;

/** A node line: indent, id, and the token after the id, which is the role unless the node has none. */
const NODE_LINE = /^( *)#(\S+)(?: (\S+))?/;
/** The states bracket, always a line's last token. */
const STATES = /\[([^\]]*)\]$/;

interface ListedNode {
  readonly depth: number;
  readonly role: string;
  readonly line: string;
  readonly hidden: boolean;
  readonly children: ListedNode[];
}

/** What `foldListing` returns: the text to show, and how many of the listing's nodes it shows. */
export interface FoldedListing {
  readonly text: string;
  readonly shown: number;
  readonly total: number;
}

/**
 * The role a node line names: the token after the id, unless that token is
 * the name, a field, or the states (a role-less text holder lists none).
 */
function roleOf(token: string | undefined): string {
  if (token === undefined || token.startsWith('"') || token.startsWith('[') || token.includes('=')) return '';
  return token;
}

/** The node lines as a forest, and the lines that name no node (the truncation markers), in order. */
function parseListing(text: string): { readonly roots: ListedNode[]; readonly notes: string[] } {
  const roots: ListedNode[] = [];
  const notes: string[] = [];
  const stack: ListedNode[] = [];
  for (const line of text.split('\n')) {
    const match = NODE_LINE.exec(line);
    if (match === null) {
      if (line.trim() !== '') notes.push(line);
      continue;
    }
    const states = STATES.exec(line)?.[1]?.split(' ') ?? [];
    const node: ListedNode = { depth: match[1]?.length ?? 0, role: roleOf(match[3]), line, hidden: states.includes('hidden'), children: [] };
    while (stack.length > 0 && (stack.at(-1)?.depth ?? 0) >= node.depth) stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
    stack.push(node);
  }
  return { roots, notes };
}

/** The node and every node under it. */
function subtreeSize(node: ListedNode): number {
  let size = 1;
  for (const child of node.children) size += subtreeSize(child);
  return size;
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * The listing folded: hidden nodes counted, long runs of siblings cut to
 * their ends, and the whole capped. Lines that name no node (a truncation
 * marker) stay at the end.
 */
export function foldListing(text: string): FoldedListing {
  const { roots, notes } = parseListing(text);
  const out: { readonly line: string; readonly node: boolean }[] = [];
  let total = 0;
  const pad = (depth: number): string => ' '.repeat(depth);
  const render = (node: ListedNode): void => {
    out.push({ line: node.line, node: true });
    const shown = node.children.filter((child) => !child.hidden);
    let index = 0;
    while (index < shown.length) {
      const role = shown[index]?.role ?? '';
      let end = index;
      while (end < shown.length && shown[end]?.role === role) end += 1;
      const run = shown.slice(index, end);
      if (run.length > (CONTROLS.has(role) ? FOLD_CONTROL_RUN : FOLD_RUN)) {
        for (const child of run.slice(0, FOLD_HEAD)) render(child);
        const folded = run.slice(FOLD_HEAD, run.length - FOLD_TAIL);
        const lines = folded.reduce((sum, child) => sum + subtreeSize(child), 0);
        out.push({ line: `${pad(node.depth + 1)}… ${plural(folded.length, `more ${role === '' ? 'node' : role}`)} like these (${plural(lines, 'line')} folded)`, node: false });
        for (const child of run.slice(run.length - FOLD_TAIL)) render(child);
      } else {
        for (const child of run) render(child);
      }
      index = end;
    }
    const hidden = node.children.filter((child) => child.hidden).reduce((sum, child) => sum + subtreeSize(child), 0);
    if (hidden > 0) out.push({ line: `${pad(node.depth + 1)}… ${plural(hidden, 'hidden node')} (scrolled out or collapsed)`, node: false });
  };
  for (const root of roots) {
    total += subtreeSize(root);
    render(root);
  }
  let kept = 0;
  let chars = 0;
  while (kept < out.length && kept < MAX_LINES && chars + (out[kept]?.line.length ?? 0) + 1 <= MAX_CHARS) {
    chars += (out[kept]?.line.length ?? 0) + 1;
    kept += 1;
  }
  const listed = out.slice(0, kept);
  const lines = listed.map((entry) => entry.line);
  if (kept < out.length) lines.push(`… ${plural(out.length - kept, 'more line')} not shown.`);
  return { text: [...lines, ...notes].join('\n'), shown: listed.filter((entry) => entry.node).length, total };
}
