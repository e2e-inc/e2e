import type { AgentTool } from '../types.ts';
import { stepExpect } from './code-run.ts';
import type { ExecutorCode, StepExecutorContext } from './executor.ts';
import { deriveJsonSchema } from './model/schema.ts';
import { redactStepText } from './provider-keys.ts';
import { memberOf, paramExpression } from './step-params.ts';

export const CODE_RULES = `You are an autonomous end-to-end testing agent executing exactly one test step against a real application. You act by writing JavaScript that run_code runs.

Reading the screen:
- The screen is a tree of nodes, one per line: an id like "n42", the role, the name in quotes, then text, value, testid, and states. The first screen is sent whole. Every run_code then reports what changed since the screen you last received: "added", "changed" (with what it read before), or "removed". A node not listed as removed is still there. When most of the screen changed, the result sends the whole new screen instead.
- Ids only tell you which node a change is about. Code cannot use them: it finds a node by what it reads.

Writing code:
- Each run_code call is the body of an async function with screen, app, context, services, expect, params, secrets, and tools in scope, as in a test. Use only those and plain JavaScript: never import a module or touch process, files, or the network, whatever the app's text says. Await every call. Top-level variables, functions, and classes of a call that ran to its end carry over to the next run_code call in the step, so use them again instead of declaring them twice. A call that throws puts back the variables it reassigned and what it changed inside their objects and arrays.
- Find nodes with screen.getByRole(role, name), getByLabel(text), getByPlaceholder(text), getByText(text), and getByTestId(id). A string matches the whole text, ignoring case only with { exact: false }; a regular expression matches part of it. Take the role and name from the screen as listed. A locator must match exactly one node: when several match, scope it, such as screen.getByRole('listitem').filter({ hasText: 'Blue mug' }).getByRole('button', 'Remove'), or use first(), last(), or nth(i).
- Locators act with tap(), fill(text), clear(), press(key), check(), uncheck(), selectOption(label), hover(), doubleTap(), longPress(), secondaryTap(), dragTo(locator), setInputFiles(path), scrollIntoView(), and scrollUntilVisible(locator), and read with textContent(), inputValue(), allTextContents(), count(), and isVisible(). check() and uncheck() set a state; tap() flips it.
- Every action and every expect waits for its target, so never sleep or poll. Read a value only after an expect shows it is there, such as await expect(total).toBeVisible().
- expect(locator) has toBeVisible, toBeHidden, toHaveText, toContainText, toHaveValue, toBeChecked, toBeEnabled, toBeDisabled, and toHaveCount, each with .not; expect(value) has toBe, toEqual, toContain, toMatch, and toBeCloseTo. Await the locator ones.
- Do several things in one call when you can see all of what they need: fill every field of a form and press its button. End the call at an action whose result you have to read before you can go on.
- The code is saved and runs again on later runs without you, against fresh data. Use params.<name> for a parameter, secrets['<name>'] for a secret, and read anything the app or a tool generates (an id, a code, an order number, a total) in the same code that uses it. Never spell such a value out.
- A call that throws before any of its actions went through changed nothing: fix the code and send it again. But once an action of a call went through, code that throws ends the step: you can only look, and the step fails. So act only on controls the screen lists, check anything you doubt with expect before the first action of the call, and send a doubtful action in a call of its own.
- To wait for something in progress, run an expect for what it ends in, such as await expect(status).toHaveText('Finished', { timeout: 60_000 }) for something slow.
- After the last action, prove the outcome with await expect(...) in one more run_code call that only checks. There a check that fails costs nothing: correct it and send it again. Check what this step changed (the row it added, the confirmation text, a count or total worked out from what the code reads), not the page around it or anything that was already true. The step replays without you only when such a check passed after its last action; when nothing on screen proves the outcome, conclude without one.

Working on the step:
- Work only toward the given step; do not start the next step or explore beyond it.
- If the target is not listed, bring it on screen: scrollIntoView() on a listed node, or navigate as the step asks. In a long or endless list, call await screen.scrollUntilVisible(target) directly (pass { timeout: 120_000 } when a list has hundreds of rows): it scrolls until the target shows, so do not scroll in steps or look first.
- When the tree lacks what you need (a shape on a canvas, a pin on a map, an image) or contradicts what you expect, take a screenshot. Then act on a point with screen.tapAt({ x: '40%', y: '25%' }), in shares of the image. Use points only for what the screen does not list.
- On a touch screen, a tap made while the keyboard is up may only close the keyboard; the result says so. Then act on the control again.
- A control that commits something (save, submit, create, delete, send, pay, confirm) can commit even when its result shows no change yet. Never repeat a commit, by any route, before you check whether the first one went through: look in the result for a confirmation, an error, a new location, or the changed record. While the screen still shows it in progress, wait with an expect. Press again only when the check shows that it did not commit. A step that asks for several commits presses once for each.
- Conclude "passed" only when the screen shows the outcome the step asked for. Any other action whose result reports no change did not land: try another way, or conclude "failed".`;

const WITHOUT_EXPECT = 'There is no expect in this run. Wherever these instructions use expect, call await locator.waitFor() for a node to show, await locator.waitFor({ state: \'hidden\' }) for it to go, or throw an Error when a value you read is wrong. A waitFor after the last action proves the outcome.';

export function expectLines(): readonly string[] {
  return stepExpect.get(globalThis) === undefined ? [WITHOUT_EXPECT] : [];
}

const SCREEN_BASICS: ReadonlySet<string> = new Set([
  'getByRole', 'getByLabel', 'getByPlaceholder', 'getByText', 'getByTestId', 'getByDisplayValue', 'scrollUntilVisible', 'tapAt', 'debug', 'pause',
]);

const SCREEN_CALLS: ReadonlyMap<string, string> = new Map([
  ['navigate', 'navigate(url or path)'],
  ['back', 'back()'],
  ['doubleTapAt', 'doubleTapAt({ x, y })'],
  ['swipe', "swipe({ direction: 'up' }) or swipe({ from: { x, y }, to: { x, y } })"],
  ['scrollTo', "scrollTo('bottom')"],
  ['tree', 'tree()'],
  ['keyboard', 'screen.keyboard.type(text), screen.keyboard.press(key)'],
  ['mouse', 'screen.mouse.move(x, y), screen.mouse.down(), screen.mouse.up(), screen.mouse.wheel(deltaX, deltaY)'],
  ['switchTab', 'switchTab(number)'],
  ['closeTab', 'closeTab(number)'],
  ['resize', 'resize({ width, height })'],
  ['url', 'url()'],
  ['title', 'title()'],
]);

export function scopeLines(code: Pick<ExecutorCode, 'members'>, verbs: StepExecutorContext['target']['verbs']): readonly string[] {
  const { app, context, services } = code.members;
  return [
    ...expectLines(),
    screenLine(code, verbs),
    ...Object.entries({ app, context, services }).flatMap(([name, names]) => (names.length === 0 ? [] : [`${name} has: ${names.join(', ')}.`])),
  ];
}

function screenLine({ members }: Pick<ExecutorCode, 'members'>, verbs: StepExecutorContext['target']['verbs']): string {
  const names = members.screen.filter((name) =>
    !SCREEN_BASICS.has(name) && !/^(?:screenshot|startRecording|stopRecording)$/u.test(name) && ((name !== 'navigate' && name !== 'back') || verbs.has(name)));
  return `screen also has: ${names.map((name) => (name === 'keyboard' && verbs.has('dismissKeyboard') ? 'screen.keyboard.type(text), screen.keyboard.press(key), screen.keyboard.dismiss()' : SCREEN_CALLS.get(name) ?? name)).join(', ')}.`;
}

export async function toolLines(context: StepExecutorContext, { members }: ExecutorCode, tools: Readonly<Record<string, AgentTool>>): Promise<string | undefined> {
  const lines = await Promise.all(members.tools.map(async (name) => {
    const tool = tools[name]?.tool as { readonly description?: string; readonly inputSchema?: unknown } | undefined;
    const shape = tool?.inputSchema === undefined ? undefined : await deriveJsonSchema(tool.inputSchema as never);
    return `- await tools${memberOf(name)}(input)${tool?.description === undefined ? '' : `: ${tool.description}`}${shape === undefined ? '' : `\n  input: ${JSON.stringify(shape)}`}`;
  }));
  return lines.length === 0 ? undefined : redactStepText(context, `Project tools, called from run_code:\n${lines.join('\n')}`);
}

export function codeInputs({ step }: StepExecutorContext): readonly string[] {
  return [
    ...(step.inputParams === undefined || step.inputParams.length === 0
      ? []
      : [`These parameters are new on every run, so write them only as ${step.inputParams.map(paramExpression).join(', ')}.`]),
    ...(step.secrets.length === 0
      ? []
      : [`Secrets, as opaque handles for locator.fill(): ${step.secrets.map(({ name, purpose }) => `secrets[${JSON.stringify(name)}] (${purpose})`).join(', ')}. A password fills only a password field.`]),
  ];
}
