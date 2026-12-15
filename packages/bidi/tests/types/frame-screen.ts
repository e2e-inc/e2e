/** Compile-time assertions for `screen.frameLocator`: a frame is queries only, with nothing that acts on the screen around it. */
import type { Locator } from '@e2e-dev/core';
import type { BidiScreen, FrameScreen } from '../../src/engine-entry.ts';

declare const screen: BidiScreen;
const frame = screen.frameLocator('#pay');

void (frame satisfies FrameScreen);
void (frame.getByRole('button', 'Pay') satisfies Locator);
void (frame.locator('input') satisfies Locator);
void (frame.frameLocator('#inner').getByLabel('Card number') satisfies Locator);
void (frame.getByRole('button', 'Pay').tap({ position: { x: 2, y: 2 } }) satisfies Promise<void>);

// @ts-expect-error tapAt takes a viewport point, which is not the frame's
void frame.tapAt({ x: 1, y: 1 });
// @ts-expect-error doubleTapAt takes a viewport point, which is not the frame's
void frame.doubleTapAt({ x: 1, y: 1 });
// @ts-expect-error a viewport swipe would move the screen around the frame
void frame.swipe({ direction: 'down' });
// @ts-expect-error scrollTo would scroll the screen around the frame
void frame.scrollTo('bottom');
// @ts-expect-error scrollUntilVisible would scroll the screen around the frame
void frame.scrollUntilVisible(frame.getByText('Last'));
// @ts-expect-error tree reads the whole screen
void frame.tree();
// @ts-expect-error debug prints the whole screen
void frame.debug();
// @ts-expect-error pause stops the whole test
void frame.pause();
// @ts-expect-error keys go to whatever holds focus on the screen
void frame.keyboard;
