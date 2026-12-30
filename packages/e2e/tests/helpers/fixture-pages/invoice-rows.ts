import type { PageRenderer } from './page.ts';

type Invoice = readonly [customer: string, ...cells: readonly string[]];

const LAYOUTS: Record<string, (later: boolean) => readonly Invoice[]> = {
  price: (later) => [['Globex', later ? '$500' : '$100', 'Globex'], ['Acme', later ? '$100' : '$500', 'Acme']],
  status: (later) => (later ? ['Globex', 'Acme'] : ['Acme', 'Globex']).map((name) => [name, 'Active', name]),
  dated: (later) => ['Globex', 'Acme'].map((name) => [name, name, later ? 'Jan 4' : 'Jan 3']),
};

function renderInvoiceRows(layout: string, later: boolean): string {
  const rows = LAYOUTS[layout]!(later).map(([customer, ...cells]) => {
    const id = layout === 'dated' ? ` data-testid="archive-${customer}"` : '';
    return `<tr><td><button${id} data-customer="${customer}" onclick="archive(this)">Archive</button></td>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`;
  });
  return `<!doctype html>
<html>
<head><title>Invoices</title></head>
<body>
  <table>${rows.join('')}</table>
  <output role="status" aria-label="Result">Nothing archived</output>
  <p data-testid="customer">none</p>
  <script>
    function archive(button) {
      document.querySelector('output').textContent = 'Invoice archived';
      document.querySelector('[data-testid=customer]').textContent = button.dataset.customer;
    }
  </script>
</body>
</html>`;
}

const CART_ROWS_PAGE = `<!doctype html>
<html>
<head><title>Cart</title></head>
<body>
  <ul>${['Tee', 'Mug'].map((name) => `<li><b>${name}</b> <i>Qty 1</i> <button onclick="add(this)">Add one</button></li>`).join('')}</ul>
  <output role="status" aria-label="Cart">2 items</output>
  <script>
    let items = 2;
    function add(button) {
      items += 1;
      const quantity = button.previousElementSibling;
      quantity.textContent = 'Qty ' + (Number(quantity.textContent.slice(4)) + 1);
      document.querySelector('output').textContent = items + ' items';
    }
  </script>
</body>
</html>`;

export const INVOICE_ROW_PAGES: Record<string, PageRenderer> = {
  '/invoice-rows': (_state, url) => renderInvoiceRows(url.searchParams.get('layout') ?? 'price', url.searchParams.get('variant') === 'b'),
  '/cart-rows': () => CART_ROWS_PAGE,
};
