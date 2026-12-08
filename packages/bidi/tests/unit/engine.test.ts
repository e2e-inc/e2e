import { describe, expect, it } from 'vitest';
import { bidi } from '../../src/engine.ts';

describe('bidi()', () => {
  it('opens a file app: its browser runs on the runner, which reads the file', () => {
    const engine = bidi();
    expect(engine.fileApps).toBe(true);
    expect(() => engine.validateApp?.({ url: 'file:///srv/site/index.html' }, { targetName: 'web', fileApp: true })).not.toThrow();
  });
});
