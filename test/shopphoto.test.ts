import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Sql } from '../src/db/index.js'
import { createItem } from '../src/domain/items.js'
import { updateShopSettings } from '../src/domain/shop.js'
import { postMovements } from '../src/domain/stock.js'
import { appDb } from './helpers.js'
import { pharmacy } from './security/fixtures.js'

let db: Sql
let p: Awaited<ReturnType<typeof pharmacy>>
let a: { id: string }
let hidden: { id: string }

const jpeg = (n = 400) => 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, ...new Array(n).fill(7)]).toString('base64')

beforeAll(async () => {
  db = appDb(); p = await pharmacy(db)
  await p.t.as((tx) => updateShopSettings(tx, { enabled: true }, p.manager.id))
  const mk = async (code: string, desc: string, schedule: number) => {
    const i = await p.t.as((tx) => createItem(tx, { stockCode: code, description: desc, packSize: 1, costPerPack: 10, retailPerPack: 20, schedule }))
    await p.t.as((tx) => postMovements(tx, [{ itemId: i.id, kind: 'opening', qtyUnits: 5 }]))
    return i
  }
  a = await mk('PH1', 'PHOTO ITEM', 0)
  hidden = await mk('PH2', 'PHOTO SCHEDULED', 3)
  await p.manager.post('/settings/shop/publish-all')
})
afterAll(async () => { await db.end() })

describe('shop photos', () => {
  it('staff upload a photo, the shop shows it for a published item and serves it safely', async () => {
    expect((await p.manager.post(`/items/${a.id}/photo`, { photo: jpeg() })).status).toBe(302)
    const shop = await (await p.app.request(`/shop/${p.t.slug}?q=photo`)).text()
    const m = /src="(\/shop\/[^"]+\/photo\/[^"?]+)\?v=\d+"/.exec(shop)
    expect(m).not.toBeNull()
    const res = await p.app.request(m![1])
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(100)
  })

  it('never serves a photo for an item the shop is not showing, and 404s unknown ids', async () => {
    await p.t.as((tx) => tx`insert into item_photos (item_id, tenant_id, data) values (${hidden.id}, ${p.t.id}, ${Buffer.from([0xff, 0xd8, 0xff, ...new Array(300).fill(1)])})`)
    expect((await p.app.request(`/shop/${p.t.slug}/photo/${hidden.id}`)).status).toBe(404)
    expect((await p.app.request(`/shop/${p.t.slug}/photo/not-an-id`)).status).toBe(404)
    expect((await p.app.request(`/shop/nosuchshop/photo/${a.id}`)).status).toBe(404)
  })

  it('refuses anything that is not a small JPEG', async () => {
    const err = async (photo: string) => new URLSearchParams(((await p.manager.post(`/items/${a.id}/photo`, { photo })).headers.get('location') ?? '').split('?')[1]).get('err') ?? ''
    expect(await err('data:image/png;base64,AAAA')).toMatch(/Choose a photo/)
    expect(await err('data:image/jpeg;base64,' + Buffer.from('not a jpeg at all'.repeat(20)).toString('base64'))).toMatch(/not a usable photo/)
    expect(await err(jpeg(450_000))).toMatch(/too big/)
  })

  it('only staff who can edit items may change photos, and removing takes it off the shop', async () => {
    expect((await p.assistant.post(`/items/${a.id}/photo`, { photo: jpeg() })).status).toBe(403)
    expect((await p.assistant.post(`/items/${a.id}/photo/remove`)).status).toBe(403)
    expect((await p.manager.post(`/items/${a.id}/photo/remove`)).status).toBe(302)
    const shop = await (await p.app.request(`/shop/${p.t.slug}?q=photo`)).text()
    expect(shop).not.toContain('/photo/')
    const log = await p.t.as((tx) => tx`select action from audit_log where action like 'shop_photo%'`)
    expect(log.map((r: any) => r.action)).toEqual(expect.arrayContaining(['shop_photo_set', 'shop_photo_removed']))
  })
})
