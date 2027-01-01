import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { assembleTree, placeBoxInFrame, type FrameChild } from '../../src/project.ts';
import type { RawObservedNode } from '../../src/read-node.ts';

const FRAME = { x: 40, y: 30, width: 300, height: 150 };

describe('placeBoxInFrame', () => {
  it('shifts a box inside the frame, with no origin when its corner is its own', () => {
    expect(placeBoxInFrame({ x: 10, y: 20, width: 50, height: 40 }, undefined, FRAME)).toEqual({
      rect: { x: 50, y: 50, width: 50, height: 40 },
    });
  });

  it('shifts a bordered node origin with its box', () => {
    expect(placeBoxInFrame({ x: 10, y: 20, width: 50, height: 40 }, { x: 18, y: 28 }, FRAME)).toEqual({
      rect: { x: 50, y: 50, width: 50, height: 40 },
      origin: { x: 58, y: 58 },
    });
  });

  it('keeps the unclipped corner as the origin of a box the frame clips', () => {
    expect(placeBoxInFrame({ x: 0, y: -125, width: 200, height: 400 }, undefined, FRAME)).toEqual({
      rect: { x: 40, y: 30, width: 200, height: 150 },
      origin: { x: 40, y: -95 },
    });
  });

  it('keeps a bordered origin unclipped when the frame clips the box', () => {
    expect(placeBoxInFrame({ x: 0, y: -125, width: 200, height: 400 }, { x: 1, y: -124 }, FRAME)).toEqual({
      rect: { x: 40, y: 30, width: 200, height: 150 },
      origin: { x: 41, y: -94 },
    });
  });

  it('drops the box and origin of a node outside the frame', () => {
    expect(placeBoxInFrame({ x: 0, y: 400, width: 20, height: 20 }, { x: 1, y: 401 }, FRAME)).toEqual({});
  });
});

describe('assembleTree', () => {
  describe('in a frame that overflows the frame around it', () => {
    function observed(rect: NonNullable<RawObservedNode['rect']>): SemanticNode {
      const root: RawObservedNode = {
        role: null, name: null, labels: null, text: null, value: null, selection: null,
        inputPurpose: 'none', attributes: {}, testId: null, level: null,
        states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
        rect: null, origin: null, parent: -1,
      };
      const documentOf = (role: string, box: typeof rect, child?: FrameChild): SemanticNode =>
        assembleTree([root, { ...root, role, rect: box, parent: 0 }], ['root', 'node'], [], new Map(child === undefined ? [] : [[1, child]]));
      const inner = documentOf('button', rect);
      const outer = documentOf('iframe', { x: -50, y: 10, width: 60, height: 60 }, { tree: inner, inset: { x: 0, y: 0, width: 60, height: 60 } });
      const host = documentOf('iframe', { x: 100, y: 50, width: 110, height: 90 }, { tree: outer, inset: { x: 5, y: 5, width: 100, height: 80 } });
      return [0, 0, 0, 0, 0].reduce((node) => node.children![0]!, host);
    }

    it('drops the box of a node the outer frame hides and keeps its whole box', () => {
      const node = observed({ x: 10, y: 10, width: 30, height: 20 });
      expect(node.role).toBe('button');
      expect(node.rect).toBeUndefined();
      expect(node.origin).toBeUndefined();
      expect(node.unclippedRect).toEqual({ x: 65, y: 75, width: 30, height: 20 });
    });

    it('clips a node both frames cut and keeps its unclipped corner as the origin and its whole box', () => {
      expect(observed({ x: 40, y: -5, width: 20, height: 20 })).toMatchObject({
        role: 'button',
        rect: { x: 105, y: 65, width: 10, height: 15 },
        origin: { x: 95, y: 60 },
        unclippedRect: { x: 95, y: 60, width: 20, height: 20 },
      });
    });
  });
});
