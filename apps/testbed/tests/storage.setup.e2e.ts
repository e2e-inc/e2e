import { test } from '@e2e-dev/web';

/** The app's other origin: the same server under `localhost`, as `CROSS` in helpers.ts, on whatever port the app listens. */
function otherOrigin(url: string): string {
  return new URL(url).origin.replace('127.0.0.1', 'localhost');
}

test.setup('saves IndexedDB, and the storage of an origin the test left', { sessions: ['storage'] }, async ({ app, browser, session }) => {
  await app.open('/empty.html');
  const other = otherOrigin(await browser.url());
  // An origin the test signs in on and then leaves, as an identity provider's redirect does: no tab shows it when the session is saved.
  await browser.goto(`${other}/empty.html`);
  await browser.evaluate("() => localStorage.setItem('refresh', 'kept')");
  await app.open('/empty.html');
  // Firebase-style auth keeps its user in IndexedDB; a record with a Date and bytes takes the encoded form.
  await browser.evaluate(`() => new Promise((resolve, reject) => {
    const opening = indexedDB.open('auth', 2);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      db.createObjectStore('users', { keyPath: 'uid' }).createIndex('byToken', 'token', { unique: true });
      db.createObjectStore('blobs');
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction(['users', 'blobs'], 'readwrite');
      transaction.objectStore('users').put({ uid: 'u1', token: 'secret-token', profile: { name: 'Ada' } });
      transaction.objectStore('users').put({ uid: 'u2', token: 'other', signedIn: new Date(0) });
      transaction.objectStore('blobs').put(new Uint8Array([1, 2, 3]), ['avatar', 1]);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => reject(transaction.error);
    };
  })`);
  await session.save('storage');
});
