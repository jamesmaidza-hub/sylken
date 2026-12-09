import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/index.js'
import { createItem } from '../src/domain/items.js'
import { updateShopSettings } from '../src/domain/shop.js'
import { postMovements } from '../src/domain/stock.js'
import { createApp } from '../src/web/app.js'
import { niceName } from '../src/web/shop.js'
import { adminDb, appDb, newTenant } from './helpers.js'

let db: Sql
let admin: Sql
let t: Awaited<ReturnType<typeof newTenant>>
let app: ReturnType<typeof createApp>
let cough: { id: string }
let hidden: { id: string }
let scheduled: { id: string }

beforeAll(async () => {
  db = appDb(); admin = adminDb(); t = await newTenant(db); app = createApp(db)
  await t.as((tx) => updateShopSettings(tx, { enabled: true, collectionNote: 'Open 8 to 5 weekdays.' }, t.userId))
  const make = async (code: string, desc: string, o: { schedule?: number; online?: boolean; packs?: number } = {}) => {
    const i = await t.as((tx) => createItem(tx, { stockCode: code, description: desc, packSize: 1, costPerPack: 10, retailPerPack: 25, schedule: o.schedule ?? 0 }))
    await t.as((tx) => postMovements(tx, [{ itemId: i.id, kind: 'opening', qtyUnits: o.packs ?? 12 }]))
    if (o.online !== false) await admin`update items set sell_online = true where id = ${i.id}`
    return i
  }
  cough = await make('C1', 'COUGH SYRUP 100ML')
  hidden = await make('H1', 'SECRET HIDDEN ITEM', { online: false })
  scheduled = await make('S1', 'SCHEDULED TABLETS', { schedule: 1 })
})
afterAll(async () => { await db.end(); await admin.end() })

const form = (fields: Record<string, string>) => {
  const f = new URLSearchParams(fields)
  return { method: 'POST', body: f, headers: { 'content-type': 'application/x-www-form-urlencoded' } }
}
const placeForm = (over: Record<string, string> = {}) => form({
  name: 'Neo Kgosi', phone: '71234567', note: '', lines: JSON.stringify([{ id: cough.id, qty: 2 }]), ...over,
})

describe('the public shop website', () => {
  it('opens with no login, lists only published items, and shows names as normal text', async () => {
    const res = await app.request(`/shop/${t.slug}`)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Cough Syrup 100ml')
    expect(body).toContain('P25.00')
    expect(body).toContain('Open 8 to 5 weekdays.')
    expect(body).not.toMatch(/SECRET HIDDEN|SCHEDULED TABLETS|Secret Hidden|Scheduled Tablets/)
    expect(body).not.toMatch(/12 packs|on hand/i)       // exact stock counts are not shown
  })

  it('sends a strict content-security policy and keeps orders out of search engines and caches', async () => {
    const page = await app.request(`/shop/${t.slug}`)
    const csp = page.headers.get('content-security-policy')!
    expect(csp).toMatch(/default-src 'none'/)
    expect(csp).toMatch(/script-src 'nonce-/)
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/)
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    const nonce = /nonce-([^']+)/.exec(csp)![1]
    expect(await page.text()).toContain(`nonce="${nonce}"`)
    const checkout = await app.request(`/shop/${t.slug}/checkout`)
    expect(checkout.headers.get('cache-control')).toBe('no-store')
    expect(checkout.headers.get('x-robots-tag')).toMatch(/noindex/)
  })

  it('looks the same for an unknown pharmacy and a pharmacy whose shop is off', async () => {
    const off = await newTenant(db)
    const a = await app.request('/shop/no-such-place')
    const b = await app.request(`/shop/${off.slug}`)
    expect(a.status).toBe(404); expect(b.status).toBe(404)
    expect(await a.text()).toBe(await b.text())
    expect((await app.request(`/shop/${off.slug}/checkout`)).status).toBe(404)
    expect((await app.request(`/shop/${off.slug}/order`, placeForm())).status).toBe(404)
  })

  it('searches, and treats the search box as text', async () => {
    expect(await (await app.request(`/shop/${t.slug}?q=cough`)).text()).toContain('Cough Syrup')
    const none = await (await app.request(`/shop/${t.slug}?q=${encodeURIComponent('<script>alert(1)</script>')}`)).text()
    expect(none).toContain('Nothing found')
    expect(none).not.toContain('<script>alert(1)')
  })

  it('takes a reservation, shows the customer their order, and clears nothing it should not', async () => {
    const res = await app.request(`/shop/${t.slug}/order`, placeForm())
    expect(res.status).toBe(303)
    const loc = res.headers.get('location')!
    expect(loc).toMatch(new RegExp(`^/shop/${t.slug}/order/[A-Za-z0-9_-]{20,}\\?new=1$`))
    const page = await app.request(loc)
    expect(page.status).toBe(200)
    const body = await page.text()
    expect(body).toContain('Thank you, Neo')
    expect(body).toContain('Cough Syrup 100ml')
    expect(body).toContain('P50.00')
    expect(body).toContain('Pay in store')
    expect(body).not.toMatch(/71234567|Kgosi/)         // contact details are never shown back
    expect(page.headers.get('cache-control')).toBe('no-store')
    const open = await t.as((tx) => tx`select count(*)::int as n from online_orders where status = 'placed'`)
    expect(open[0].n).toBeGreaterThanOrEqual(1)
  })

  it('re-prices on the server and refuses hidden or scheduled items even if the browser sends them', async () => {
    const forged = await app.request(`/shop/${t.slug}/order`, placeForm({ phone: '72000001', lines: JSON.stringify([{ id: hidden.id, qty: 1 }]) }))
    expect(forged.status).toBe(400)
    expect(await forged.text()).toContain('no longer sold online')
    const sched = await app.request(`/shop/${t.slug}/order`, placeForm({ phone: '72000002', lines: JSON.stringify([{ id: scheduled.id, qty: 1 }]) }))
    expect(sched.status).toBe(400)
  })

  it('keeps the basket and says what was wrong when an order is refused', async () => {
    const res = await app.request(`/shop/${t.slug}/order`, placeForm({ phone: 'nope', name: 'Thabo' }))
    expect(res.status).toBe(400)
    const body = await res.text()
    expect(body).toContain('phone number')
    expect(body).toContain('value="Thabo"')
    const junk = await app.request(`/shop/${t.slug}/order`, placeForm({ lines: 'not json', phone: '72000003' }))
    expect(junk.status).toBe(400)
    expect(await junk.text()).toContain('basket')
  })

  it('an order link works only for the pharmacy it belongs to and only with the exact token', async () => {
    const res = await app.request(`/shop/${t.slug}/order`, placeForm({ phone: '72000010' }))
    const loc = res.headers.get('location')!.replace('?new=1', '')
    const token = loc.split('/').pop()!
    const other = await newTenant(db)
    await other.as((tx) => updateShopSettings(tx, { enabled: true }, other.userId))
    expect((await app.request(`/shop/${other.slug}/order/${token}`)).status).toBe(404)
    expect((await app.request(`${loc.slice(0, -1)}X`)).status).toBe(404)
    expect((await app.request(`/shop/${t.slug}/order/short`)).status).toBe(404)
  })

  it('slows down an address that keeps submitting orders', async () => {
    let limited = 0
    for (let n = 0; n < 12; n++) {
      const res = await app.request(`/shop/${t.slug}/order`, placeForm({ phone: 'bad' }))
      if (res.status === 429) limited++
    }
    expect(limited).toBeGreaterThan(0)
  })

  it('shows names in normal case without breaking sizes', () => {
    expect(niceName('PANADO 500MG X24')).toBe('Panado 500mg x24')
    expect(niceName('Already Fine 5ml')).toBe('Already Fine 5ml')
  })
})
