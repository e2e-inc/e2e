import { constant, type PageRenderer } from './page.ts';

export const LIVE_PAGES: Record<string, PageRenderer> = {
  '/shipping-redirect': constant(`<!doctype html>
<title>Shop</title>
<h1>Shop</h1>
<a href="#details">Details</a>
<script>
  window.addEventListener('hashchange', () => {
    const details = location.hash === '#details';
    document.querySelector('a').hidden = details;
    document.querySelector('h1').textContent = details ? 'Shipping' : 'Shop';
    if (!details) history.replaceState(null, '', '#wrong');
  });
</script>`),
  '/delivery': constant(`<!doctype html>
<title>Delivery</title>
<button role="combobox" aria-expanded="false" aria-controls="options">Delivery method</button>
<div role="listbox" id="options" aria-label="Delivery method" hidden>
  <div role="option" aria-selected="true">Standard</div>
  <div role="option" aria-selected="false">Express</div>
</div>
<output></output>
<script>
  const trigger = document.querySelector('button');
  trigger.onclick = () => {
    trigger.hidden = true;
    document.querySelector('#options').hidden = false;
  };
  document.querySelector('[aria-selected=false]').onclick = () => {
    setTimeout(() => {
      document.querySelector('output').value = 'No delivery quote';
      console.error('Express quote unavailable');
    }, 150);
  };
</script>`),
  '/covered-control': constant(`<!doctype html>
<title>Covered</title>
<header style="position:fixed;inset:0 0 auto 0;height:60px;background:#fff;z-index:2">Header</header>
<button style="position:fixed;top:10px;left:10px;z-index:1">Blocked</button>
<button style="margin-top:80px">Allowed</button>`),
  '/recalculate': constant(`<!doctype html>
<title>Cart</title>
<div hidden aria-busy="true">Hidden loader</div>
<div id="cart">
  <button>Recalculate</button>
  <output>0</output>
</div>
<script>
  const count = document.querySelector('output');
  document.querySelector('button').onclick = () => {
    count.value = String(Number(count.value) + 1);
    history.replaceState(null, '', '?revision=' + count.value);
    if (count.value === '2') document.querySelector('#cart').setAttribute('aria-busy', 'true');
  };
</script>`),
  '/route-announcer': (_state, url) => `<!doctype html>
<title>Acme Notes</title>
<main><p data-testid="draft">Draft notes</p><a href="/library">Library</a></main>
<next-route-announcer></next-route-announcer>
<script>
  const variant = ${JSON.stringify(url.searchParams.get('variant'))};
  const announcer = document.querySelector('next-route-announcer').attachShadow({ mode: 'open' });
  announcer.innerHTML = '<div id="__next-route-announcer__" role="alert" aria-live="assertive" style="position:absolute;width:1px;height:1px;overflow:hidden"></div>';
  document.querySelector('a').addEventListener('click', (event) => {
    event.preventDefault();
    history.pushState({}, '', '/library');
    document.querySelector('main').innerHTML = '<h1>Library</h1><p data-testid="notes">Meeting notes</p>' +
      (variant === 'app-alert' ? '<div role="alert" data-testid="app-alert">Acme Notes</div>' : '');
    if (variant !== 'silent') announcer.firstElementChild.textContent = document.title;
  });
</script>`,
  '/moves': (_state, url) => `<!doctype html>
<title>Moves</title>
<h1>Moves</h1>
<script>
  const poll = setInterval(async () => {
    const response = await fetch('/api/moves?key=${url.searchParams.get('key') ?? ''}');
    if (response.status !== 200) return;
    clearInterval(poll);
    history.replaceState({}, '', '/moved');
  }, 50);
</script>`,
  '/ticking': constant(`<!doctype html>
<title>Ticking</title>
<h1>Ticking</h1>
<output role="status" aria-label="Clock">0</output>
<script>
  let ticks = 0;
  setInterval(() => {
    ticks += 1;
    document.querySelector('output').textContent = String(ticks);
  }, 200);
</script>`),
  '/drift': constant(`<!doctype html>
<html>
<head><title>Drift</title></head>
<body style="margin:0">
  <div id="pad" style="height:40px"></div>
  <label>Nazwisko <input data-testid="surname" id="one"></label>
  <div style="height:900px"></div>
  <label>Nazwisko <input data-testid="surname" id="two"></label>
  <script>
    // Bounded: the layout keeps moving across the observation and the sweep that
    // follows it, then settles, so what the assertion reads afterwards is a page
    // at rest rather than one still shifting under the matcher.
    let height = 40;
    const drift = setInterval(() => {
      height += 7;
      document.getElementById('pad').style.height = height + 'px';
      if (height > 600) clearInterval(drift);
    }, 40);
  </script>
</body>
</html>`),
  '/delayed': constant(`<!doctype html>
<html>
<head><title>Delayed</title></head>
<body>
  <h1>Delayed</h1>
  <ul>
    <li>Alpha</li><li>Beta</li><li>Gamma</li><li>Delta</li><li>Epsilon</li><li>Zeta</li><li>Eta</li><li>Theta</li>
  </ul>
  <div id="view">
    <p>First view</p>
    <button id="go">Continue</button>
    <button id="dead">Dead end</button>
  </div>
  <output id="mark" role="status" aria-label="Mark">idle</output>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      setTimeout(() => {
        const view = document.getElementById('view');
        view.replaceChildren();
        const heading = document.createElement('h2');
        heading.textContent = 'Second view';
        const finish = document.createElement('button');
        finish.textContent = 'Finish';
        finish.addEventListener('click', () => {
          document.getElementById('mark').textContent = 'finished';
        });
        view.append(heading, finish);
      }, 700);
    });
  </script>
</body>
</html>`),
  '/churn': constant(`<!doctype html>
<html>
<head><title>Churn</title></head>
<body>
  <h1>Churn</h1>
  <output id="progress" role="status" aria-label="Progress">0 / 3</output>
  <ul id="rows"></ul>
  <script>
    let armed = true;
    let rotation = 0;
    let taps = 0;
    const labels = ['Decoy one', 'Tap me', 'Decoy two'];
    function render() {
      const rows = document.getElementById('rows');
      rows.replaceChildren();
      for (let i = 0; i < labels.length; i += 1) {
        const label = labels[(i + rotation) % labels.length];
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.textContent = label;
        if (label === 'Tap me') {
          button.addEventListener('click', () => {
            taps += 1;
            armed = true;
            document.getElementById('progress').textContent = taps + ' / 3';
          });
        }
        li.append(button);
        rows.append(li);
      }
    }
    document.getElementById('rows').addEventListener('mouseover', () => {
      if (!armed) return;
      armed = false;
      rotation += 1;
      render();
    });
    render();
  </script>
</body>
</html>`),
  '/replaced': constant(`<!doctype html>
<html>
<head><title>Replaced</title></head>
<body>
  <label>Nickname <input data-testid="nickname" value="ada"></label>
  <label>City <input data-testid="city" value="paris"></label>
  <button id="remove">Remove</button>
  <script>
    let removed = false;
    const swap = () => {
      if (removed) return;
      const field = document.querySelector('[data-testid="nickname"]');
      const clone = field.cloneNode(true);
      clone.value = field.value;
      field.replaceWith(clone);
      requestAnimationFrame(swap);
    };
    requestAnimationFrame(swap);
    document.getElementById('remove').addEventListener('click', () => {
      removed = true;
      document.querySelector('[data-testid="nickname"]').remove();
    });
  </script>
</body>
</html>`),
  '/replaced-crowd': constant(`<!doctype html>
<html>
<head><title>Replaced crowd</title></head>
<body>
  <div id="crowd"></div>
  <label>City <input data-testid="city" value="paris"></label>
  <script>
    const crowd = document.getElementById('crowd');
    for (let i = 0; i < 250; i += 1) {
      const label = document.createElement('label');
      label.textContent = 'Churn ' + i + ' ';
      const input = document.createElement('input');
      input.className = 'churn';
      input.value = 'c' + i;
      label.append(input);
      crowd.append(label);
    }
    const swap = () => {
      for (const field of document.querySelectorAll('.churn')) {
        const clone = field.cloneNode(true);
        clone.value = field.value;
        field.replaceWith(clone);
      }
      requestAnimationFrame(swap);
    };
    requestAnimationFrame(swap);
  </script>
</body>
</html>`),
};
