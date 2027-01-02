import { randomInt, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Signup {
  readonly email: string;
  readonly password: string;
  readonly company: string;
}

export interface ShopApp {
  readonly url: string;
  readonly signups: Signup[];
  readonly paidInvoices: string[];
  readonly orders: ReadonlyMap<string, string>;
  readonly codes: string[];
  readonly charges: string[];
  readonly state: { payLabel: string; payAnswer: 'confirmed' | 'lost' | 'already-paid'; discount: number; rows: readonly string[]; billPaid: boolean };
  readonly deleted: string[];
  close(): Promise<void>;
}

const page = (body: string, script = ''): string => `<!doctype html><html lang="en"><title>Shop</title><main>${body}</main><script type="module">
const $ = (id) => document.getElementById(id);
const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).then((answer) => answer.json());
${script}</script></html>`;

const digits = (length: number): string => Array.from({ length }, () => String(randomInt(1, 10))).join('');
const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

const SIGNUP = page(`<h1>Create your workspace</h1><form id="form">
<label>Work email <input id="email" type="email"></label>
<label>Password <input id="password" type="password"></label>
<label>Company <input id="company"></label>
<label><input id="terms" type="checkbox"> I accept the terms</label>
<button>Create workspace</button></form><p id="said" role="status"></p>`, `
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!$('terms').checked) { $('said').textContent = 'Accept the terms first'; return; }
  await post('/api/signups', { email: $('email').value, password: $('password').value, company: $('company').value });
  $('form').hidden = true;
  document.querySelector('h1').textContent = 'Welcome, ' + $('company').value;
});`);

const NEW_ORDER = page('<h1>New order</h1><button id="place">Place order</button>', `
$('place').addEventListener('click', async () => { location.href = '/orders/' + (await post('/api/orders', {})).id; });`);

const INVOICES = page('<h1>Invoices</h1><label>Search invoices <input id="search" type="search"></label><ul id="found"></ul><p id="said" role="status"></p>', `
$('search').addEventListener('input', async (event) => {
  const { invoices } = await post('/api/invoices', { search: event.target.value });
  $('found').replaceChildren(...invoices.map((invoice) => {
    const row = document.createElement('li');
    row.innerHTML = '<span></span> <button>Pay</button>';
    row.querySelector('span').textContent = invoice;
    row.querySelector('button').addEventListener('click', async () => { await post('/api/pay-invoice', { invoice }); $('said').textContent = 'Paid ' + invoice; });
    return row;
  }));
});`);

const PHONE = page(`<h1>Verify your phone</h1><button id="send">Send code</button>
<label>Code <input id="code" inputmode="numeric"></label><button id="verify">Verify</button><p id="said" role="status"></p>`, `
$('send').addEventListener('click', async () => { await post('/api/send-code', {}); $('said').textContent = 'Code sent'; });
$('verify').addEventListener('click', async () => {
  $('said').textContent = (await post('/api/check-code', { code: $('code').value })).ok ? 'Phone verified' : 'Wrong code';
});`);

const REPORT = page('<h1>Report</h1><button id="start">Start</button><button id="publish">Publish</button><p id="said" role="status">Idle</p>', `
$('start').addEventListener('click', () => { $('said').textContent = 'Running'; setTimeout(() => { $('said').textContent = 'Finished'; }, 200); });
$('publish').addEventListener('click', () => { $('said').textContent = $('said').textContent === 'Finished' ? 'Published' : 'Nothing to publish'; });`);

const budgetPage = (rows: readonly string[]): string => page(`<h1>Budget</h1><ul>${rows.map((row) => `<li>${row} <button data-row="${row}">Delete</button></li>`).join('')}</ul><p id="said" role="status"></p>`, `
for (const button of document.querySelectorAll('button')) button.addEventListener('click', async () => {
  await post('/api/delete', { row: button.dataset.row });
  $('said').textContent = 'Deleted ' + button.dataset.row;
});`);

const billPage = (paid: boolean): string => page('<h1>Bill</h1><section data-testid="summary"><div id="bill"></div><p id="said" role="status"></p></section>', `
const show = () => {
  $('said').textContent = ${paid ? "'Paid'" : "'Unpaid'"};
  $('bill').innerHTML = '<button>Pay</button>';
  $('bill').firstChild.addEventListener('click', async () => { await post('/api/pay', { button: location.pathname }); $('said').textContent = 'Paid'; });
};
${paid ? 'setTimeout(show, 300)' : 'show()'};`);

const ADDRESSES = page(`<h1>Addresses</h1><button id="save">Save this address ${'and agree to the delivery terms '.repeat(10)}</button><ul id="saved"></ul>`, `
$('save').addEventListener('click', () => {
  const row = document.createElement('li');
  row.innerHTML = '<span style="display:flex"><strong>Cabin</strong> &middot; 7 Pine Way, Bend</span><button>Remove</button>';
  $('saved').append(row);
});`);

const widget = (name: string): string => `srcdoc="<button onclick=&quot;parent.document.getElementById('said').textContent='Went to ${name}'&quot;>Go to ${name}</button>"`;
const WIDGETS = page(`<h1>Widgets</h1><iframe name="card-frame-81723" title="Card form" ${widget('card')}></iframe><iframe id="chat" ${widget('chat')}></iframe><iframe ${widget('ads')}></iframe><p id="said" role="status"></p>`);

function cartPage(discount: number): string {
  const items = ['Blue mug', 'Notebook', 'Desk lamp'].map((name) => ({ name, cents: randomInt(500, 9_000) }));
  const shipping = randomInt(300, 900);
  const total = items.reduce((sum, { cents }) => sum + cents, shipping) - discount;
  return page(`<h1>Your cart</h1><ul aria-label="Items">${items.map(({ name, cents }) => `<li>${name} ${money(cents)}</li>`).join('')}</ul>
<p>Shipping <span data-testid="shipping">${money(shipping)}</span></p><p>Total <output data-testid="total">${money(total)}</output></p>`);
}

const checkoutPage = (payLabel: string): string => page(`<h1>Checkout</h1><button id="review">Review order</button>
<button id="pay" hidden>${payLabel}</button><p id="said" role="status"></p>`, `
$('review').addEventListener('click', () => { $('review').hidden = true; $('pay').hidden = false; });
$('pay').addEventListener('click', async () => {
  $('said').textContent = 'Processing';
  $('said').textContent = (await post('/api/pay', { button: $('pay').textContent })).message;
});`);

export async function startShopApp(): Promise<ShopApp> {
  const app = {
    signups: [] as Signup[],
    paidInvoices: [] as string[],
    orders: new Map<string, string>(),
    codes: [] as string[],
    charges: [] as string[],
    state: { payLabel: 'Pay now', payAnswer: 'confirmed', discount: 0, rows: [], billPaid: false } as ShopApp['state'],
    deleted: [] as string[],
  };
  const api: Record<string, (body: Record<string, string>) => unknown> = {
    '/api/signups': (body) => app.signups.push(body as unknown as Signup),
    '/api/orders': () => {
      const id = randomUUID();
      app.orders.set(id, `INV-${digits(6)}`);
      return { id };
    },
    '/api/invoices': ({ search = '' }) => ({ invoices: search.length < 4 ? [] : [...app.orders.values()].filter((invoice) => invoice.includes(search)) }),
    '/api/pay-invoice': ({ invoice = '' }) => app.paidInvoices.push(invoice),
    '/api/send-code': () => app.codes.push(digits(6)),
    '/api/check-code': ({ code }) => ({ ok: code === app.codes.at(-1) }),
    '/api/delete': ({ row = '' }) => app.deleted.push(row),
    '/api/pay': ({ button = '' }) => {
      app.charges.push(button);
      return { message: { confirmed: 'Payment received', lost: 'Something went wrong', 'already-paid': 'Receipt emailed' }[app.state.payAnswer] };
    },
  };
  const html = (path: string): string | undefined => {
    const order = /^\/orders\/([\w-]{36})$/u.exec(path)?.[1];
    if (order !== undefined) return page(`<h1>Order placed</h1><p data-testid="invoice">Invoice ${app.orders.get(order) ?? 'missing'}</p><a href="/invoices">Invoices</a>`);
    if (/^\/(?:invoices|drafts)\/[A-Z]$/u.test(path)) return billPage(app.state.billPaid);
    return new Map([
      ['/signup', SIGNUP], ['/orders/new', NEW_ORDER], ['/invoices', INVOICES], ['/phone', PHONE], ['/report', REPORT],
      ['/cart', cartPage(app.state.discount)], ['/checkout', checkoutPage(app.state.payLabel)], ['/budget', budgetPage(app.state.rows)], ['/addresses', ADDRESSES], ['/widgets', WIDGETS], ['/', page('<h1>Shop</h1>')],
    ]).get(path);
  };
  const send = (response: ServerResponse, status: number, type: string, body: string): void => {
    response.writeHead(status, { 'content-type': type }).end(body);
  };
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    const handle = request.method === 'POST' ? api[pathname] : undefined;
    if (handle === undefined) {
      const body = html(pathname);
      send(response, body === undefined ? 404 : 200, 'text/html', body ?? 'not found');
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => send(response, 200, 'application/json', JSON.stringify(handle(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string>) ?? {})));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    ...app,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
