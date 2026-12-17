import { expect, openScenario, test } from './fixtures.ts';

// #3165: a successful tap step can merely stop a gliding list. Check the
// application's onPress result after every tap, not just the input step.
test('scrollUntilVisible delivers each tap after long scrolls in both directions', { platforms: ['ios'], timeout: 480_000 }, async ({ context, screen }) => {
  await openScenario(context, 'Huge Virtualized List');
  const list = screen.getByTestId('huge-list');
  const pressed = screen.getByTestId('scroll-tap-last-pressed');
  const pressCount = screen.getByTestId('scroll-tap-press-count');
  const counterBox = await pressCount.boundingBox();
  const listBox = await list.boundingBox();
  if (counterBox === null || listBox === null) throw new Error('The press feedback and list must be visible');
  expect(counterBox.y + counterBox.height).toBeLessThanOrEqual(listBox.y);
  await expect(pressCount).toHaveText('Presses: 0');
  const targets = [40, 5, 45, 10, 50, 15, 55, 20, 60, 25];
  const failures: string[] = [];
  let previous = 0;
  for (const row of targets) {
    const direction = row > previous ? 'down' : 'up';
    previous = row;
    try {
      const target = screen.getByTestId(`row-${row}`);
      await list.scrollUntilVisible(target, { direction });
      await target.tap();
      await expect(pressed).toHaveText(`Pressed: row-${row}`);
    } catch (error) {
      // Continue to exercise both directions, but never exclude a missing
      // row or retry a swallowed tap: all ten targets are required.
      failures.push(`row-${row}: ${String(error)}`);
    }
  }
  expect(failures).toEqual([]);
  await expect(pressCount).toHaveText(`Presses: ${targets.length}`);
});
