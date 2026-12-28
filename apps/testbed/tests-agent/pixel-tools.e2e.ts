import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

test('enters a code on the drawn keypad through points', async ({ agent, screen }) => {
  await screen.navigate('/canvas-flow');
  await agent.act('on the drawn keypad enter the code 31415 digit by digit, check the display shows it, then press OK');
  await expect(screen.getByRole('status')).toHaveText('code accepted: 31415');
});

test('walks the drawn wizard through points', async ({ agent, screen }) => {
  await screen.navigate('/canvas-wizard');
  await agent.act('complete all eight steps of the drawn wizard: on each screen tap the shape its instruction names, then tap Next');
  await expect(screen.getByRole('status')).toHaveText('wizard done: ok,ok,ok,ok,ok,ok,ok,ok');
});

test('fills a form drawn on a canvas through type_at and the keyboard', async ({ agent, screen }) => {
  await screen.navigate('/canvas-form');
  await agent.act('fill the drawn form: Name is Ada, City is Oslo, then press Submit');
  await expect(screen.getByRole('status')).toHaveText('submitted: name=Ada city=Oslo');
});
