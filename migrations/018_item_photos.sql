-- One small JPEG per item for the online shop. Staff upload it (resized in the browser); the shop shows it
-- only for items that are published and eligible, so a photo never makes an item visible by itself.
create table item_photos (
  item_id uuid primary key references items(id) on delete cascade,
  tenant_id uuid not null references tenants(id),
  content_type text not null default 'image/jpeg' check (content_type = 'image/jpeg'),
  data bytea not null check (octet_length(data) between 100 and 400000),
  updated_at timestamptz not null default now()
);
alter table item_photos enable row level security;
alter table item_photos force row level security;
create policy tenant_isolation on item_photos
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
