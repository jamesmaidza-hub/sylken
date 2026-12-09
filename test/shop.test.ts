import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/index.js'
import { withTenant } from '../src/db/index.js'
import { createItem } from '../src/domain/items.js'
import {
  findShop, getOrder, listOrders, listProducts, orderForCustomer, placeOrder, publishAllEligible, publishableCount,
  setOrderStatus, setSellOnline, updateShopSettings,
} from '../src/domain/shop.js'
import { postMovements } from '../src/domain/stock.js'
import { adminDb, appDb, newTenant } from './helpers.js'

let db: Sql
let admin: Sql
let t: Awaited<ReturnType<typeof newTenant>>

beforeAll(async () => { db = appDb(); admin = adminDb(); t = await newTenant(db) })
afterAll(async () => { await db.end(); await admin.end() })

/** An item with `packs` full packs of 10 on the shelf. */
async function stocked(code: string, o: { packs?: number; schedule?: number | null; online?: boolean; price?: number } = {}) {
  const i = await t.as((tx) => createItem(tx, {
    stockCode: code, description: `Panado ${code}`, packSize: 10, costPerPack: 20, retailPerPack: o.price ?? 30,
    schedule: o.schedule === undefined ? 0 : o.schedule,
  }))
  if (o.packs) await t.as((tx) => postMovements(tx, [{ itemId: i.id, kind: 'opening', qtyUnits: o.packs! * 10 }]))
  if (o.online !== false) await admin`update items set sell_online = true where id = ${i.id}`
  return i
}
let seq = 0
const order = (itemId: string, qty: number, extra: Record<string, unknown> = {}) =>
  t.as((tx) => placeOrder(tx, { name: 'Neo Kgosi', phone: `7${String(1_000_000 + ++seq)}`, lines: [{ itemId, qty }], ...extra }))

describe('online shop: what the public can see', () => {
  it('is invisible until a manager switches it on, and an unknown address looks the same', async () => {
    expect(await findShop(db, t.slug)).toBeNull()
    expect(await findShop(db, 'no-such-pharmacy')).toBeNull()
    await t.as((tx) => updateShopSettings(tx, { enabled: true }, t.userId))
    expect((await findShop(db, t.slug))?.name).toContain('Pharmacy')
  })

  it('lists only published, active, priced items within the schedule limit', async () => {
    await stocked('S0OK', { packs: 5 })
    await stocked('S0OFF', { packs: 5, online: false })
    await stocked('S1', { packs: 5, schedule: 1 })
    await stocked('SNULL', { packs: 5, schedule: null })
    const free = await stocked('FREE', { packs: 5, price: 0 })
    const r = await t.as((tx) => listProducts(tx, { q: 'panado' }))
    const names = r.products.map((p) => p.description)
    expect(names).toContain('Panado S0OK')
    expect(names).not.toContain('Panado S0OFF')   // not published
    expect(names).not.toContain('Panado S1')      // schedule above the limit
    expect(names).not.toContain('Panado SNULL')   // unknown schedule is never online
    expect(names).not.toContain('Panado FREE')    // no price
    expect(free.id).toBeTruthy()
  })

  it('treats search text as text, not as a pattern', async () => {
    const r = await t.as((tx) => listProducts(tx, { q: '%' }))
    expect(r.products).toHaveLength(0)
  })

  it('moving the schedule limit up or down changes what is listed', async () => {
    await t.as((tx) => updateShopSettings(tx, { maxSchedule: 1 }, t.userId))
    expect((await t.as((tx) => listProducts(tx, { q: 'panado S1' }))).products).toHaveLength(1)
    await t.as((tx) => updateShopSettings(tx, { maxSchedule: 0 }, t.userId))
    expect((await t.as((tx) => listProducts(tx, { q: 'panado S1' }))).products).toHaveLength(0)
  })
})

describe('online shop: placing orders', () => {
  it('reserves packs: availability drops, stock on hand does not, and the customer link hides contact details', async () => {
    const i = await stocked('RES1', { packs: 3 })
    const o = await order(i.id, 2)
    expect(o.total).toBe(60)
    const p = (await t.as((tx) => listProducts(tx, { q: 'RES1' }))).products[0]
    expect(p.packsAvailable).toBe(1)
    const [lvl] = await t.as((tx) => tx`select on_hand_units from stock_levels where item_id = ${i.id}`)
    expect(lvl.on_hand_units).toBe(30)
    const mine = await t.as((tx) => orderForCustomer(tx, o.token))
    expect(mine).toMatchObject({ status: 'placed', firstName: 'Neo', total: 60 })
    expect(JSON.stringify(mine)).not.toMatch(/71234567|Kgosi/)
  })

  it('never sells the same last pack twice, even for simultaneous orders', async () => {
    const i = await stocked('LAST', { packs: 1 })
    const results = await Promise.allSettled([1, 2, 3, 4].map((n) => order(i.id, 1, { phone: `7100000${n}` })))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect((await t.as((tx) => listProducts(tx, { q: 'LAST' }))).products[0].packsAvailable).toBe(0)
  })

  it('refuses more than is free, too many of one item, and items that are not online', async () => {
    const i = await stocked('LIM1', { packs: 20 })
    await expect(order(i.id, 11)).rejects.toThrow(/up to 10 packs/)
    const few = await stocked('LIM2', { packs: 2 })
    await expect(order(few.id, 3)).rejects.toThrow(/Only 2/)
    const hidden = await stocked('LIM3', { packs: 5, online: false })
    await expect(order(hidden.id, 1)).rejects.toThrow(/no longer sold online/)
    const sched = await stocked('LIM4', { packs: 5, schedule: 1 })
    await expect(order(sched.id, 1)).rejects.toThrow(/no longer sold online/)
  })

  it('uses the shop price, not anything the customer sends, and validates contact details', async () => {
    const i = await stocked('PRC1', { packs: 5, price: 45.5 })
    const o = await order(i.id, 2)
    expect(o.total).toBe(91)
    await expect(order(i.id, 1, { name: ' ' })).rejects.toThrow(/name/)
    await expect(order(i.id, 1, { phone: 'call me' })).rejects.toThrow(/phone/)
    await expect(order(i.id, 0)).rejects.toThrow(/whole packs/)
    await expect(t.as((tx) => placeOrder(tx, { name: 'A B', phone: '71234567', lines: [] }))).rejects.toThrow(/empty/)
    await expect(order('not-an-id', 1)).rejects.toThrow(/not available/)
  })

  it('stops one phone number hoarding stock with many open orders', async () => {
    const i = await stocked('HOG1', { packs: 20 })
    for (let n = 0; n < 3; n++) await order(i.id, 1, { phone: '72000000' })
    await expect(order(i.id, 1, { phone: '72 000 000' })).rejects.toThrow(/open orders/) // same number, written differently
    await order(i.id, 1, { phone: '72000001' }) // a different number is unaffected
  })

  it('keeps name and phone encrypted in the database', async () => {
    const i = await stocked('ENC1', { packs: 5 })
    const o = await order(i.id, 1, { name: 'Tebogo Moeng', phone: '73456789' })
    const [raw] = await admin`select customer_name, phone from online_orders where token = ${o.token}`
    expect(raw.customer_name).toMatch(/^v1:/)
    expect(raw.phone).toMatch(/^v1:/)
    expect(raw.customer_name + raw.phone).not.toMatch(/Tebogo|73456789/)
    const staff = await t.as((tx) => getOrder(tx, o.id))
    expect(staff).toMatchObject({ customerName: 'Tebogo Moeng', phone: '73456789' })
  })

  it('the database itself refuses a line for an unpublished or scheduled item', async () => {
    const i = await stocked('DBG1', { packs: 5, online: false })
    const o = await order((await stocked('DBG2', { packs: 5 })).id, 1)
    await expect(withTenant(db, t.id, (tx) => tx`
      insert into online_order_lines (tenant_id, order_id, item_id, stock_code, description, qty_packs, price_per_pack)
      values (${t.id}, ${o.id}, ${i.id}, 'x', 'x', 1, 5)`)).rejects.toThrow(/cannot be sold online/)
    await expect(withTenant(db, t.id, (tx) => tx`update online_order_lines set qty_packs = 9`)).rejects.toThrow(/never changed/)
  })

  it('refuses everything while the shop is switched off', async () => {
    const other = await newTenant(db)
    const i = await withTenant(db, other.id, (tx) => createItem(tx, { stockCode: 'X', description: 'X', packSize: 1, costPerPack: 1, retailPerPack: 5, schedule: 0 }))
    await expect(other.as((tx) => placeOrder(tx, { name: 'A B', phone: '71234567', lines: [{ itemId: i.id, qty: 1 }] }))).rejects.toThrow(/not open/)
  })
})

describe('online shop: staff handling', () => {
  it('walks an order through ready and collected, releasing the hold when it is closed', async () => {
    const i = await stocked('STF1', { packs: 2 })
    const o = await order(i.id, 2)
    expect((await t.as((tx) => listOrders(tx, 'open'))).map((x) => x.id)).toContain(o.id)
    await t.as((tx) => setOrderStatus(tx, o.id, 'ready', t.userId))
    expect((await t.as((tx) => orderForCustomer(tx, o.token)))?.status).toBe('ready')
    await t.as((tx) => setOrderStatus(tx, o.id, 'collected', t.userId))
    expect((await t.as((tx) => listOrders(tx, 'closed'))).map((x) => x.id)).toContain(o.id)
    await expect(t.as((tx) => setOrderStatus(tx, o.id, 'cancelled', t.userId))).rejects.toThrow(/already collected/)
    // collected means the till has sold it, so stock is what the ledger says and the reservation no longer applies
    expect((await t.as((tx) => listProducts(tx, { q: 'STF1' }))).products[0].packsAvailable).toBe(2)
  })

  it('cancelling frees the packs at once', async () => {
    const i = await stocked('STF2', { packs: 1 })
    const o = await order(i.id, 1)
    expect((await t.as((tx) => listProducts(tx, { q: 'STF2' }))).products[0].packsAvailable).toBe(0)
    await t.as((tx) => setOrderStatus(tx, o.id, 'cancelled', t.userId))
    expect((await t.as((tx) => listProducts(tx, { q: 'STF2' }))).products[0].packsAvailable).toBe(1)
  })

  it('a lapsed hold frees the packs, shows as expired, and cannot be marked ready', async () => {
    const i = await stocked('STF3', { packs: 1 })
    const o = await order(i.id, 1)
    await admin`update online_orders set hold_until = now() - interval '1 hour' where id = ${o.id}`
    expect((await t.as((tx) => listProducts(tx, { q: 'STF3' }))).products[0].packsAvailable).toBe(1)
    expect((await t.as((tx) => orderForCustomer(tx, o.token)))?.status).toBe('expired')
    await expect(t.as((tx) => setOrderStatus(tx, o.id, 'ready', t.userId))).rejects.toThrow(/run out/)
    await t.as((tx) => setOrderStatus(tx, o.id, 'cancelled', t.userId))
  })

  it('shows the pick list with shelf and stock, and writes the audit log', async () => {
    const i = await stocked('STF4', { packs: 4 })
    await t.as((tx) => tx`update items set sell_online = true where id = ${i.id}`)
    const o = await order(i.id, 1)
    const full = await t.as((tx) => getOrder(tx, o.id))
    expect(full?.lines[0]).toMatchObject({ stockCode: 'STF4', qty: 1, onHandPacks: 4 })
    await t.as((tx) => setOrderStatus(tx, o.id, 'ready', t.userId))
    const log = await t.as((tx) => tx`select action from audit_log where entity = 'online_order' and entity_id = ${o.id}`)
    expect(log.map((l) => l.action)).toEqual(['shop_order_ready'])
  })

  it('publishing: one item at a time, or everything eligible; scheduled and unknown-schedule items are refused', async () => {
    const a = await stocked('PUB1', { packs: 1, online: false })
    const s1 = await stocked('PUB2', { packs: 1, online: false, schedule: 1 })
    const none = await stocked('PUB3', { packs: 1, online: false, schedule: null })
    await expect(t.as((tx) => setSellOnline(tx, s1.id, true, t.userId))).rejects.toThrow(/schedule 1/)
    await expect(t.as((tx) => setSellOnline(tx, none.id, true, t.userId))).rejects.toThrow(/schedule/)
    await t.as((tx) => setSellOnline(tx, a.id, true, t.userId))
    await stocked('PUB4', { packs: 1, online: false })
    expect(await t.as((tx) => publishableCount(tx))).toBeGreaterThan(0)
    const n = await t.as((tx) => publishAllEligible(tx, t.userId))
    expect(n).toBeGreaterThan(0)
    const [still] = await admin`select sell_online from items where id = ${s1.id}`
    expect(still.sell_online).toBe(false)
  })

  it("one pharmacy's orders and items are invisible to another", async () => {
    const other = await newTenant(db)
    await other.as((tx) => updateShopSettings(tx, { enabled: true }, other.userId))
    const i = await stocked('ISO1', { packs: 3 })
    const o = await order(i.id, 1)
    expect(await other.as((tx) => orderForCustomer(tx, o.token))).toBeNull()
    expect(await other.as((tx) => getOrder(tx, o.id))).toBeNull()
    expect((await other.as((tx) => listProducts(tx, { q: 'ISO1' }))).products).toHaveLength(0)
    await expect(other.as((tx) => setOrderStatus(tx, o.id, 'cancelled', other.userId))).rejects.toThrow(/unknown order/)
  })
})
