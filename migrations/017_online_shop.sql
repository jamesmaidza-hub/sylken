-- Online shop: reserve and collect. Customers reserve packs from the shop's website and pay in store.
-- Nothing leaves stock until the till sells it; open orders only hold packs back from the website.
-- Only items a manager has published, and whose drug schedule is within the shop's online limit,
-- can ever be ordered: the website checks it and a trigger here refuses anything else.

alter table items
  add column sell_online boolean not null default false;

create table shop_settings (
  tenant_id        uuid primary key references tenants(id) on delete cascade,
  enabled          boolean not null default false,          -- the website is off until a manager turns it on
  max_schedule     smallint not null default 0 check (max_schedule between 0 and 9),
  hold_hours       integer not null default 24 check (hold_hours between 1 and 168),
  max_open_per_phone smallint not null default 3 check (max_open_per_phone between 1 and 20),
  collection_note  text not null default '' check (length(collection_note) <= 300),
  updated_at       timestamptz not null default now()
);

create table online_orders (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id) on delete cascade,
  order_no      integer not null,
  token         text not null unique,                       -- the customer's private link to their order
  status        text not null default 'placed' check (status in ('placed','ready','collected','cancelled')),
  customer_name text not null,                              -- sealed (encrypted) by the app
  phone         text not null,                              -- sealed (encrypted) by the app
  phone_hash    text not null,                              -- keyed hash, only to count one number's open orders
  note          text not null default '' check (length(note) <= 300),
  total         numeric(12,2) not null check (total >= 0),  -- incl VAT, at the prices when it was placed
  hold_until    timestamptz not null,
  placed_at     timestamptz not null default now(),
  ready_at      timestamptz,
  closed_at     timestamptz,
  handled_by    uuid references users(id),
  unique (tenant_id, order_no)
);
create index online_orders_open on online_orders (tenant_id, status, hold_until);
create index online_orders_phone on online_orders (tenant_id, phone_hash) where status in ('placed','ready');

create table online_order_lines (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null references tenants(id) on delete cascade,
  order_id       uuid not null references online_orders(id) on delete cascade,
  item_id        uuid not null references items(id),
  stock_code     text not null,
  description    text not null,
  qty_packs      integer not null check (qty_packs between 1 and 50),
  price_per_pack numeric(14,2) not null check (price_per_pack > 0),
  unique (order_id, item_id)
);
create index online_order_lines_item on online_order_lines (item_id);

do $$
declare t text;
begin
  foreach t in array array['shop_settings','online_orders','online_order_lines']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

-- A line can only be added for a published, active item within the shop's schedule limit, and lines never change.
create function online_line_guard() returns trigger language plpgsql as $$
declare i items%rowtype; s shop_settings%rowtype;
begin
  if tg_op <> 'INSERT' then
    if tg_op = 'DELETE' and current_setting('sylken.purge', true) = 'on' then return old; end if;
    raise exception 'online order lines are a record of what was ordered and are never changed';
  end if;
  select * into i from items where id = new.item_id;
  select * into s from shop_settings where tenant_id = new.tenant_id;
  if not found or not s.enabled then raise exception 'the online shop is switched off'; end if;
  if not i.sell_online or i.status <> 'active' or i.schedule is null or i.schedule > s.max_schedule then
    raise exception 'item % cannot be sold online', i.stock_code;
  end if;
  return new;
end $$;
create trigger online_order_lines_guard before insert or update or delete on online_order_lines
  for each row execute function online_line_guard();
