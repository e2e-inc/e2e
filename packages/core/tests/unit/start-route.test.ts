import { describe, expect, it } from 'vitest';
import { isSameRoute, routeOf } from '../../src/agent/start-route.ts';

const label = [{ pointer: '/label', value: 'Cabin x7' }];

describe('the route a recording starts on', () => {
  it.each([
    ['the host', 'https://pr-12.shop.test/invoices/A', 'http://localhost:3000/invoices/A/?tab=2'],
    ['an id made for the run', 'https://shop.test/orders/8f14e45f-ceea-467f-a0e6-5f0ad1b2c3d4', 'https://shop.test/orders/c9f0f895-fb98-4b91-99f5-1fd0297e236d'],
    ['a short generated suffix', 'https://shop.test/teams/acme-x7k2', 'https://shop.test/teams/acme-abcd'],
    ['a count in a screen title', 'com.shop / Inbox (3)', 'com.shop / Inbox (12)'],
  ])('ignores %s', (_what, recorded, now) => {
    expect(isSameRoute(routeOf(recorded, '/', []), routeOf(now, '/', []))).toBe(true);
  });

  it.each([
    ['a path', 'https://shop.test/invoices/A', 'https://shop.test/drafts/B'],
    ['a short id', 'https://shop.test/invoices/1', 'https://shop.test/invoices/2'],
    ['a hash route', 'https://shop.test/#/invoices', 'https://shop.test/#/drafts'],
    ['a screen title', 'com.shop / Invoices', 'com.shop / Drafts'],
  ])('tells %s apart', (_what, recorded, now) => {
    expect(isSameRoute(routeOf(recorded, '/', []), routeOf(now, '/', []))).toBe(false);
  });

  it('leaves out the base path and the values of unique params', () => {
    expect(routeOf('https://shop.test/pr-9/addresses/Cabin%20x7', '/pr-9/', label)).toBe('/addresses/{{label}}');
  });
});
