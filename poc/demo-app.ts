import { createServer } from 'node:http';

// A tiny shop to try the agent on: /login, /products (add to cart), /cart. No dependencies, any OS.
const PRODUCTS = ['Desk lamp', 'Notebook', 'Coffee mug'];
const cart: string[] = [];
const layout = (body: string) => `<!doctype html><meta charset="utf-8"><title>Demo shop</title><style>body{font:16px system-ui;max-width:34rem;margin:2rem auto}input,button{font:inherit;padding:.4rem;margin:.2rem 0}li{margin:.5rem 0}</style><nav><a href="/products">Products</a> · <a href="/cart">Cart</a> · <a href="/login">Log in</a></nav>${body}`;

export function startDemo(port: number): Promise<{ url: string; close: () => void; setAddLabel: (label: string) => void }> {
  let addLabel = 'Add to cart'; // a test renames it to play a release that changed the button
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const send = (status: number, type: string, body: string) => res.writeHead(status, { 'content-type': type }).end(body);
    if (path === '/api/cart' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk)).on('end', () => {
        cart.push((JSON.parse(raw) as { item: string }).item);
        send(201, 'application/json', JSON.stringify({ count: cart.length }));
      });
    } else if (path === '/login' && req.method === 'POST') res.writeHead(303, { location: '/products' }).end();
    else if (path === '/login')
      send(200, 'text/html', layout('<h1>Log in</h1><form method="post"><label>Email <input name="email" type="email"></label><br><label>Password <input name="password" type="password"></label><br><button>Sign in</button></form>'));
    else if (path === '/products')
      send(200, 'text/html', layout(`<h1>Products</h1><p id="note"></p><ul>${PRODUCTS.map((item) => `<li>${item} <button onclick="add('${item}')">${addLabel}</button></li>`).join('')}</ul><script>async function add(item){const r=await fetch('/api/cart',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({item})});document.getElementById('note').textContent='Added '+item+' ('+(await r.json()).count+' in cart)'}</script>`));
    else if (path === '/bare') send(200, 'text/html', '<!doctype html><title>Bare</title><h1>A page with no menu</h1>');
    else if (path === '/cart') send(200, 'text/html', layout(`<h1>Your cart</h1><ul>${cart.map((item) => `<li>${item}</li>`).join('') || '<li>Empty</li>'}</ul>`));
    else res.writeHead(302, { location: '/login' }).end();
  });
  return new Promise((done) => server.listen(port, '127.0.0.1', () => done({ url: `http://127.0.0.1:${port}`, close: () => server.close(), setAddLabel: (label) => (addLabel = label) })));
}
