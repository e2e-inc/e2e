import type { PointActionName } from '../cache/trace.ts';
import type { ViewportPoint, ViewportSize } from '../engine/surface.ts';
import { clamp, clampToViewport, containsPoint } from '../internal/geometry.ts';
import type { ExecutorPixels } from './executor.ts';
import { INTERACTIVE_ROLES, type AgentObservation, type RedactedNode, type SemanticAgentObservation } from './observation.ts';

export function imagePointToViewport(
  point: { readonly x: number; readonly y: number },
  pixels: Pick<ExecutorPixels, 'width' | 'height' | 'scale'>,
  viewport: ViewportSize,
): ViewportPoint {
  const scale = pixels.scale > 0 ? pixels.scale : 1;
  return clampToViewport(
    {
      x: clamp(point.x, 0, Math.max(0, pixels.width - 1)) / scale,
      y: clamp(point.y, 0, Math.max(0, pixels.height - 1)) / scale,
    },
    viewport,
  );
}

export interface HitTest {
  readonly control: RedactedNode | undefined;
  readonly under: RedactedNode | undefined;
  readonly covered?: RedactedNode;
}

export type PointReach = (node: RedactedNode) => Promise<boolean>;

export async function hitTest(observation: AgentObservation, point: ViewportPoint, reaches: PointReach): Promise<HitTest> {
  if (observation.kind === 'pixels') return { control: undefined, under: undefined };
  const nodes = nodesAt(observation, point);
  const known = new Map<string, Promise<boolean>>();
  const reached = (node: RedactedNode): Promise<boolean> => {
    if (node.ref.id === observation.tree.ref.id) return Promise.resolve(true);
    let answer = known.get(node.ref.id);
    if (answer === undefined) {
      answer = reaches(node);
      known.set(node.ref.id, answer);
    }
    return answer;
  };
  const controls = nodes.filter((node) => INTERACTIVE_ROLES.has(node.role ?? '') && node.states?.disabled !== true);
  const control = await firstReached(controls, reached);
  const covered = control === undefined ? controls[0] : undefined;
  return { control, under: await firstReached(nodes, reached), ...(covered === undefined ? {} : { covered }) };
}

async function firstReached(nodes: readonly RedactedNode[], reached: PointReach): Promise<RedactedNode | undefined> {
  for (const node of nodes) {
    if (await reached(node)) return node;
  }
  return undefined;
}

function nodesAt(observation: SemanticAgentObservation, point: ViewportPoint): RedactedNode[] {
  const found: { node: RedactedNode; depth: number; area: number }[] = [];
  for (const node of observation.nodes.values()) {
    const rect = node.rect;
    if (rect === undefined || rect.width <= 0 || rect.height <= 0) continue;
    if (node.states?.hidden === true || !containsPoint(rect, point)) continue;
    found.push({ node, depth: depthOf(node.ref.id, observation.parents), area: rect.width * rect.height });
  }
  return found.toSorted(innerFirst).map((each) => each.node);
}

function innerFirst(a: { depth: number; area: number }, b: { depth: number; area: number }): number {
  if (a.depth !== b.depth) return b.depth - a.depth;
  return a.area - b.area;
}

function depthOf(id: string, parents: ReadonlyMap<string, string>): number {
  let depth = 0;
  for (let cursor = parents.get(id); cursor !== undefined; cursor = parents.get(cursor)) depth += 1;
  return depth;
}

export function nodeLine(observation: Pick<AgentObservation, 'text'>, id: string): string {
  for (const line of observation.text.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith(`#${id} `) || trimmed === `#${id}`) return trimmed;
  }
  return `#${id}`;
}

export interface PointProse {
  readonly observation: Pick<AgentObservation, 'text'>;
}

export const POINT_VERBS: Readonly<Record<PointActionName, { readonly node: 'tap' | 'hover'; readonly did: string }>> = {
  tapAt: { node: 'tap', did: 'Tapped' },
  hoverAt: { node: 'hover', did: 'Hovered over' },
};

export function describePointAction(
  input: PointProse & {
    readonly verb: PointActionName;
    readonly point: ViewportPoint;
    readonly control: RedactedNode | undefined;
    readonly under: RedactedNode | undefined;
    readonly byId: boolean;
  },
): string {
  const { did } = POINT_VERBS[input.verb];
  const at = `(${String(input.point.x)}, ${String(input.point.y)})`;
  if (input.control !== undefined) {
    if (input.byId) return `${did} ${describeNode(input, input.control)}, the control at ${at}.`;
    return `${did} the point ${at} inside ${describeNode(input, input.control)}.`;
  }
  const under = input.under === undefined ? '' : ` (under it: ${describeNode(input, input.under)})`;
  return `${did} the point ${at}; no listed control is there${under}.`;
}

export function describePointDrag(
  input: PointProse & {
    readonly did: 'Dragged' | 'Swiped';
    readonly from: ViewportPoint;
    readonly to: ViewportPoint;
    readonly source: RedactedNode | undefined;
    readonly destination: RedactedNode | undefined;
    readonly fromUnder: RedactedNode | undefined;
    readonly toUnder: RedactedNode | undefined;
    readonly byId: boolean;
  },
): string {
  const at = (point: ViewportPoint) => `(${String(point.x)}, ${String(point.y)})`;
  if (input.byId && input.source !== undefined && input.destination !== undefined) {
    return `Dragged ${describeNode(input, input.source)}, the control at ${at(input.from)}, onto ${describeNode(input, input.destination)}, the control at ${at(input.to)}.`;
  }
  const end = (point: ViewportPoint, control: RedactedNode | undefined, under: RedactedNode | undefined) => {
    if (control !== undefined) return `the point ${at(point)} inside ${describeNode(input, control)}`;
    return `the point ${at(point)}${under === undefined ? '' : ` (under it: ${describeNode(input, under)})`}`;
  };
  const neither = input.source === undefined && input.destination === undefined ? '; no listed control is at either end' : '';
  return `${input.did} from ${end(input.from, input.source, input.fromUnder)} to ${end(input.to, input.destination, input.toUnder)}${neither}.`;
}

export function describePointHit(
  input: PointProse & {
    readonly point: ViewportPoint;
    readonly control: RedactedNode | undefined;
    readonly under: RedactedNode | undefined;
    readonly covered?: RedactedNode | undefined;
  },
): string {
  const at = `(${String(input.point.x)}, ${String(input.point.y)})`;
  if (input.control !== undefined) return `${describeNode(input, input.control)}, the control at ${at}`;
  if (input.covered !== undefined) return `${describeNode(input, input.covered)} is listed at ${at}, but something else covers it there`;
  if (input.under !== undefined) return `no control is listed at ${at}; under it: ${describeNode(input, input.under)}`;
  return `nothing the screen lists is at ${at}`;
}

function describeNode(prose: PointProse, node: RedactedNode): string {
  return nodeLine(prose.observation, node.ref.id);
}
