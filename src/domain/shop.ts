import { createHmac, randomBytes } from 'node:crypto'
import type { Sql, Tx } from '../db/index.js'
import { num, withTenant } from '../db/index.js'
import { dataKey, open, seal } from '../security/crypto.js'
import { DomainError } from './errors.js'
import { audit } from './items.js'
import { nextNumber } from './till.js'

/**
 * The online shop: customers reserve whole packs from the website and pay in store. An open order only
 * holds packs back from the website (stock itself leaves when the till sells it). Everything a customer
 * can see or do goes through this file, so the rules (published items only, schedule limit, no overselling,
 * encrypted contact details) live in one place. Customer name and phone are sealed at rest.
 */

export const MAX_LINES = 30
export const MAX_PACKS_PER_LINE = 10
export const PAGE_SIZE = 24

export interface ShopSettings {
  enabled: boolean
  maxSchedule: number
  holdHours: number
  maxOpenPerPhone: number
  collectionNote: string
}

const settingsOf = (r: any): ShopSettings => ({
  enabled: r.enabled, maxSchedule: r.max_schedule, holdHours: r.hold_hours,
  maxOpenPerPhone: r.max_open_per_phone, collectionNote: r.collection_note,
})

/** The pharmacy's web address name, for showing staff the link to give customers. */
export async function shopSlug(tx: Tx): Promise<string> {
  const [t] = await tx`select slug from tenants where id = current_setting('app.tenant_id')::uuid`
  return t.slug
}

export async function getShopSettings(tx: Tx): Promise<ShopSettings> {
  await tx`insert into shop_settings (tenant_id) values (current_setting('app.tenant_id')::uuid) on conflict do nothing`
  const [r] = await tx`select * from shop_settings`
  return settingsOf(r)
}

export async function updateShopSettings(tx: Tx, patch: Partial<ShopSettings>, userId?: string) {
  const before = await getShopSettings(tx)
  const next = { ...before, ...patch }
  if (!Number.isInteger(next.maxSchedule) || next.maxSchedule < 0 || next.maxSchedule > 9) throw new DomainError('schedule limit must be a whole number from 0 to 9')
  if (!Number.isInteger(next.holdHours) || next.holdHours < 1 || next.holdHours > 168) throw new DomainError('hold time must be from 1 to 168 hours')
  if (!Number.isInteger(next.maxOpenPerPhone) || next.maxOpenPerPhone < 1 || next.maxOpenPerPhone > 20) throw new DomainError('open orders per phone must be from 1 to 20')
  next.collectionNote = next.collectionNote.trim().slice(0, 300)
  await tx`update shop_settings set enabled = ${next.enabled}, max_schedule = ${next.maxSchedule}, hold_hours = ${next.holdHours},
             max_open_per_phone = ${next.maxOpenPerPhone}, collection_note = ${next.collectionNote}, updated_at = now()`
  await audit(tx, userId, 'shop_settings', 'shop', null, { before, after: next })
  return next
}

// ---------------------------------------------------------------- what the public can see

export interface PublicShop extends ShopSettings {
  tenantId: string
  slug: string
  name: string
  address: string | null
  phone: string | null
}

/** The shop for a web address, or null when there is no such pharmacy or its shop is switched off (the same answer for both). */
export async function findShop(db: Sql, slug: string): Promise<PublicShop | null> {
  if (!/^[a-z0-9-]{1,60}$/.test(slug)) return null
  const [t] = await db`select id, slug, name, address, phone from tenants where slug = ${slug}`
  if (!t) return null
  const [s] = await withTenant(db, t.id, (tx) => tx`select * from shop_settings`)
  if (!s || !s.enabled) return null
  return { ...settingsOf(s), tenantId: t.id, slug: t.slug, name: t.name, address: t.address, phone: t.phone }
}

export interface ProductRow { id: string; description: string; price: number; packsAvailable: number; photo: number | null }

/**
 * Items a customer may order, with the whole packs still free after open orders. The published flag,
 * the schedule limit, an active status and a price are all required; anything else never leaves the database.
 * `ids` narrows to specific items (used to price an order).
 */
async function eligible(tx: Tx, opts: { q?: string; ids?: string[]; limit?: number; offset?: number } = {}) {
  const like = opts.q ? `%${opts.q.replace(/[\\%_]/g, (m) => '\\' + m)}%` : null
  const ids = opts.ids ?? null
  return tx`
    select i.id, i.stock_code, i.description, i.retail_per_pack, i.pack_size,
           greatest(0, floor((coalesce(s.on_hand_units, 0) - coalesce(r.reserved, 0)) / i.pack_size))::int as packs_available,
           extract(epoch from ph.updated_at)::bigint as photo_v,
           count(*) over() as total
      from items i
      left join item_photos ph on ph.item_id = i.id
      join shop_settings ss on ss.tenant_id = i.tenant_id
      left join stock_levels s on s.item_id = i.id
      left join lateral (
        select sum(l.qty_packs * i2.pack_size) as reserved
          from online_order_lines l
          join online_orders o on o.id = l.order_id
          join items i2 on i2.id = l.item_id
         where l.item_id = i.id and o.status in ('placed', 'ready') and o.hold_until > now()
      ) r on true
     where ss.enabled and i.sell_online and i.status = 'active'
       and i.schedule is not null and i.schedule <= ss.max_schedule and i.retail_per_pack > 0
       and (${like}::text is null or i.description ilike ${like} escape '\\')
       and (${ids}::uuid[] is null or i.id = any(${ids}::uuid[]))
     order by i.description, i.id
     limit ${opts.limit ?? 1000} offset ${opts.offset ?? 0}`
}

export async function listProducts(tx: Tx, opts: { q?: string; page?: number }) {
  const q = (opts.q ?? '').trim().slice(0, 60) || undefined
  const page = Math.max(1, Math.floor(opts.page ?? 1) || 1)
  const rows = await eligible(tx, { q, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })
  const total = rows.length ? num(rows[0].total) : 0
  return {
    q, page, total, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
    products: rows.map((r): ProductRow => ({ id: r.id, description: r.description, price: num(r.retail_per_pack), packsAvailable: r.packs_available, photo: r.photo_v === null ? null : num(r.photo_v) })),
  }
}

// ---------------------------------------------------------------- placing an order

export interface OrderInput { name: string; phone: string; note?: string; lines: { itemId: string; qty: number }[] }

export function cleanPhone(raw: string): string {
  const p = raw.replace(/[\s().-]/g, '')
  if (!/^\+?\d{7,15}$/.test(p)) throw new DomainError('Enter a phone number we can reach you on, for example 71234567.')
  return p
}

const cleanText = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const phoneHash = (phone: string) => createHmac('sha256', dataKey()).update(phone).digest('base64url')
const round2 = (n: number) => Math.round(n * 100) / 100

export async function placeOrder(tx: Tx, input: OrderInput) {
  const settings = await getShopSettings(tx)
  if (!settings.enabled) throw new DomainError('The online shop is not open.', 'not_found', 404)

  const name = cleanText(input.name ?? '')
  if (name.length < 2 || name.length > 80) throw new DomainError('Enter your name.')
  const phone = cleanPhone(input.phone ?? '')
  const note = cleanText(input.note ?? '')
  if (note.length > 300) throw new DomainError('Keep the note to 300 characters or fewer.')

  const wanted = new Map<string, number>()
  for (const l of input.lines ?? []) {
    if (!Number.isInteger(l.qty) || l.qty < 1) throw new DomainError('Quantities must be whole packs of 1 or more.')
    wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + l.qty)
  }
  if (!wanted.size) throw new DomainError('Your basket is empty.')
  if (wanted.size > MAX_LINES) throw new DomainError(`An order can hold up to ${MAX_LINES} different items.`)
  const ids = [...wanted.keys()]
  if (ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw new DomainError('One of the items in your basket is not available. Please refresh the shop and try again.')

  // Lock the items so two customers ordering the last pack at once cannot both get it.
  await tx`select id from items where id = any(${ids}::uuid[]) order by id for update`
  const rows = await eligible(tx, { ids })
  const byId = new Map(rows.map((r) => [r.id as string, r]))
  const lines = ids.map((id) => {
    const r = byId.get(id)
    const qty = wanted.get(id)!
    if (!r) throw new DomainError('One of the items in your basket is no longer sold online. Please refresh the shop and try again.')
    if (qty > MAX_PACKS_PER_LINE) throw new DomainError(`You can reserve up to ${MAX_PACKS_PER_LINE} packs of one item online. Ask in store for more.`)
    if (qty > r.packs_available) {
      throw new DomainError(r.packs_available ? `Only ${r.packs_available} of ${r.description} left. Lower the quantity and try again.` : `${r.description} has just sold out. Remove it and try again.`)
    }
    return { r, qty }
  })

  const hash = phoneHash(phone)
  const [{ n }] = await tx`select count(*)::int as n from online_orders where phone_hash = ${hash} and status in ('placed','ready') and hold_until > now()`
  if (n >= settings.maxOpenPerPhone) throw new DomainError(`You already have ${n} open orders. Collect or cancel one before placing another, or call the pharmacy.`, 'too_many', 429)

  const total = round2(lines.reduce((a, l) => a + l.qty * num(l.r.retail_per_pack), 0))
  const orderNo = await nextNumber(tx, 'online_order')
  const token = randomBytes(18).toString('base64url')
  const [o] = await tx`
    insert into online_orders (tenant_id, order_no, token, customer_name, phone, phone_hash, note, total, hold_until)
    values (current_setting('app.tenant_id')::uuid, ${orderNo}, ${token}, ${seal(name)}, ${seal(phone)}, ${hash}, ${note}, ${total},
            now() + make_interval(hours => ${settings.holdHours}))
    returning id, hold_until`
  for (const { r, qty } of lines) {
    await tx`insert into online_order_lines (tenant_id, order_id, item_id, stock_code, description, qty_packs, price_per_pack)
             values (current_setting('app.tenant_id')::uuid, ${o.id}, ${r.id}, ${r.stock_code}, ${r.description}, ${qty}, ${num(r.retail_per_pack)})`
  }
  return { id: o.id as string, orderNo, token, total, holdUntil: o.hold_until as Date }
}

export type OrderStatus = 'placed' | 'ready' | 'collected' | 'cancelled'
export type DisplayStatus = OrderStatus | 'expired'

export interface CustomerOrder {
  orderNo: number
  status: DisplayStatus
  firstName: string
  total: number
  holdUntil: Date
  lines: { description: string; qty: number; price: number }[]
}

/** What the customer sees on their order link: no phone number, no other customers. */
export async function orderForCustomer(tx: Tx, token: string): Promise<CustomerOrder | null> {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return null
  const [o] = await tx`select *, hold_until < now() as lapsed from online_orders where token = ${token}`
  if (!o) return null
  const lines = await tx`select description, qty_packs, price_per_pack from online_order_lines where order_id = ${o.id} order by description`
  const status: DisplayStatus = (o.status === 'placed' || o.status === 'ready') && o.lapsed ? 'expired' : o.status
  return {
    orderNo: o.order_no, status, firstName: open(o.customer_name).split(' ')[0], total: num(o.total), holdUntil: o.hold_until,
    lines: lines.map((l) => ({ description: l.description, qty: l.qty_packs, price: num(l.price_per_pack) })),
  }
}

// ---------------------------------------------------------------- staff

export interface StaffOrder {
  id: string
  orderNo: number
  status: DisplayStatus
  customerName: string
  phone: string
  note: string
  total: number
  placedAt: Date
  holdUntil: Date
  readyAt: Date | null
  closedAt: Date | null
  handledBy: string | null
  lines: { itemId: string; stockCode: string; description: string; qty: number; price: number; bins: string[]; onHandPacks: number }[]
}

async function staffOrders(tx: Tx, where: ReturnType<Tx>, limit: number): Promise<StaffOrder[]> {
  const orders = await tx`
    select o.*, o.hold_until < now() as lapsed, u.name as handled_name
      from online_orders o left join users u on u.id = o.handled_by
     where ${where} order by o.order_no desc limit ${limit}`
  if (!orders.length) return []
  const lines = await tx`
    select l.*, i.pack_size, coalesce(s.on_hand_units, 0) as on_hand,
           coalesce((select array_agg(b.name order by ib.position) from item_bins ib join bins b on b.id = ib.bin_id where ib.item_id = l.item_id), '{}') as bins
      from online_order_lines l join items i on i.id = l.item_id left join stock_levels s on s.item_id = l.item_id
     where l.order_id = any(${orders.map((o) => o.id)}::uuid[]) order by l.description`
  return orders.map((o) => ({
    id: o.id, orderNo: o.order_no,
    status: ((o.status === 'placed' || o.status === 'ready') && o.lapsed ? 'expired' : o.status) as DisplayStatus,
    customerName: open(o.customer_name), phone: open(o.phone), note: o.note, total: num(o.total),
    placedAt: o.placed_at, holdUntil: o.hold_until, readyAt: o.ready_at, closedAt: o.closed_at, handledBy: o.handled_name ?? null,
    lines: lines.filter((l) => l.order_id === o.id).map((l) => ({
      itemId: l.item_id, stockCode: l.stock_code, description: l.description, qty: l.qty_packs, price: num(l.price_per_pack),
      bins: l.bins, onHandPacks: Math.floor(num(l.on_hand) / l.pack_size),
    })),
  }))
}

/** Orders waiting for staff (placed, ready or lapsed), oldest number last; or the latest finished ones. */
export function listOrders(tx: Tx, which: 'open' | 'closed'): Promise<StaffOrder[]> {
  return which === 'open'
    ? staffOrders(tx, tx`o.status in ('placed','ready')`, 200)
    : staffOrders(tx, tx`o.status in ('collected','cancelled')`, 100)
}

export async function getOrder(tx: Tx, id: string): Promise<StaffOrder | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  return (await staffOrders(tx, tx`o.id = ${id}`, 1))[0] ?? null
}

const moves: Record<OrderStatus, OrderStatus[]> = {
  placed: ['ready', 'collected', 'cancelled'],
  ready: ['collected', 'cancelled'],
  collected: [],
  cancelled: [],
}

/** Staff move an order along. A lapsed hold can be cancelled or handed over, but not marked ready again. */
export async function setOrderStatus(tx: Tx, id: string, to: OrderStatus, userId: string) {
  const [o] = await tx`select id, order_no, status, hold_until < now() as lapsed from online_orders where id = ${id} for update`
  if (!o) throw new DomainError('unknown order', 'not_found', 404)
  if (!moves[o.status as OrderStatus].includes(to)) throw new DomainError(`Order W${o.order_no} is already ${o.status}.`)
  if (to === 'ready' && o.lapsed) throw new DomainError(`The hold on W${o.order_no} has run out and its packs may have been sold. Cancel it, or ask the customer to order again.`)
  if (to === 'ready') {
    const [{ h }] = await tx`select hold_hours as h from shop_settings`
    await tx`update online_orders set status = 'ready', ready_at = now(), hold_until = now() + make_interval(hours => ${h}), handled_by = ${userId} where id = ${id}`
  } else {
    await tx`update online_orders set status = ${to}, closed_at = now(), handled_by = ${userId} where id = ${id}`
  }
  await audit(tx, userId, `shop_order_${to}`, 'online_order', id, { orderNo: o.order_no })
}

// ---------------------------------------------------------------- publishing items

/** Items that could be published now: active, priced, and within the schedule limit, but not yet online. */
export async function publishableCount(tx: Tx): Promise<number> {
  const [r] = await tx`
    select count(*)::int as n from items i, shop_settings ss
     where i.status = 'active' and i.schedule is not null and i.schedule <= ss.max_schedule and i.retail_per_pack > 0 and not i.sell_online`
  return r?.n ?? 0
}

export async function publishAllEligible(tx: Tx, userId: string): Promise<number> {
  await getShopSettings(tx)
  const rows = await tx`
    update items i set sell_online = true, updated_at = now() from shop_settings ss
     where i.tenant_id = ss.tenant_id and i.status = 'active' and i.schedule is not null and i.schedule <= ss.max_schedule
       and i.retail_per_pack > 0 and not i.sell_online returning i.id`
  await audit(tx, userId, 'shop_publish_all', 'shop', null, { items: rows.length })
  return rows.length
}

export async function setSellOnline(tx: Tx, itemId: string, on: boolean, userId: string) {
  const [i] = await tx`select id, stock_code, schedule, status, retail_per_pack, sell_online from items where id = ${itemId} for update`
  if (!i) throw new DomainError('unknown item', 'not_found', 404)
  if (on) {
    const s = await getShopSettings(tx)
    if (i.schedule === null) throw new DomainError('Set the drug schedule on this item before selling it online. Items with no schedule are never sold online.')
    if (i.schedule > s.maxSchedule) throw new DomainError(`This item is schedule ${i.schedule}; the online shop only sells schedule ${s.maxSchedule} and below.`)
    if (i.status !== 'active') throw new DomainError('Only active items can be sold online.')
    if (num(i.retail_per_pack) <= 0) throw new DomainError('Set a price before selling this item online.')
  }
  if (i.sell_online === on) return
  await tx`update items set sell_online = ${on}, updated_at = now() where id = ${itemId}`
  await audit(tx, userId, on ? 'shop_item_published' : 'shop_item_unpublished', 'item', itemId, { stockCode: i.stock_code })
}


// ---------------------------------------------------------------- photos

export const MAX_PHOTO_BYTES = 400_000

/** Staff photo: a JPEG data URL made by the browser. Anything that is not a plausible JPEG is refused. */
export async function setItemPhoto(tx: Tx, itemId: string, dataUrl: string, userId: string) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl)
  if (!m) throw new DomainError('Choose a photo (JPEG or a camera picture).')
  const buf = Buffer.from(m[1], 'base64')
  if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new DomainError('That file is not a usable photo.')
  if (buf.length > MAX_PHOTO_BYTES) throw new DomainError('That photo is too big. Take it again or pick a smaller one.')
  const [i] = await tx`select id, stock_code, tenant_id from items where id = ${itemId}`
  if (!i) throw new DomainError('unknown item', 'not_found', 404)
  await tx`insert into item_photos (item_id, tenant_id, data) values (${itemId}, ${i.tenant_id}, ${buf})
           on conflict (item_id) do update set data = excluded.data, updated_at = now()`
  await audit(tx, userId, 'shop_photo_set', 'item', itemId, { stockCode: i.stock_code, bytes: buf.length })
}

export async function removeItemPhoto(tx: Tx, itemId: string, userId: string) {
  const r = await tx`delete from item_photos where item_id = ${itemId} returning item_id`
  if (r.length) await audit(tx, userId, 'shop_photo_removed', 'item', itemId, {})
}

export async function hasItemPhoto(tx: Tx, itemId: string): Promise<boolean> {
  return (await tx`select 1 from item_photos where item_id = ${itemId}`).length > 0
}

/** The photo of an item the shop is currently showing, or null (also for hidden items). */
export async function shopPhoto(tx: Tx, itemId: string): Promise<Buffer | null> {
  const [row] = await eligible(tx, { ids: [itemId], limit: 1 })
  if (!row) return null
  const [p] = await tx`select data from item_photos where item_id = ${itemId}`
  return p ? Buffer.from(p.data) : null
}
