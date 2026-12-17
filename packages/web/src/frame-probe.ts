import { TestError, type EngineFrameScope, type LocatorExpression } from '@e2e-dev/core/engine';

/** The observation's selectors are unique only within the light DOM. */
export function frameSelectorsForProbe(path: readonly string[]): string[] | undefined {
  if (path.length === 0 || path.some((selector) => selector === '' || selector.includes(' >>> '))) return undefined;
  return path.map((selector) => `css:light=${selector}`);
}

/** Keep the observed node id in probes only. Replay uses the verified selector chain. */
export function observedFrameScope(id: string, selectors: readonly string[]): EngineFrameScope {
  return {
    wrap: (source) => ({ kind: 'custom', type: 'observedDocument', value: [id, ...selectors], source }),
    code: 'screen' + selectors.map((selector) => `.frameLocator(${JSON.stringify(selector)})`).join(''),
    ...(selectors.some((selector) => selector.includes(':nth-child(')) ? { comment: 'frame selected by position' } : {}),
  };
}

/** Unpack the node id and outermost-first selectors supplied by frameScope. */
export function frameProbe(expression: LocatorExpression) {
  if (expression.kind !== 'custom' || expression.type !== 'observedDocument') return undefined;
  const { value, source } = expression;
  if (
    !Array.isArray(value) || value.length < 2 || !value.every((part) => typeof part === 'string' && part !== '') ||
    expression.scope !== undefined || source === undefined || !probeQuery(source)
  ) {
    throw new TestError('INVALID_LOCATOR', 'an observed document needs a node id, a frame path and a semantic query');
  }
  return { id: value[0]!, selectors: value.slice(1), source };
}

/** Every branch must stay in the observed document, including filter predicates. */
function probeQuery(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'query': return expression.scope === undefined || probeQuery(expression.scope);
    case 'index': return probeQuery(expression.source);
    case 'union': return probeQuery(expression.left) && probeQuery(expression.right);
    case 'filter':
      return probeQuery(expression.source) &&
        (expression.has === undefined || probeQuery(expression.has)) &&
        (expression.hasNot === undefined || probeQuery(expression.hasNot));
    default: return false;
  }
}
