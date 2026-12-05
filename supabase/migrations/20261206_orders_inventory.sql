-- KEYORA: sipariş kaydı, stok, iletişim mesajları ve bülten aboneleri.
-- 20261103_members.sql dosyasından SONRA bir kez çalıştırılır.
-- Bütün yazma işlemleri yalnızca sunucudaki service_role anahtarıyla yapılır.
-- Üyeler sadece kendi siparişlerini okuyabilir; diğer tablolar tarayıcıya kapalıdır.
begin;

-- STOK -----------------------------------------------------------------------
create table public.inventory (
  product_id text primary key check (product_id ~ '^[a-z][0-9]{1,2}$'),
  stock integer not null default 0 check (stock >= 0 and stock <= 100000),
  reserved integer not null default 0 check (reserved >= 0),
  updated_at timestamptz not null default now()
);

-- Başlangıç stoğu: her ürün için 10 adet. Gerçek stok yönetim panelinden girilmelidir.
insert into public.inventory (product_id, stock) values
  ('k1', 10), ('k2', 10), ('k3', 10), ('k4', 10), ('k5', 10),
  ('m1', 10), ('m2', 10), ('m3', 10), ('m4', 10),
  ('p1', 10), ('p2', 10), ('p3', 10),
  ('h1', 10), ('h2', 10), ('h3', 10),
  ('w1', 10), ('w2', 10), ('w3', 10);

-- SİPARİŞLER -----------------------------------------------------------------
-- Tutarlar kuruş cinsindendir (₺3.499 = 349900).
create table public.orders (
  id text primary key check (id ~ '^KR-[0-9a-f-]{36}$'),
  user_id uuid references auth.users(id) on delete set null,
  status text not null default 'payment_pending'
    check (status in ('payment_pending', 'paid', 'preparing', 'shipped', 'delivered', 'cancelled', 'expired')),
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 50),
  subtotal integer not null check (subtotal >= 0),
  shipping integer not null check (shipping >= 0),
  total integer not null check (total > 0),
  currency text not null default 'TRY' check (currency = 'TRY'),
  -- true iken inventory.reserved bu siparişin adetlerini tutuyor demektir.
  reserved boolean not null default true,
  shopier_product_id text unique,
  shopier_order_id text unique,
  payment_url text,
  paid_total integer,
  shipping_company text check (char_length(shipping_company) <= 40),
  tracking_number text check (char_length(tracking_number) <= 80),
  tracking_url text check (char_length(tracking_url) <= 500),
  stock_conflict boolean not null default false,
  admin_note text check (char_length(admin_note) <= 1000),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paid_at timestamptz,
  shipped_at timestamptz
);
create index orders_user_created_idx on public.orders (user_id, created_at desc);
create index orders_status_created_idx on public.orders (status, created_at desc);
create index orders_pending_expiry_idx on public.orders (expires_at) where status = 'payment_pending';

-- İLETİŞİM VE BÜLTEN -----------------------------------------------------------
create table public.contact_messages (
  id bigint generated always as identity primary key,
  name text not null check (char_length(name) between 2 and 80),
  email text not null check (char_length(email) between 5 and 254),
  message text not null check (char_length(message) between 10 and 2000),
  handled boolean not null default false,
  created_at timestamptz not null default now()
);
create index contact_messages_created_idx on public.contact_messages (created_at desc);

create table public.newsletter_subscribers (
  email text primary key check (email = lower(email) and char_length(email) between 5 and 254),
  consent_text text not null check (char_length(consent_text) <= 500),
  created_at timestamptz not null default now()
);

-- ERİŞİM ---------------------------------------------------------------------
alter table public.inventory enable row level security;
alter table public.orders enable row level security;
alter table public.contact_messages enable row level security;
alter table public.newsletter_subscribers enable row level security;
revoke all on public.inventory, public.orders, public.contact_messages, public.newsletter_subscribers from anon, authenticated;

-- Üye yalnızca kendi siparişinin müşteri tarafından görülebilecek alanlarını okur.
grant select (id, user_id, status, items, subtotal, shipping, total, currency, payment_url, shipping_company,
  tracking_number, tracking_url, expires_at, created_at, paid_at, shipped_at) on public.orders to authenticated;
create policy "Members read only their own orders" on public.orders
  for select to authenticated using ((select auth.uid()) = user_id);

-- YARDIMCI FONKSİYONLAR ------------------------------------------------------------
-- Bir siparişteki adetleri ürün bazında toplar (aynı ürünün farklı renkleri tek stoktan düşer).
create function public.keyora_order_qty(p_items jsonb)
returns table (product_id text, qty integer)
language sql immutable set search_path = '' as $$
  select e ->> 'id', sum((e ->> 'qty')::integer)::integer
  from jsonb_array_elements(p_items) as e
  group by e ->> 'id';
$$;

-- Ödeme süresi dolan siparişlerin ayrılmış stoğunu serbest bırakır.
-- Shopier'deki ödeme ilanlarının kapatılabilmesi için ilan kimliklerini döndürür.
create function public.keyora_release_expired()
returns table (order_id text, shopier_product_id text)
language sql security definer set search_path = '' as $$
  with expired as (
    update public.orders
       set status = 'expired', reserved = false, updated_at = now()
     where status = 'payment_pending' and expires_at < now()
    returning id, items, shopier_product_id
  ), released as (
    update public.inventory as i
       set reserved = greatest(i.reserved - q.qty, 0), updated_at = now()
      from (select x.product_id, sum(x.qty)::integer as qty
              from expired cross join lateral public.keyora_order_qty(expired.items) as x
             group by x.product_id) as q
     where i.product_id = q.product_id
    returning 1
  )
  select expired.id, expired.shopier_product_id from expired;
$$;

-- Stoğu ayırıp siparişi oluşturur. Aynı sipariş numarasıyla tekrar çağrılırsa mevcut durumu döndürür.
create function public.keyora_reserve_order(
  p_id text, p_user uuid, p_items jsonb, p_subtotal integer, p_shipping integer, p_total integer, p_expires timestamptz
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  existing public.orders%rowtype;
  line record;
begin
  perform public.keyora_release_expired();
  select * into existing from public.orders where id = p_id;
  if found then
    return jsonb_build_object('existing', true, 'status', existing.status, 'paymentUrl', existing.payment_url);
  end if;
  -- Ürünleri hep aynı sırayla kilitlemek eşzamanlı siparişlerde kilitlenmeyi önler.
  for line in select * from public.keyora_order_qty(p_items) order by product_id loop
    if line.qty is null or line.qty < 1 then
      raise exception 'invalid_quantity' using errcode = 'P0001';
    end if;
    update public.inventory
       set reserved = reserved + line.qty, updated_at = now()
     where product_id = line.product_id and stock - reserved >= line.qty;
    if not found then
      raise exception 'out_of_stock:%', line.product_id using errcode = 'P0001';
    end if;
  end loop;
  insert into public.orders (id, user_id, items, subtotal, shipping, total, expires_at)
  values (p_id, p_user, p_items, p_subtotal, p_shipping, p_total, p_expires);
  return jsonb_build_object('existing', false, 'status', 'payment_pending');
end;
$$;

-- Shopier'den gelen ödemeyi siparişe işler: stoğu kalıcı olarak düşer. Tekrar çağrılması güvenlidir.
create function public.keyora_mark_paid(p_shopier_product_id text, p_shopier_order_id text, p_paid_total integer)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  o public.orders%rowtype;
  line record;
  conflict boolean := false;
  short boolean;
  note text := null;
begin
  select * into o from public.orders where shopier_product_id = p_shopier_product_id for update;
  if not found then
    return jsonb_build_object('result', 'unknown_listing');
  end if;
  if o.shopier_order_id = p_shopier_order_id or o.status in ('paid', 'preparing', 'shipped', 'delivered') then
    return jsonb_build_object('result', 'already_recorded', 'orderId', o.id);
  end if;
  for line in select * from public.keyora_order_qty(o.items) order by product_id loop
    if o.reserved then
      update public.inventory
         set stock = greatest(stock - line.qty, 0), reserved = greatest(reserved - line.qty, 0), updated_at = now()
       where product_id = line.product_id;
    else
      -- Süresi dolmuş veya iptal edilmiş bir siparişin ödemesi geldi: stok yetmiyorsa işaretle.
      select stock - reserved < line.qty into short
        from public.inventory where product_id = line.product_id for update;
      if coalesce(short, true) then conflict := true; end if;
      update public.inventory
         set stock = greatest(stock - line.qty, 0), updated_at = now()
       where product_id = line.product_id;
    end if;
  end loop;
  if o.status in ('expired', 'cancelled') then
    note := 'Ödeme, sipariş ' || case when o.status = 'expired' then 'süresi dolduktan' else 'iptal edildikten' end
      || ' sonra geldi. Stoğu ve gönderimi kontrol et.';
  end if;
  if p_paid_total is not null and p_paid_total <> o.total then
    note := concat_ws(' ', note, 'Ödenen tutar (' || p_paid_total || ' kuruş) sipariş tutarından farklı.');
  end if;
  update public.orders
     set status = 'paid', reserved = false, shopier_order_id = p_shopier_order_id, paid_total = p_paid_total,
         paid_at = now(), updated_at = now(), stock_conflict = conflict or stock_conflict,
         admin_note = coalesce(note, admin_note)
   where id = o.id;
  return jsonb_build_object('result', 'paid', 'orderId', o.id, 'stockConflict', conflict);
end;
$$;

-- Siparişi iptal eder: ödenmemişse ayrılan stok, ödenmişse satılan stok geri eklenir.
-- Ödeme iadesi Shopier panelinden ayrıca yapılmalıdır.
create function public.keyora_cancel_order(p_id text, p_note text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  o public.orders%rowtype;
  line record;
begin
  select * into o from public.orders where id = p_id for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if o.status in ('shipped', 'delivered') then return jsonb_build_object('result', 'already_shipped'); end if;
  if o.status in ('cancelled', 'expired') then return jsonb_build_object('result', 'already_closed'); end if;
  for line in select * from public.keyora_order_qty(o.items) order by product_id loop
    if o.reserved then
      update public.inventory set reserved = greatest(reserved - line.qty, 0), updated_at = now() where product_id = line.product_id;
    else
      update public.inventory set stock = stock + line.qty, updated_at = now() where product_id = line.product_id;
    end if;
  end loop;
  update public.orders
     set status = 'cancelled', reserved = false, updated_at = now(), admin_note = coalesce(left(p_note, 1000), admin_note)
   where id = o.id;
  return jsonb_build_object('result', 'cancelled', 'wasPaid', not o.reserved and o.status <> 'payment_pending');
end;
$$;

revoke all on function public.keyora_order_qty(jsonb) from public, anon, authenticated;
revoke all on function public.keyora_release_expired() from public, anon, authenticated;
revoke all on function public.keyora_reserve_order(text, uuid, jsonb, integer, integer, integer, timestamptz) from public, anon, authenticated;
revoke all on function public.keyora_mark_paid(text, text, integer) from public, anon, authenticated;
revoke all on function public.keyora_cancel_order(text, text) from public, anon, authenticated;
grant execute on function public.keyora_order_qty(jsonb) to service_role;
grant execute on function public.keyora_release_expired() to service_role;
grant execute on function public.keyora_reserve_order(text, uuid, jsonb, integer, integer, integer, timestamptz) to service_role;
grant execute on function public.keyora_mark_paid(text, text, integer) to service_role;
grant execute on function public.keyora_cancel_order(text, text) to service_role;
grant select, insert, update, delete on public.inventory, public.orders, public.contact_messages, public.newsletter_subscribers to service_role;

commit;
