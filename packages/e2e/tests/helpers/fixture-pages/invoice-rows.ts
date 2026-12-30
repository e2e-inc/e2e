import type { PageRenderer } from './page.ts';

type Invoice = readonly [customer: string, ...cells: readonly string[]];

const plan = (selected: string) => `<select aria-label="Plan">${['Free', 'Pro'].map((name) => `<option${name === selected ? ' selected' : ''}>${name}</option>`).join('')}</select>`;

const LAYOUTS: Record<string, (later: boolean) => readonly Invoice[]> = {
  price: (later) => [['Globex', later ? '$500' : '$100', 'Globex'], ['Acme', later ? '$100' : '$500', 'Acme']],
  status: (later) => (later ? ['Globex', 'Acme'] : ['Acme', 'Globex']).map((name) => [name, 'Active', name]),
  options: (later) => [['Globex', 'Seat', plan('Pro'), later ? 'Qty 2' : 'Qty 1'], ['Acme', 'Seat', plan('Free'), later ? 'Qty 1' : 'Qty 2']],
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

const CART_ROWS_PAGE = (stocked: boolean, later: boolean): string => `<!doctype html>
<html>
<head><title>Cart</title></head>
<body>
  <ul>${(later ? ['Mug', 'Tee'] : ['Tee', 'Mug']).map((name) => `<li>${stocked ? '<b>In stock</b> ' : ''}<b>${name}</b> <i>Qty 1</i> <button data-name="${name}" onclick="add(this)">Add one</button></li>`).join('')}</ul>
  <output role="status" aria-label="Cart">2 items</output>
  <p data-testid="added"></p>
  <script>
    let items = 2;
    function add(button) {
      items += 1;
      const quantity = button.previousElementSibling;
      quantity.textContent = 'Qty ' + (Number(quantity.textContent.slice(4)) + 1);
      document.querySelector('output').textContent = items + ' items';
      document.querySelector('[data-testid=added]').textContent += button.dataset.name;
    }
  </script>
</body>
</html>`;

export const INVOICE_ROW_PAGES: Record<string, PageRenderer> = {
  '/invoice-rows': (_state, url) => renderInvoiceRows(url.searchParams.get('layout') ?? 'price', url.searchParams.get('variant') === 'b'),
  '/cart-rows': (_state, url) => CART_ROWS_PAGE(url.searchParams.get('stocked') === '1', url.searchParams.get('variant') === 'b'),
};
