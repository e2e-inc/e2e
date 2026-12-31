import { isPlainObject } from '../internal/options.ts';

export const REPLAY_PREDICATES = ['visible', 'hidden', 'checked', 'unchecked', 'exact', 'contains', 'value', 'count'] as const;
export const MAX_VERIFY_CHECKS = 6;
const FIELDS: ReadonlySet<string> = new Set(['node', 'testId', 'role', 'name', 'text', 'withinTestId', 'check', 'expected']);

/**
 * One condition of the final screen, saved as an `expect` at the end of the
 * step's recording. It finds its element by exactly one of `node`, `testId`,
 * `role` or `text`.
 */
export interface ReplayCheck {
  /** Id of a node on the screen the step ended on. The runner builds a locator for it. */
  readonly node?: string;
  /** Test ID of the element. */
  readonly testId?: string;
  /** Role of the element, narrowed by `name` when present. */
  readonly role?: string;
  /** Accessible name. Only valid with `role`. */
  readonly name?: string;
  /** Exact visible text of the element. */
  readonly text?: string;
  /** Test ID of the one container to search in. Not valid with `node`. */
  readonly withinTestId?: string;
  /** Condition to test. */
  readonly check: (typeof REPLAY_PREDICATES)[number];
  /** Expected text, value or count. Required by `exact`, `contains`, `value` and `count`. */
  readonly expected?: string;
}

interface CheckProblem {
  readonly field?: string;
  readonly rule: string;
}

function fieldProblem(key: string, field: unknown, check: unknown): CheckProblem | undefined {
  if (!FIELDS.has(key)) return { rule: `has an unknown field. A check takes ${[...FIELDS].join(', ')}` };
  if (typeof field !== 'string') return { field: key, rule: 'must be a string' };
  if (field.length > 240) return { field: key, rule: 'must be at most 240 characters' };
  if (!field.trim() && !(key === 'expected' && check === 'value' && field === '')) return { field: key, rule: 'must not be empty' };
  if (field.includes('<secret:')) return { field: key, rule: 'must not hold a secret placeholder' };
  if (/\p{Cc}/u.test(field)) return { field: key, rule: 'must not hold a tab, a line break or another control character' };
  return undefined;
}

function checkProblem(value: unknown): CheckProblem | undefined {
  if (!isPlainObject(value)) return { rule: 'must be an object' };
  for (const [key, field] of Object.entries(value)) {
    const problem = fieldProblem(key, field, value['check']);
    if (problem !== undefined) return problem;
  }
  const { node, testId, role, name, text, withinTestId, check, expected } = value;
  if ([node, testId, role, text].filter((each) => each !== undefined).length !== 1) return { rule: 'needs exactly one of node, testId, role or text' };
  if (name !== undefined && role === undefined) return { field: 'name', rule: 'needs role' };
  if (withinTestId !== undefined && node !== undefined) return { field: 'withinTestId', rule: 'cannot narrow a node id' };
  if (!REPLAY_PREDICATES.some((predicate) => predicate === check)) return { field: 'check', rule: `must be one of ${REPLAY_PREDICATES.join(', ')}` };
  if (node !== undefined && (check === 'hidden' || check === 'count')) return { rule: 'names a node, but hidden and count need a locator: testId, role or text' };
  if (check === 'count') return typeof expected === 'string' && /^(?:0|[1-9]\d{0,8})$/u.test(expected) ? undefined : { field: 'expected', rule: 'must be a whole number in quotes' };
  const takesExpected = check === 'exact' || check === 'contains' || check === 'value';
  if (takesExpected === (expected !== undefined)) return undefined;
  return { field: 'expected', rule: takesExpected ? 'is required by exact, contains and value' : 'is only used by exact, contains, value and count' };
}

export function readChecks(value: unknown, invalid?: (problem: string) => void): readonly ReplayCheck[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VERIFY_CHECKS) {
    invalid?.(`: must be a list of 1 to ${MAX_VERIFY_CHECKS} checks`);
    return undefined;
  }
  const checks = Array.from<unknown>(value);
  const valid = checks.every((check, index): check is ReplayCheck => {
    const problem = checkProblem(check);
    if (problem !== undefined) invalid?.(`[${index}]${problem.field === undefined ? '' : `.${problem.field}`}: ${problem.rule}`);
    return problem === undefined;
  });
  return valid ? checks : undefined;
}
