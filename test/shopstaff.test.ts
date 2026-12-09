import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/index.js'
import { createItem } from '../src/domain/items.js'
import { placeOrder, updateShopSettings } from '../src/domain/shop.js'
import { postMovements } from '../src/domain/stock.js'
import { orderMessage, whatsappLink } from '../src/web/onlineorders.js'
import { appDb } from './helpers.js'
import { pharmacy } from './security/fixtures.js'

let db: Sql
let p: Awaited<ReturnType<typeof pharmacy>>
let item: { id: string }
let scheduled: { id: string }

beforeAll(async () => {
  db = appDb(); p = await pharmacy(db)
  await p.t.as((tx) => updateShopSettings(tx, { enabled: true }, p.manager.id))
  item = await p.t.as((tx) => createItem(tx, { stockCode: 'ONL1', description: 'ONLINE TEST ITEM', packSize: 1, costPerPack: 10, retailPerPack: 20, schedule: 0, bins: ['A2'] }))
  scheduled = await p.t.as((tx) => createItem(tx, { stockCode: 'ONL2', description: 'ONLINE SCHEDULED', packSize: 1, costPerPack: 10, retailPerPack: 20, schedule: 2 }))
  await p.t.as((tx) => postMovements(tx, [{ itemId: item.id, kind: 'opening', qtyUnits: 10 }, { itemId: scheduled.id, kind: 'opening', qtyUnits: 10 }]))
})
afterAll(async () => { await db.end() })

const errOf = (res: Response) => new URLSearchParams((res.headers.get('location') ?? '').split('?')[1]).get('err') ?? ''
const reserve = (phone: string, qty = 1) => p.t.as((tx) => placeOrder(tx, { name: 'Neo Kgosi', phone, note: 'Please bag separately', lines: [{ itemId: item.id, qty }] }))

describe('online shop: staff screens', () => {
  it('lets a cashier see and handle orders, but only a manager change the shop settings', async () => {
    expect((await p.assistant.get('/orders')).status).toBe(200)
    expect((await p.assistant.get('/settings/shop')).status).toBe(403)
    expect((await p.assistant.post('/settings/shop', { collectionNote: 'x' })).status).toBe(403)
    expect((await p.assistant.post('/settings/shop/publish-all')).status).toBe(403)
    expect((await p.manager.get('/settings/shop')).status).toBe(200)
  })

  it('a manager publishes items; scheduled items stay off; the customer then sees the item', async () => {
    const res = await p.manager.post('/settings/shop/publish-all')
    expect(res.status).toBe(302)
    const [on] = await p.t.as((tx) => tx`select stock_code, sell_online from items where id = ${item.id}`)
    expect(on.sell_online).toBe(true)
    const [off] = await p.t.as((tx) => tx`select sell_online from items where id = ${scheduled.id}`)
    expect(off.sell_online).toBe(false)
    const shop = await (await p.app.request(`/shop/${p.t.slug}?q=online`)).text()
    expect(shop).toContain('Online Test Item')
    expect(shop).not.toContain('Online Scheduled')
  })

  it('shows a reservation to staff with the customer, the shelf and the stock, and takes it through ready and collected', async () => {
    const o = await reserve('71234567', 2)
    const list = await (await p.assistant.get('/orders')).text()
    expect(list).toContain('Neo Kgosi')
    expect(list).toContain('71234567')
    const detail = await (await p.assistant.get(`/orders/${o.id}`)).text()
    expect(detail).toContain('ONL1')
    expect(detail).toContain('A2')                       // the shelf, for picking
    expect(detail).toContain('Please bag separately')
    expect(detail).toContain('wa.me/26771234567')
    expect(detail).toContain('ready%20to%20collect')
    expect(detail).toContain('Mark ready')
    expect(detail).toMatch(/href="\/till\/\?order=\d+&(amp;)?load=[0-9a-f-]{36}\.\d+/)   // hands the packs to the till

    expect((await p.assistant.post(`/orders/${o.id}/status`, { to: 'ready' })).status).toBe(302)
    const ready = await (await p.assistant.get(`/orders/${o.id}`)).text()
    expect(ready).toContain('<b>Ready</b>')
    expect(await (await p.app.request(`/shop/${p.t.slug}/order/${o.token}`)).text()).toContain('Ready to collect')

    expect((await p.assistant.post(`/orders/${o.id}/status`, { to: 'collected' })).status).toBe(302)
    expect(await (await p.assistant.get('/orders?show=finished')).text()).toContain(`W${o.orderNo}`)
    expect(await (await p.assistant.get('/orders')).text()).not.toContain(`W${o.orderNo}`)
  })

  it('refuses an unknown action and an order that is already closed', async () => {
    const o = await reserve('72345678')
    expect(errOf(await p.assistant.post(`/orders/${o.id}/status`, { to: 'deleted' }))).toMatch(/unknown action/)
    await p.assistant.post(`/orders/${o.id}/status`, { to: 'cancelled' })
    const again = await p.assistant.post(`/orders/${o.id}/status`, { to: 'ready' })
    expect(errOf(again)).toMatch(/already cancelled/)
  })

  it('warns staff when the shelf cannot cover an order', async () => {
    const o = await reserve('73456789', 3)
    await p.t.as((tx) => postMovements(tx, [{ itemId: item.id, kind: 'adjustment', qtyUnits: -9 }]))
    expect(await (await p.assistant.get(`/orders/${o.id}`)).text()).toContain('Not enough stock')
  })

  it('item page: ticking "sell online" works for a schedule 0 item and is refused for a scheduled one', async () => {
    const page = await (await p.supervisor.get(`/items/${scheduled.id}`)).text()
    expect(page).toContain('Sell on the online shop')
    const form = (i: string, extra: Record<string, string>) => ({ stockCode: i, description: 'X', packSize: '1', schedule: '2', retailPerPack: '20', status: 'active', ...extra })
    const bad = await p.supervisor.post(`/items/${scheduled.id}`, form('ONL2', { sellOnline: 'on' }))
    expect(errOf(bad)).toMatch(/schedule 2/)
    const [still] = await p.t.as((tx) => tx`select sell_online from items where id = ${scheduled.id}`)
    expect(still.sell_online).toBe(false)
  })

  it('writes shop changes to the audit log, and saving settings validates them', async () => {
    const bad = await p.manager.post('/settings/shop', { enabled: 'on', maxSchedule: '12', holdHours: '24', maxOpenPerPhone: '3', collectionNote: '' })
    expect(errOf(bad)).toMatch(/schedule limit/)
    await p.manager.post('/settings/shop', { enabled: 'on', maxSchedule: '0', holdHours: '48', maxOpenPerPhone: '3', collectionNote: 'Open 8 to 5' })
    const log = await p.t.as((tx) => tx`select action from audit_log where action in ('shop_settings','shop_order_ready','shop_publish_all')`)
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['shop_settings', 'shop_publish_all', 'shop_order_ready']))
  })

  it('builds WhatsApp links for the number formats customers type', () => {
    expect(whatsappLink('71234567')).toBe('https://wa.me/26771234567')
    expect(whatsappLink('071234567')).toBe('https://wa.me/26771234567')
    expect(whatsappLink('+26771234567')).toBe('https://wa.me/26771234567')
    expect(whatsappLink('26771234567')).toBe('https://wa.me/26771234567')
    expect(whatsappLink('71234567', 'Hi & bye')).toBe('https://wa.me/26771234567?text=Hi%20%26%20bye')
    expect(orderMessage('ready', { customerName: 'NEO MOKGOSI', orderNo: 12 }, 'Friends', 'Thu 10 Dec, 21:43')).toBe(
      'Hi Neo, your order W12 from Friends is ready to collect. We will hold it until Thu 10 Dec, 21:43. Pay in store and quote your order number at the counter.')
  })
})
