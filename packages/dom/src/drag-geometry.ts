interface Point {
  readonly x: number;
  readonly y: number;
}

interface Rect extends Point {
  readonly width: number;
  readonly height: number;
}

const DRAG_START_PX = 10;

function whole(point: Point): Point {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

export function insideToward(from: Point, to: Point, box: Rect | null): Point | undefined {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  if (box === null || length === 0) return undefined;
  const unitX = (to.x - from.x) / length;
  const unitY = (to.y - from.y) / length;
  const room = (unit: number, at: number, low: number, high: number): number => {
    if (unit > 0) return (high - 1 - at) / unit;
    if (unit < 0) return (low + 1 - at) / unit;
    return length;
  };
  const reach = Math.min(length / 2, room(unitX, from.x, box.x, box.x + box.width), room(unitY, from.y, box.y, box.y + box.height));
  return reach < 1 ? undefined : whole({ x: from.x + unitX * reach, y: from.y + unitY * reach });
}

export function dragStartPoint(from: Point, toward: Point | undefined, viewport: { readonly width: number; readonly height: number }): Point {
  const stepToward = (origin: number, delta: number, limit: number): number => {
    const away = origin >= DRAG_START_PX ? -1 : 1;
    const dir = delta === 0 ? away : Math.sign(delta);
    const candidate = origin + dir * DRAG_START_PX;
    return candidate >= 0 && candidate < limit ? candidate : origin - dir * DRAG_START_PX;
  };
  if (toward === undefined) return whole({ x: stepToward(from.x, 1, viewport.width), y: from.y });
  return Math.abs(toward.x) >= Math.abs(toward.y)
    ? whole({ x: stepToward(from.x, toward.x, viewport.width), y: from.y })
    : whole({ x: from.x, y: stepToward(from.y, toward.y, viewport.height) });
}
