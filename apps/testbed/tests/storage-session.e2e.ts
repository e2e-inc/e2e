import { test } from '@e2e-dev/web';
import { expect } from 'e2e';

/** The app's other origin: the same server under `localhost`, as `CROSS` in helpers.ts, on whatever port the app listens. */
function otherOrigin(url: string): string {
  return new URL(url).origin.replace('127.0.0.1', 'localhost');
}

test.describe('saved storage', { platforms: ['web'] }, () => {
  test('a restored session has the IndexedDB the setup saved', { session: 'storage' }, async ({ app, context }) => {
    await app.open('/empty.html');
    const read = await context.evaluate(`() => new Promise((resolve, reject) => {
      const opening = indexedDB.open('auth');
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        if (!db.objectStoreNames.contains('users') || !db.objectStoreNames.contains('blobs')) {
          db.close();
          resolve({ stores: [...db.objectStoreNames] });
          return;
        }
        const transaction = db.transaction(['users', 'blobs'], 'readonly');
        const users = transaction.objectStore('users');
        const out = { version: db.version, index: users.indexNames.contains('byToken') };
        users.get('u1').onsuccess = (event) => { out.u1 = event.target.result; };
        users.get('u2').onsuccess = (event) => { const user = event.target.result; out.signedIn = user?.signedIn instanceof Date ? user.signedIn.toISOString() : String(user?.signedIn); };
        transaction.objectStore('blobs').get(['avatar', 1]).onsuccess = (event) => { const bytes = event.target.result; out.bytes = bytes instanceof Uint8Array ? Array.from(bytes) : String(bytes); };
        transaction.oncomplete = () => { db.close(); resolve(out); };
        transaction.onerror = () => { db.close(); reject(transaction.error ?? new Error('IndexedDB transaction failed')); };
        transaction.onabort = () => { db.close(); reject(transaction.error ?? new Error('IndexedDB transaction aborted')); };
      };
    })`);
    expect(read).toEqual({ version: 2, index: true, u1: { uid: 'u1', token: 'secret-token', profile: { name: 'Ada' } }, signedIn: '1970-01-01T00:00:00.000Z', bytes: [1, 2, 3] });
  });

  test('a restored session has the localStorage of an origin no tab showed when it was saved', { session: 'storage' }, async ({ app, context }) => {
    await app.open('/empty.html');
    await context.goto(`${otherOrigin(await context.url())}/empty.html`);
    expect(await context.evaluate("() => localStorage.getItem('refresh')")).toBe('kept');
  });
});
