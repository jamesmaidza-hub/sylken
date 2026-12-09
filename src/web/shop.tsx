import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { html, raw } from 'hono/html'
import { z } from 'zod'
import { withTenant } from '../db/index.js'
import { DomainError } from '../domain/errors.js'
import { findShop, listProducts, orderForCustomer, placeOrder, shopPhoto, MAX_PACKS_PER_LINE, type DisplayStatus, type PublicShop } from '../domain/shop.js'
import { RateLimiter } from '../security/ratelimit.js'
import { clientIp, type Env } from './app.js'
import { money } from './layout.js'

/**
 * The public website: browse, fill a basket, reserve. No login, so nothing here shows staff data,
 * other customers, exact stock counts or any item that is not published and within the schedule limit
 * (src/domain/shop.ts decides that). Pages carry a strict content-security policy with a per-response nonce.
 */

const browse = new RateLimiter(240, 60_000)        // page views per address per minute
const orders = new RateLimiter(8, 60 * 60_000)     // reservations per address per hour
const lookups = new RateLimiter(60, 60_000)        // order status views per address per minute

const TIMEZONE = 'Africa/Gaborone'
const when = (d: Date) => new Date(d).toLocaleString('en-GB', { timeZone: TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** Compharm item names are in capitals; show them as normal text. Names that already have lower case are left alone. */
export function niceName(s: string): string {
  if (/[a-z]/.test(s)) return s
  return s.toLowerCase().split(' ').map((w) => (/\d/.test(w) || !w ? w : w[0].toUpperCase() + w.slice(1))).join(' ')
}

const css = `
:root{--bg:#f6f7f4;--card:#fff;--ink:#1d2a26;--mute:#5d6b66;--line:#d9dfda;--brand:#0f7a5f;--brand-ink:#fff;--warn:#9a4b00;--bad:#a12a2a}
@media (prefers-color-scheme:dark){:root{--bg:#121816;--card:#1a2320;--ink:#e6ece9;--mute:#9aaaa3;--line:#2c3834;--brand:#3fbf9b;--brand-ink:#07211a;--warn:#f0a35c;--bad:#ff8a8a}}
*{box-sizing:border-box}body{margin:0;font:16px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header.top{background:var(--brand);color:var(--brand-ink);padding:14px max(16px,env(safe-area-inset-left))}
header.top h1{margin:0;font-size:1.25rem}.brandlink{color:inherit;text-decoration:none}header.top p{margin:2px 0 0;opacity:.9;font-size:.9rem}
main{max-width:960px;margin:0 auto;padding:16px max(16px,env(safe-area-inset-left)) 96px}
.note{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;color:var(--mute);font-size:.92rem;margin:0 0 14px}
form.search{display:flex;gap:8px;margin:0 0 14px}form.search input{flex:1;min-width:0}
input,textarea,button,.btn{font:inherit}input,textarea{padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);width:100%}
button,.btn{padding:10px 16px;border:1px solid var(--brand);border-radius:8px;background:var(--brand);color:var(--brand-ink);cursor:pointer;text-decoration:none;display:inline-block;text-align:center}
button.secondary,.btn.secondary{background:transparent;color:var(--brand)}button:disabled{opacity:.45;cursor:not-allowed}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.card h2{margin:0;font-size:1rem;overflow-wrap:anywhere}.price{font-weight:600}.stock{font-size:.85rem;color:var(--mute)}.stock.low{color:var(--warn)}.stock.out{color:var(--bad)}
.card .spacer{flex:1}.card .ph{width:100%;height:auto;aspect-ratio:1/1;object-fit:contain;border-radius:8px;background:#fff}
.pager{display:flex;gap:12px;align-items:center;justify-content:center;margin:18px 0;color:var(--mute)}
.basketbar{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--line);padding:10px max(16px,env(safe-area-inset-left)) max(10px,env(safe-area-inset-bottom));display:flex;gap:12px;align-items:center;justify-content:space-between}
.basketbar[hidden]{display:none}
table{width:100%;border-collapse:collapse}th,td{padding:8px 6px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}td.n,th.n{text-align:right;white-space:nowrap}
.qty{display:inline-flex;align-items:center;gap:6px}.qty button{padding:4px 10px}
label{display:block;margin:12px 0 4px;font-weight:600}.hint{color:var(--mute);font-size:.88rem;font-weight:400}
.err{background:color-mix(in srgb,var(--bad) 12%,var(--card));border:1px solid var(--bad);border-radius:8px;padding:10px 12px;margin:0 0 14px}
.status{border-radius:10px;padding:14px;border:1px solid var(--line);background:var(--card);margin:0 0 14px}.status h2{margin:0 0 4px}
.status.ready{border-color:var(--brand)}.status.expired,.status.cancelled{border-color:var(--bad)}
footer{max-width:960px;margin:0 auto;padding:0 max(16px,env(safe-area-inset-left)) 24px;color:var(--mute);font-size:.88rem}
`

// Basket kept in the browser, per pharmacy. The server re-checks every id, price and quantity when the order is placed.
const clientJs = (slug: string, maxPacks: number) => `
(function(){
  var KEY='shop:${slug}', MAX=${maxPacks};
  function load(){try{var v=JSON.parse(localStorage.getItem(KEY)||'[]');return Array.isArray(v)?v:[]}catch(e){return[]}}
  function save(b){try{localStorage.setItem(KEY,JSON.stringify(b))}catch(e){}}
  function money(n){return 'P'+n.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g,',')}
  function bar(){var b=load(),el=document.getElementById('basketbar');if(!el)return;var n=0,t=0;b.forEach(function(l){n+=l.qty;t+=l.qty*l.price});
    el.hidden=!n;if(n){document.getElementById('bcount').textContent=n+(n===1?' pack':' packs');document.getElementById('btotal').textContent=money(t)}}
  document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('button.add');if(!a)return;
    var b=load(),id=a.dataset.id,l=b.find(function(x){return x.id===id});var max=Math.min(MAX,+a.dataset.max||MAX);
    if(l){if(l.qty<max)l.qty++}else b.push({id:id,name:a.dataset.name,price:+a.dataset.price,max:max,qty:1});
    save(b);bar();a.textContent='Added ✓';setTimeout(function(){a.textContent='Add to basket'},900)});
  bar();
  var form=document.getElementById('checkout');
  if(form){
    var body=document.getElementById('lines'),hidden=document.getElementById('linesjson'),go=document.getElementById('place');
    function draw(){var b=load();body.textContent='';var t=0;
      if(!b.length){var r=body.insertRow();var c=r.insertCell();c.colSpan=4;c.textContent='Your basket is empty.';go.disabled=true}else go.disabled=false;
      b.forEach(function(l,i){t+=l.qty*l.price;var r=body.insertRow();r.insertCell().textContent=l.name;
        var q=r.insertCell();q.className='qty-cell';var w=document.createElement('span');w.className='qty';
        var m=document.createElement('button');m.type='button';m.className='secondary';m.textContent='−';m.setAttribute('aria-label','One fewer '+l.name);
        var s=document.createElement('span');s.textContent=l.qty;
        var p=document.createElement('button');p.type='button';p.className='secondary';p.textContent='+';p.setAttribute('aria-label','One more '+l.name);p.disabled=l.qty>=Math.min(MAX,l.max||MAX);
        m.onclick=function(){l.qty--;if(l.qty<1)b.splice(i,1);save(b);draw()};p.onclick=function(){if(l.qty<Math.min(MAX,l.max||MAX)){l.qty++;save(b);draw()}};
        w.appendChild(m);w.appendChild(s);w.appendChild(p);q.appendChild(w);
        var pc=r.insertCell();pc.className='n';pc.textContent=money(l.price);var tc=r.insertCell();tc.className='n';tc.textContent=money(l.qty*l.price)});
      document.getElementById('grand').textContent=money(t);
      hidden.value=JSON.stringify(b.map(function(l){return{id:l.id,qty:l.qty}}))}
    form.addEventListener('submit',function(){hidden.value=JSON.stringify(load().map(function(l){return{id:l.id,qty:l.qty}}))});
    draw();
  }
  if(document.body.dataset.placed==='1'){try{localStorage.removeItem(KEY)}catch(e){}}
})();`

function Shell(props: { shop: PublicShop; nonce: string; title: string; children: any; basket?: boolean; placed?: boolean }) {
  const { shop } = props
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{props.title} · {shop.name}</title>
        <style nonce={props.nonce}>{raw(css)}</style>
      </head>
      <body data-placed={props.placed ? '1' : '0'}>
        <header class="top">
          <h1><a class="brandlink" href={`/shop/${shop.slug}`}>{shop.name}</a></h1>
          <p>Reserve online, pay in store{shop.phone ? ` · ${shop.phone}` : ''}{shop.address ? ` · ${shop.address}` : ''}</p>
        </header>
        <main>{props.children}</main>
        <footer>Over-the-counter items only. For prescriptions or medicines not listed here, please visit or call the pharmacy.</footer>
        {props.basket !== false && (
          <div class="basketbar" id="basketbar" hidden>
            <span><b id="bcount" /> · <span id="btotal" /></span>
            <a class="btn" href={`/shop/${shop.slug}/checkout`}>Reserve these</a>
          </div>
        )}
        <script nonce={props.nonce}>{raw(clientJs(shop.slug, MAX_PACKS_PER_LINE))}</script>
      </body>
    </html>
  )
}

const orderBody = z.object({
  name: z.string().max(200),
  phone: z.string().max(40),
  note: z.string().max(1000).optional().default(''),
  lines: z.string().max(4000),
})
const linesJson = z.array(z.object({ id: z.string().max(60), qty: z.number().int().min(1).max(1000) })).min(1).max(60)

function headers(c: Context, opts: { private?: boolean } = {}) {
  const nonce = randomBytes(16).toString('base64')
  c.header('Content-Security-Policy',
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`)
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Frame-Options', 'DENY')
  if (opts.private) { c.header('Cache-Control', 'no-store'); c.header('X-Robots-Tag', 'noindex, nofollow') }
  return nonce
}

const tooMany = (c: Context) => c.text('Too many requests. Please wait a little and try again.', 429)
const notFound = (c: Context) => c.html(html`<!doctype html><meta charset="utf-8"><title>Not found</title><p>That shop or order could not be found.</p>`, 404)

export function shopRoutes() {
  const r = new Hono<Env>()

  r.get('/:slug', async (c) => {
    if (!browse.take(clientIp(c) ?? 'unknown')) return tooMany(c)
    const shop = await findShop(c.get('db'), c.req.param('slug'))
    if (!shop) return notFound(c)
    const nonce = headers(c)
    const list = await withTenant(c.get('db'), shop.tenantId, (tx) => listProducts(tx, { q: c.req.query('q'), page: Number(c.req.query('page') ?? 1) }))
    const link = (page: number) => `/shop/${shop.slug}?${new URLSearchParams({ ...(list.q ? { q: list.q } : {}), page: String(page) })}`
    return c.html(
      <Shell shop={shop} nonce={nonce} title="Shop">
        {shop.collectionNote && <p class="note">{shop.collectionNote}</p>}
        <form class="search" method="get" action={`/shop/${shop.slug}`}>
          <input type="search" name="q" value={list.q ?? ''} placeholder="Search for a product" aria-label="Search for a product" maxlength={60} />
          <button type="submit">Search</button>
        </form>
        {list.products.length === 0
          ? <p class="note">{list.q ? `Nothing found for "${list.q}".` : 'No products are on the website yet.'}</p>
          : <div class="grid">{list.products.map((p) => (
              <div class="card">
                {p.photo !== null && <img class="ph" src={`/shop/${shop.slug}/photo/${p.id}?v=${p.photo}`} alt="" width="200" height="200" loading="lazy" />}
                <h2>{niceName(p.description)}</h2>
                <span class="price">{money(p.price)}</span>
                <span class={`stock ${p.packsAvailable === 0 ? 'out' : p.packsAvailable <= 5 ? 'low' : ''}`}>
                  {p.packsAvailable === 0 ? 'Out of stock' : p.packsAvailable <= 5 ? `Only ${p.packsAvailable} left` : 'In stock'}
                </span>
                <span class="spacer" />
                <button class="add" data-id={p.id} data-name={niceName(p.description)} data-price={String(p.price)} data-max={String(Math.min(p.packsAvailable, MAX_PACKS_PER_LINE))} disabled={p.packsAvailable === 0}>Add to basket</button>
              </div>
            ))}</div>}
        {list.pages > 1 && (
          <nav class="pager" aria-label="Pages">
            {list.page > 1 ? <a href={link(list.page - 1)}>← Previous</a> : <span />}
            <span>Page {list.page} of {list.pages}</span>
            {list.page < list.pages ? <a href={link(list.page + 1)}>Next →</a> : <span />}
          </nav>
        )}
      </Shell>
    )
  })

  r.get('/:slug/photo/:id', async (c) => {
    if (!browse.take(clientIp(c) ?? 'unknown')) return tooMany(c)
    const shop = await findShop(c.get('db'), c.req.param('slug'))
    const id = c.req.param('id')
    if (!shop || !/^[0-9a-f-]{36}$/i.test(id)) return notFound(c)
    const data = await withTenant(c.get('db'), shop.tenantId, (tx) => shopPhoto(tx, id))
    if (!data) return notFound(c)
    c.header('Content-Type', 'image/jpeg')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Security-Policy', "default-src 'none'")
    c.header('Cache-Control', 'public, max-age=300')
    return c.body(new Uint8Array(data))
  })

  r.get('/:slug/checkout', async (c) => {
    if (!browse.take(clientIp(c) ?? 'unknown')) return tooMany(c)
    const shop = await findShop(c.get('db'), c.req.param('slug'))
    if (!shop) return notFound(c)
    return checkoutPage(c, shop)
  })

  r.post('/:slug/order', async (c) => {
    if (!orders.take(clientIp(c) ?? 'unknown')) return tooMany(c)
    const shop = await findShop(c.get('db'), c.req.param('slug'))
    if (!shop) return notFound(c)
    const form = orderBody.safeParse(Object.fromEntries(await c.req.formData().then((f) => [...f.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']))))
    let lines: z.infer<typeof linesJson> | null = null
    try { lines = form.success ? linesJson.parse(JSON.parse(form.data.lines)) : null } catch { lines = null }
    if (!form.success || !lines) return checkoutPage(c, shop, 'Something was wrong with your basket. Please check it and try again.', form.success ? form.data : undefined, 400)
    try {
      const o = await withTenant(c.get('db'), shop.tenantId, (tx) => placeOrder(tx, {
        name: form.data.name, phone: form.data.phone, note: form.data.note,
        lines: lines!.map((l) => ({ itemId: l.id, qty: l.qty })),
      }))
      headers(c, { private: true })
      return c.redirect(`/shop/${shop.slug}/order/${o.token}?new=1`, 303)
    } catch (e) {
      if (e instanceof DomainError) return checkoutPage(c, shop, e.message, form.data, e.status === 429 ? 429 : 400)
      throw e
    }
  })

  r.get('/:slug/order/:token', async (c) => {
    if (!lookups.take(clientIp(c) ?? 'unknown')) return tooMany(c)
    const shop = await findShop(c.get('db'), c.req.param('slug'))
    if (!shop) return notFound(c)
    const nonce = headers(c, { private: true })
    const o = await withTenant(c.get('db'), shop.tenantId, (tx) => orderForCustomer(tx, c.req.param('token')))
    if (!o) return notFound(c)
    const fresh = c.req.query('new') === '1'
    const say: Record<DisplayStatus, [string, string]> = {
      placed: ['Reserved', `We are getting your order ready. Your items are held until ${when(o.holdUntil)}.`],
      ready: ['Ready to collect', `Your order is ready. Please collect and pay in store by ${when(o.holdUntil)}.`],
      collected: ['Collected', 'Thank you for shopping with us.'],
      cancelled: ['Cancelled', 'This order was cancelled. Please call the pharmacy if you have a question.'],
      expired: ['Reservation ended', 'The hold on these items has ended. You are welcome to place a new order, or call the pharmacy.'],
    }
    const [title, text] = say[o.status]
    return c.html(
      <Shell shop={shop} nonce={nonce} title={`Order W${o.orderNo}`} basket={false} placed={fresh}>
        {(o.status === 'placed' || o.status === 'ready') && <meta http-equiv="refresh" content="60" />}
        <div class={`status ${o.status}`}>
          <h2>{fresh ? `Thank you, ${o.firstName}. ` : ''}{title}</h2>
          <p>Order <b>W{o.orderNo}</b>. {text}</p>
          {(o.status === 'placed' || o.status === 'ready') && <p>Pay in store when you collect. Quote your order number at the counter.</p>}
          {shop.collectionNote && <p class="hint">{shop.collectionNote}</p>}
        </div>
        <table>
          <thead><tr><th>Item</th><th class="n">Packs</th><th class="n">Price</th></tr></thead>
          <tbody>{o.lines.map((l) => <tr><td>{niceName(l.description)}</td><td class="n">{l.qty}</td><td class="n">{money(l.qty * l.price)}</td></tr>)}</tbody>
          <tfoot><tr><th colspan={2}>Total, VAT included</th><th class="n">{money(o.total)}</th></tr></tfoot>
        </table>
        <p class="hint">Keep this page's link to check on your order. Anyone with the link can see what you ordered.</p>
        <p><a class="btn secondary" href={`/shop/${shop.slug}`}>Back to the shop</a></p>
      </Shell>
    )
  })

  function checkoutPage(c: Context, shop: PublicShop, error?: string, values?: { name?: string; phone?: string; note?: string }, status: 200 | 400 | 429 = 200) {
    const nonce = headers(c, { private: true })
    c.status(status)
    return c.html(
      <Shell shop={shop} nonce={nonce} title="Reserve your items" basket={false}>
        <h1>Reserve your items</h1>
        {error && <div class="err" role="alert">{error}</div>}
        <noscript><p class="err">The basket needs JavaScript. Please turn it on, or call the pharmacy to order.</p></noscript>
        <form id="checkout" method="post" action={`/shop/${shop.slug}/order`}>
          <table>
            <thead><tr><th>Item</th><th>Packs</th><th class="n">Price</th><th class="n">Total</th></tr></thead>
            <tbody id="lines" />
            <tfoot><tr><th colspan={3}>Total, VAT included</th><th class="n" id="grand" /></tr></tfoot>
          </table>
          <input type="hidden" name="lines" id="linesjson" value="[]" />
          <label for="name">Your name</label>
          <input id="name" name="name" autocomplete="name" required minlength={2} maxlength={80} value={values?.name ?? ''} />
          <label for="phone">Phone number <span class="hint">so we can reach you about your order</span></label>
          <input id="phone" name="phone" type="tel" autocomplete="tel" inputmode="tel" required maxlength={20} value={values?.phone ?? ''} />
          <label for="note">Note <span class="hint">optional</span></label>
          <textarea id="note" name="note" rows={2} maxlength={300}>{values?.note ?? ''}</textarea>
          <p class="hint">You pay in store when you collect. We hold your items for {shop.holdHours} hours.</p>
          <p><button type="submit" id="place">Reserve</button> <a class="btn secondary" href={`/shop/${shop.slug}`}>Keep shopping</a></p>
        </form>
      </Shell>
    )
  }

  return r
}
