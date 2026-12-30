import type { StepExecutor, StepExecutorContext, StepVerdict } from '@e2e-dev/core/lib/agent/executor';
import type { ScriptedNode } from './scripted-scene.ts';

export function shop(): ScriptedNode[] {
  const paid: ScriptedNode = { id: 'paid', role: 'status', name: 'Paid', states: { hidden: true } };
  const cart: ScriptedNode = {
    id: 'cart', role: 'region', name: 'Cart', states: { hidden: true },
    children: [
      { id: 'coupon', role: 'checkbox', name: 'Apply coupon SAVE10', states: { checked: false } },
      { id: 'pay', role: 'button', name: 'Pay now', on: () => { paid.states = { hidden: false }; } },
    ],
  };
  return [
    { id: 'add', role: 'button', name: 'Add to cart', on: () => { cart.states = { hidden: false }; } },
    { id: 'price', role: 'paragraph', name: '', text: '39,000', testId: 'sale-price' },
    cart,
    paid,
  ];
}

const CHECKOUT = `await screen.getByRole('button', 'Add to cart').tap();
await screen.getByRole('checkbox', 'Apply coupon SAVE10').check();
await screen.getByRole('button', 'Pay now').tap();`;

export async function runRecorded({ code }: StepExecutorContext, act: string, check: string, summary: string): Promise<StepVerdict> {
  if (code === undefined) throw new Error('the step has no code runner');
  const acted = await code.run(act);
  const held = acted.ok ? await code.run(check) : acted;
  return held.ok ? { status: 'passed', summary } : { status: 'failed', summary: held.output };
}

export function scripted(): StepExecutor & { calls: number } {
  const brain = {
    name: 'scripted',
    version: '1',
    calls: 0,
    async runStep(context: StepExecutorContext) {
      brain.calls += 1;
      return runRecorded(context, CHECKOUT, "await screen.getByRole('status', 'Paid').waitFor();", 'paid');
    },
  };
  return brain;
}
