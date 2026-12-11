import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalizeBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { urlResolver } from '../../src/page-members.ts';

function resolverFor(url: string): (url: string) => string {
  return urlResolver({ declared: { url }, base: normalizeBaseUrl(url) });
}

describe('urlResolver', () => {
  it('keeps an app.url path that starts with // on the app origin, never reading it as a host', () => {
    const origin = 'http://localhost:3000';
    expect(resolverFor('http://localhost:3000//')('/page')).toBe(`${origin}/page`);
    expect(resolverFor('http://localhost:3000//')('page')).toBe(`${origin}//page`);
    expect(resolverFor('http://localhost:3000//evil.test/app/')('next')).toBe(`${origin}//evil.test/app/next`);
  });

  it('reads app.url the way the config does, trimmed, keeping its trailing slash', () => {
    expect(resolverFor(' https://example.test/cart/ ')('item')).toBe('https://example.test/cart/item');
  });

  it('refuses a relative URL when the app has no base', () => {
    expect(() => urlResolver({ declared: {} })('item')).toThrow(expect.objectContaining({ code: 'APP_URL_REQUIRED' }));
  });

  it('admits files inside a file: app directory and refuses files outside it or directories', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'bidi-file-app-'));
    try {
      const appDir = path.join(root, 'app');
      mkdirSync(path.join(appDir, 'sub'), { recursive: true });
      const index = path.join(appDir, 'index.html');
      const child = path.join(appDir, 'sub', 'page.html');
      const outside = path.join(root, 'secret.txt');
      writeFileSync(index, '<h1>app</h1>');
      writeFileSync(child, '<h1>sub</h1>');
      writeFileSync(outside, 'secret');
      const resolve = resolverFor(pathToFileURL(index).href);
      expect(resolve('sub/page.html')).toBe(pathToFileURL(child).href);
      expect(resolve('about:blank')).toBe('about:blank');
      expect(() => resolve('../secret.txt')).toThrow(expect.objectContaining({ code: 'POLICY_DENIED' }));
      expect(() => resolve(pathToFileURL(outside).href)).toThrow(expect.objectContaining({ code: 'POLICY_DENIED' }));
      expect(() => resolve(pathToFileURL(appDir).href)).toThrow(expect.objectContaining({ code: 'POLICY_DENIED' }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
