/** Narrow Playwright role matches before any position or enclosing scope is applied. */

import { readSemanticsFunction, SECURE_FIELD_SELECTOR } from '@e2e-dev/dom';

export const ROLE_STATE_SELECTOR_ENGINE = 'e2e-role-state';

export function roleStateSelector(role: string, disabled: boolean | undefined): string | undefined {
  const landmark = role === 'banner' ? 'b' : role === 'contentinfo' ? 'c' : '-';
  if (landmark === '-' && disabled === undefined) return undefined;
  const state = disabled === undefined ? '-' : disabled ? 'd' : 'e';
  return `${ROLE_STATE_SELECTOR_ENGINE}=${landmark}${state}`;
}

/** The preceding selector supplies one element at a time in match order. */
export const ROLE_STATE_SELECTOR_ENGINE_SOURCE = `() => {
  const read = (${readSemanticsFunction.toString()});
  const options = { testIdAttribute: '', secureFieldSelector: ${JSON.stringify(SECURE_FIELD_SELECTOR)} };
  const query = (element, selector) => {
    const landmark = selector[0];
    const state = selector[1];
    if (landmark !== '-' && read(element, { ...options, mode: { kind: 'ariaRole' } }) !== (landmark === 'b' ? 'banner' : 'contentinfo')) return null;
    if (state !== '-' && read(element, { ...options, mode: { kind: 'disabled' } }) !== (state === 'd')) return null;
    return element;
  };
  const queryAll = (element, selector) => {
    const match = query(element, selector);
    return match === null ? [] : [match];
  };
  return { query, queryAll };
}`;
