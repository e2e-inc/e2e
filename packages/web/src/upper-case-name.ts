const GAP = '[\\s\\p{Co}]+';

const MAX_FOLDED_RUN = 8;

interface UpperCaseFolds {
  readonly expansions: readonly (readonly [string, readonly string[]])[];
  readonly sources: ReadonlyMap<string, readonly string[]>;
}

let folds: UpperCaseFolds | undefined;

function escapeLiteral(point: string): string {
  return point.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function escapeMember(point: string): string {
  return point.replace(/[\\\][^-]/g, '\\$&');
}

function upperCaseFolds(): UpperCaseFolds {
  if (folds !== undefined) return folds;
  const expansions: (readonly [string, readonly string[]])[] = [];
  const sources = new Map<string, string[]>();
  for (let code = 0; code <= 0xffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const char = String.fromCharCode(code);
    const upper = char.toUpperCase();
    if (upper === char) continue;
    const points = [...upper];
    if (points.length > 1) expansions.push([char, points]);
    else sources.set(upper, [...(sources.get(upper) ?? []), char]);
  }
  folds = { expansions, sources };
  return folds;
}

function sourcesOf(point: string, sources: ReadonlyMap<string, readonly string[]>): readonly string[] {
  const lower = point.toLowerCase();
  return [point, lower, ...(sources.get(point) ?? [])].filter((char) => [...char].length === 1 && char.toUpperCase() === point);
}

function wordPattern(points: readonly string[], first: boolean, last: boolean): string {
  const { expansions, sources } = upperCaseFolds();
  const steps = points.map(() => new Map<number, Set<string>>());
  const step = (from: number, to: number, member: string): void => {
    const targets = steps[from]!;
    const members = targets.get(to) ?? new Set<string>();
    members.add(member);
    targets.set(to, members);
  };
  points.forEach((point, index) => {
    for (const source of sourcesOf(point, sources)) step(index, index + 1, source);
  });
  for (const [char, upper] of expansions) {
    for (let start = 0; start < points.length; start++) {
      for (let offset = start === 0 && first ? upper.length - 1 : 0; offset >= 0; offset--) {
        for (let length = 1; offset + length <= upper.length && start + length <= points.length; length++) {
          if (upper[offset + length - 1] !== points[start + length - 1]) break;
          if (offset + length === upper.length || (last && start + length === points.length)) step(start, start + length, char);
        }
      }
    }
  }
  const spanned = points.map(() => false);
  steps.forEach((targets, from) => {
    for (const to of targets.keys()) for (let inside = from + 1; inside < to; inside++) spanned[inside] = true;
  });
  const cuts = [0, ...points.flatMap((_, index) => (index > 0 && !spanned[index] ? [index] : [])), points.length];
  return cuts
    .slice(1)
    .map((to, index) => runPattern(points, steps, cuts[index]!, to))
    .join('');
}

function atomOf(members: ReadonlySet<string>): string {
  const [only] = members;
  return members.size === 1 && only !== undefined ? escapeLiteral(only) : `[${[...members].map(escapeMember).join('')}]`;
}

function runPattern(points: readonly string[], steps: readonly ReadonlyMap<number, ReadonlySet<string>>[], from: number, to: number): string {
  const folded = to - from <= MAX_FOLDED_RUN;
  const tail = (at: number): string => {
    if (at === to) return '';
    const branches = [...steps[at]!].filter(([target]) => folded || target === at + 1).map(([target, members]) => atomOf(members) + tail(target));
    return branches.length === 1 ? branches[0]! : `(?:${branches.join('|')})`;
  };
  return tail(from);
}

export function upperCaseNamePattern(name: string): RegExp {
  const words = name.replace(/[\u200b\u00ad]/g, '').toUpperCase().trim().split(/\s+/u);
  const body = words.map((word, index) => wordPattern([...word], index === 0, index === words.length - 1)).join(GAP);
  return new RegExp(body, 'u');
}
