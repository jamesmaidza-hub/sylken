import { Hono } from 'hono'
import { DomainError } from '../domain/errors.js'
import {
  getOrder, getShopSettings, listOrders, publishableCount, publishAllEligible, setOrderStatus, shopSlug, updateShopSettings,
  type DisplayStatus, type OrderStatus,
} from '../domain/shop.js'
import { back, page, run, type Env } from './app.js'
import { dateTime, money } from './layout.js'

/** Staff side of the online shop: the orders to pick and hand over, and the shop's settings. */

const statusText: Record<DisplayStatus, string> = {
  placed: 'New', ready: 'Ready', collected: 'Collected', cancelled: 'Cancelled', expired: 'Hold ended',
}

/** A WhatsApp link for a Botswana number, whether it was typed as 71234567, 071234567 or +26771234567. */
export function whatsappLink(phone: string, text?: string): string {
  let d = phone.replace(/\D/g, '')
  if (!phone.startsWith('+')) d = d.startsWith('267') && d.length > 9 ? d : '267' + d.replace(/^0+/, '')
  return `https://wa.me/${d}` + (text ? `?text=${encodeURIComponent(text)}` : '')
}

/** A ready-written message staff can send from their own WhatsApp: nothing is sent by the system. */
export function orderMessage(kind: 'received' | 'ready', o: { customerName: string; orderNo: number }, shop: string, holdUntil: string): string {
  const first = o.customerName.trim().split(/\s+/)[0] ?? ''
  const name = first === first.toUpperCase() ? first.charAt(0) + first.slice(1).toLowerCase() : first
  return kind === 'ready'
    ? `Hi ${name}, your order W${o.orderNo} from ${shop} is ready to collect. We will hold it until ${holdUntil}. Pay in store and quote your order number at the counter.`
    : `Hi ${name}, we have received your order W${o.orderNo} at ${shop}. We will message you when it is ready to collect.`
}

export function orderRoutes() {
  const r = new Hono<Env>()

  r.get('/', async (c) => {
    const which = c.req.query('show') === 'finished' ? 'closed' : 'open'
    const orders = await run(c, (tx) => listOrders(tx, which))
    return page(c, 'Online shop orders', (
      <>
        <div class="row"><h1>Online shop orders</h1><span class="spacer" />
          <a class={`btn ${which === 'open' ? '' : 'secondary'}`} href="/orders">Waiting ({which === 'open' ? orders.length : '…'})</a>
          <a class={`btn ${which === 'closed' ? '' : 'secondary'}`} href="/orders?show=finished">Finished</a></div>
        <p class="muted">Customers reserve online and pay in store. Pick the items, mark the order ready, then ring it up at the till and mark it collected.</p>
        <div class="wrap"><table>
          <thead><tr><th>Order</th><th>Placed</th><th>Customer</th><th>Phone</th><th class="n">Items</th><th class="n">Total</th><th>Held until</th><th>Status</th></tr></thead>
          <tbody>{orders.map((o) => (
            <tr data-href={`/orders/${o.id}`}>
              <td><b>W{o.orderNo}</b></td><td>{dateTime(o.placedAt)}</td><td>{o.customerName}</td><td>{o.phone}</td>
              <td class="n">{o.lines.reduce((a, l) => a + l.qty, 0)}</td><td class="n">{money(o.total)}</td>
              <td>{o.status === 'collected' || o.status === 'cancelled' ? '' : dateTime(o.holdUntil)}</td>
              <td>{o.status === 'expired' ? <b>{statusText[o.status]}</b> : statusText[o.status]}</td>
            </tr>
          ))}</tbody>
        </table></div>
        {!orders.length && <p class="muted">{which === 'open' ? 'No orders waiting.' : 'No finished orders yet.'}</p>}
      </>
    ))
  })

  r.get('/:id', async (c) => {
    const o = await run(c, (tx) => getOrder(tx, c.req.param('id')))
    if (!o) throw new DomainError('unknown order', 'not_found', 404)
    const done = o.status === 'collected' || o.status === 'cancelled'
    const short = o.lines.some((l) => l.onHandPacks < l.qty)
    const post = (to: OrderStatus, label: string, cls = '') => (
      <form method="post" action={`/orders/${o.id}/status`}><input type="hidden" name="to" value={to} /><button class={cls}>{label}</button></form>
    )
    return page(c, `Order W${o.orderNo}`, (
      <>
        <div class="row"><h1>Order W{o.orderNo}</h1><span class="spacer" /><a class="btn secondary" href="/orders">All orders</a></div>
        <p class="muted">
          {o.customerName} · <a href={`tel:${o.phone}`}>{o.phone}</a> · <a href={whatsappLink(o.phone)} target="_blank" rel="noopener noreferrer">WhatsApp</a>
          {!done && <> · <a href={whatsappLink(o.phone, orderMessage('received', o, c.get('user').tenantName, dateTime(o.holdUntil)))} target="_blank" rel="noopener noreferrer">WhatsApp: order received</a>
            {' '}· <a href={whatsappLink(o.phone, orderMessage('ready', o, c.get('user').tenantName, dateTime(o.holdUntil)))} target="_blank" rel="noopener noreferrer">WhatsApp: ready to collect</a></>}
          {' '}· placed {dateTime(o.placedAt)} · <b>{statusText[o.status]}</b>
          {!done && <> · held until {dateTime(o.holdUntil)}</>}
          {o.handledBy && <> · last handled by {o.handledBy}</>}
        </p>
        {o.status === 'expired' && <div class="msg err">The hold on this order has ended and its packs are on sale online again. Check stock before handing it over, or cancel it.</div>}
        {short && !done && <div class="msg err">Not enough stock for part of this order. Check the shelf before you tell the customer it is ready.</div>}
        {o.note && <p><b>Customer's note:</b> {o.note}</p>}
        <div class="wrap"><table>
          <thead><tr><th>Code</th><th>Item</th><th>Shelf</th><th class="n">Packs</th><th class="n">On hand</th><th class="n">Price</th></tr></thead>
          <tbody>{o.lines.map((l) => (
            <tr data-href={`/items/${l.itemId}`}>
              <td>{l.stockCode}</td><td>{l.description}</td><td>{l.bins.join(', ')}</td><td class="n"><b>{l.qty}</b></td>
              <td class="n">{l.onHandPacks < l.qty ? <b>{l.onHandPacks}</b> : l.onHandPacks}</td><td class="n">{money(l.qty * l.price)}</td>
            </tr>
          ))}</tbody>
          <tfoot><tr><td colspan={5} class="n"><b>Total incl VAT (shop prices when ordered)</b></td><td class="n"><b>{money(o.total)}</b></td></tr></tfoot>
        </table></div>
        {!done && (
          <div class="row">
            {o.status === 'placed' && post('ready', 'Mark ready')}
            <a class="btn" href={`/till/?order=${o.orderNo}&load=${o.lines.map((l) => `${l.itemId}.${l.qty}`).join('_')}`}>Ring up at the till</a>
            {post('collected', 'Collected and paid')}
            {post('cancelled', 'Cancel order', 'danger')}
          </div>
        )}
        {!done && <p class="hint">Stock only leaves when the till sells it: ring the items up at the till (F9), then press "Collected and paid". Until then they stay on the shelf count but are held back from the website.</p>}
      </>
    ))
  })

  r.post('/:id/status', async (c) => {
    const b = await c.req.parseBody()
    const to = String(b.to)
    if (to !== 'ready' && to !== 'collected' && to !== 'cancelled') throw new DomainError('unknown action')
    await run(c, (tx) => setOrderStatus(tx, c.req.param('id'), to, c.get('user').userId))
    return back(c, to === 'ready' ? `/orders/${c.req.param('id')}` : '/orders', { ok: to === 'ready' ? 'Marked ready' : to === 'collected' ? 'Marked collected' : 'Order cancelled' })
  })

  return r
}

export function shopSettingsRoutes() {
  const r = new Hono<Env>()

  r.get('/', async (c) => {
    const { s, slug, ready } = await run(c, async (tx) => ({ s: await getShopSettings(tx), slug: await shopSlug(tx), ready: await publishableCount(tx) }))
    const url = `${new URL(c.req.url).origin}/shop/${slug}`
    return page(c, 'Online shop settings', (
      <>
        <h1>Online shop</h1>
        <p class="muted">Customers reserve items on your website and pay in store. Only items you publish, with a drug schedule at or below the limit below, are ever shown.</p>
        <form method="post" action="/settings/shop" class="grid panel">
          <label class="row" style="flex-direction:row"><input type="checkbox" name="enabled" checked={s.enabled} /> The shop is open</label>
          <label>Highest drug schedule sold online (0 = unscheduled only)<input name="maxSchedule" type="number" min="0" max="9" step="1" value={s.maxSchedule} /></label>
          <label>Hold an order for (hours)<input name="holdHours" type="number" min="1" max="168" step="1" value={s.holdHours} /></label>
          <label>Open orders allowed per phone number<input name="maxOpenPerPhone" type="number" min="1" max="20" step="1" value={s.maxOpenPerPhone} /></label>
          <label style="grid-column:span 2">Collection note shown to customers<input name="collectionNote" maxlength={300} value={s.collectionNote} placeholder="Open Monday to Friday 8 to 5. Bring your order number." /></label>
          <div><button>Save</button></div>
        </form>
        <p>Your shop address: <a href={url}>{url}</a> {s.enabled ? '' : <span class="muted">(closed until you tick "The shop is open")</span>}</p>
        <h2>Publish items</h2>
        <form method="post" action="/settings/shop/publish-all" class="panel row">
          <span>{ready} active, priced items are within the schedule limit and not on the website yet. Items with no schedule recorded are never published.</span><span class="spacer" />
          <button disabled={!ready}>Publish these {ready} items</button>
        </form>
        <p class="hint">Publish or hide a single item with the "Sell on the online shop" tick on its page. Prices and stock on the website always come from sylken.</p>
      </>
    ))
  })

  r.post('/', async (c) => {
    const b = await c.req.parseBody()
    await run(c, (tx) => updateShopSettings(tx, {
      enabled: b.enabled === 'on',
      maxSchedule: Number(b.maxSchedule),
      holdHours: Number(b.holdHours),
      maxOpenPerPhone: Number(b.maxOpenPerPhone),
      collectionNote: String(b.collectionNote ?? ''),
    }, c.get('user').userId))
    return back(c, '/settings/shop', { ok: 'Saved' })
  })

  r.post('/publish-all', async (c) => {
    const n = await run(c, (tx) => publishAllEligible(tx, c.get('user').userId))
    return back(c, '/settings/shop', { ok: `${n} items are now on the online shop` })
  })

  return r
}
