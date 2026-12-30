import { describe, expect, it } from 'vitest';
import { composeCode, type CodeTurn } from '../../src/agent/code-compose.ts';
import { compileCode, describeCodeError, TurnScope, type CodeScope } from '../../src/agent/code-source.ts';

function recorder() {
  const seen: unknown[] = [];
  const see = async (value: unknown): Promise<unknown> => {
    seen.push(value);
    return value;
  };
  return { seen, scope: { screen: { see } } as unknown as CodeScope };
}

async function runLive(codes: readonly string[]) {
  const { seen, scope } = recorder();
  const step = new TurnScope();
  const turns: CodeTurn[] = [];
  for (const code of codes) {
    const before = seen.length;
    const turn = step.compile(code, () => undefined);
    await turn.run(scope);
    turn.keep();
    turns.push({ code, matters: seen.length > before });
  }
  return { seen, body: composeCode(turns) ?? '' };
}

async function replay(body: string): Promise<unknown[]> {
  const { seen, scope } = recorder();
  await compileCode(body, () => undefined)(scope);
  return seen;
}

describe('turns of a step', () => {
  it.each<[string, string[], unknown[]]>([
    ['reads a variable of an earlier turn', ['const a = 1;', 'await screen.see(a);'], [1]],
    ['destructures, with an alias, a default, and a rest', ['const { a: b, c = 2, ...rest } = { a: 1, d: 3 }; const [first, ...others] = [4, 5, 6];', 'await screen.see([b, c, rest, first, others]);'], [[1, 2, { d: 3 }, 4, [5, 6]]]],
    ['calls a function and a class of an earlier turn', ['async function twice(n) { return n * 2; } class Row { name = "row"; }', 'await screen.see([await twice(2), new Row().name]);'], [[4, 'row']]],
    ['reassigns a variable', ['let n = 1;', 'n += 1; await screen.see(n);', 'await screen.see(n === 2);'], [2, true]],
    ['reassigns a variable through a function', ['let n = 1; const add = () => { n += 1; };', 'add();', 'await screen.see(n);'], [2]],
    ['declares a name again', ["const x = 'a'; await screen.see(x);", "const x = 'b';", 'await screen.see(x);'], ['a', 'b']],
    ['declares a name again after another turn read it', ["const x = 'a'; const old = () => x;", 'await screen.see(x);', "const x = 'b';", 'await screen.see([x, old()]);'], ['a', ['b', 'a']]],
    ['declares a var again', ['var v = 1; await screen.see(v);', 'var v = 2; await screen.see(v);', 'await screen.see(v);'], [1, 2, 2]],
    ['declares the name of a global that an earlier turn used', ["await screen.see(new URL('http://a.test').host);", "const URL = 'b';", 'await screen.see(URL);'], ['a.test', 'b']],
    ['ends in a return', ["const label = await screen.see('a'); return label;", 'return screen.see(label);', "await screen.see('c');"], ['a', 'a', 'c']],
    ['asks for the type of a name in brackets that a later turn declares', ['const read = () => typeof (label); await screen.see(read());', "const label = 'ready'; await screen.see(label);"], ['undefined', 'ready']],
    ['starts a line with a bracket', ["const a = 'x'", '[a].forEach((each) => screen.see(each))'], ['x']],
  ])('replays without a function around it when it %s', async (_what, codes, expected) => {
    const { seen, body } = await runLive(codes);
    expect(seen).toEqual(expected);
    expect(await replay(body), body).toEqual(expected);
    expect(body).not.toMatch(/await \(async|await \(\(/u);
  });

  it.each<[string, string[], unknown[]]>([
    ['whose variables no later turn reads', ["if (screen) { await screen.see('early'); return; } await screen.see('never');", 'await screen.see(2);'], ['early', 2]],
    ['whose variables a later turn reads', ["const { a } = { a: 1 }; function plus(n) { return n + a; } let b = 2; if (a > 1) return 'early'; await screen.see(b);", 'b += 1; await screen.see(plus(b));'], [2, 4]],
  ])('keeps an early return %s inside its own turn', async (_what, codes, expected) => {
    const { seen, body } = await runLive(codes);
    expect(seen).toEqual(expected);
    expect(await replay(body), body).toEqual(expected);
    expect(body.match(/await \(async/gu)).toHaveLength(1);
  });

  it.each<[string, string[]]>([
    ['a variable declared by a branch', ['const ready = await screen.see(false); if (ready) var result = await screen.see(1); if (ready) return;', 'await screen.see(result);']],
    ['a constant that a later turn tries to change', ['const n = await screen.see(1); if (n > 1) return;', "try { n = 2; } catch { await screen.see('fixed'); } await screen.see(n);"]],
    ['a constant that its own turn tries to change', ['const { n } = { n: await screen.see(1) }; try { ({ n } = { n: 2 }); } catch {} if (n > 1) return;', 'await screen.see(n);']],
    ['a variable that an early return skips', ["if (!(await screen.see(true))) return; const name = 'Mug';", 'await screen.see(name);']],
  ])('saves nothing when an early return would change %s', async (_what, codes) => {
    expect((await runLive(codes)).body).toBe('');
  });

  it('keeps a turn that only looked when a later one uses what it declared, and drops any other', async () => {
    const { body } = await runLive(['const unused = 1; return unused;', 'const name = "Mug";', 'await screen.see(name);']);
    expect(body).toBe('const name = "Mug";\nawait screen.see(name);');
  });

  it.each<[string, string[]]>([
    ['throws', ["const at = 'Alpha';", "if (at !== 'Alpha') throw new Error('wrong record');"]],
    ['calls a function of an earlier turn that throws', ["const only = (at) => {\n  if (at !== 'Alpha') throw new Error('wrong record');\n};", "only('Alpha');"]],
  ])('keeps a turn that only looked when it %s', async (_what, codes) => {
    expect((await runLive([...codes, "await screen.see('archived');"])).body).toBe([...codes, "await screen.see('archived');"].join('\n'));
  });

  it('forgets what a turn that threw declared, reassigned, or changed', async () => {
    const step = new TurnScope();
    const { seen, scope } = recorder();
    const first = step.compile("let n = 1; const fixed = 1; const candidates = ['Pay', 'Buy']; const row = { tags: new Set(['new']) };", () => undefined);
    await first.run(scope);
    first.keep();
    const failed = step.compile("n = 5; const extra = 1; candidates.shift(); row.tags.add('old');\nthrow new Error('no');", () => undefined);
    const cause: unknown = await failed.run(scope).catch((error: unknown) => error);
    expect(failed.undo(true)).toBe(true);
    expect(describeCodeError(cause)).toBe('Error: no (line 2)');
    await step.compile('await screen.see([n, fixed, typeof extra, candidates, [...row.tags]]);', () => undefined).run(scope);
    expect(seen).toEqual([[1, 1, 'undefined', ['Pay', 'Buy'], ['new']]]);
  });

  it('logs what a function of an earlier turn says to the turn that calls it', async () => {
    const step = new TurnScope();
    const { scope } = recorder();
    const said: unknown[][] = [[], []];
    for (const [index, code] of ["const say = () => console.log('hi');", 'say();'].entries()) {
      const turn = step.compile(code, (values) => said[index]?.push(...values));
      await turn.run(scope);
      turn.keep();
    }
    expect(said).toEqual([[], ['hi']]);
  });

  it('names the line of code that only strict mode refuses', () => {
    expect(() => compileCode('const a = 1;\nconst b = 010;', () => undefined, 20)).toThrow('at line 21');
  });

  it('names the line of the turn that ran, not of the earlier function that threw', async () => {
    const step = new TurnScope();
    const { scope } = recorder();
    const first = step.compile("const fail = () => { throw new Error('no'); };", () => undefined);
    await first.run(scope);
    first.keep();
    const cause: unknown = await step.compile('const a = 1;\n\nfail();', () => undefined).run(scope).catch((error: unknown) => error);
    expect(describeCodeError(cause)).toBe('Error: no (line 3)');
  });

  it.each(['const screen = 1;', 'var params = {};', 'function expect() {}', 'const { app } = {};', 'let console;'])('refuses %s, which hides what every turn has in scope', (code) => {
    expect(() => new TurnScope().compile(code, () => undefined)).toThrow('already has in scope');
  });
});

describe('the saved code', () => {
  it('puts each statement on its own line without touching strings, patterns, comments, or loop headers', () => {
    expect(composeCode([{ matters: true, code: "const a = /[;'{]/.test('x; y'); for (let i = 0; i < 2; i++) { await tap(`${i}; {`); done(); } if (a) one(); else two(); // why; not\nif (!a) /;/.exec(b); await tap({ x: 1 });" }])).toBe(`const a = /[;'{]/.test('x; y');
for (let i = 0; i < 2; i++) {
  await tap(\`\${i}; {\`);
  done();
}
if (a) one(); else two(); // why; not
if (!a) /;/.exec(b);
await tap({ x: 1 });`);
  });

  it('indents a block without changing a template that spans lines', async () => {
    const { seen, body } = await runLive(['const x = `a\nb`; await screen.see(x);', 'const x = 1; await screen.see(x);']);
    expect(body).toContain('{\n  const x = `a\nb`;\n  await screen.see(x);\n}');
    expect(await replay(body)).toEqual(seen);
  });
});
