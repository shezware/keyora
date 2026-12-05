-- Yerel PostgreSQL üzerinde, Supabase rol/auth taslaklarıyla iki migration'dan sonra çalıştırılır.
-- Her kontrol başarısız olursa hata fırlatır; sonunda 'ORDERS SQL PASS' yazar.
\set ON_ERROR_STOP 1
begin;

create function pg_temp.check(ok boolean, label text) returns void language plpgsql as $$
begin if not coalesce(ok, false) then raise exception 'FAIL: %', label; end if; end $$;

insert into auth.users (id) values ('00000000-0000-0000-0000-000000000001'), ('00000000-0000-0000-0000-000000000002');

-- 1) Stok ayırma
select public.keyora_reserve_order('KR-00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-000000000001',
  '[{"id":"k1","qty":1,"color":"Obsidyen"},{"id":"k1","qty":1,"color":"Grafit"},{"id":"m1","qty":1}]', 709700, 0, 709700, now() + interval '2 hours');
select pg_temp.check((select reserved from public.inventory where product_id = 'k1') = 2, 'aynı ürünün iki rengi tek stoktan ayrılır');
select pg_temp.check((select reserved from public.inventory where product_id = 'm1') = 1, 'mouse ayrıldı');

-- 2) Aynı sipariş tekrar gelirse ikinci kez ayrılmaz
select pg_temp.check((public.keyora_reserve_order('KR-00000000-0000-0000-0000-00000000000a', null,
  '[{"id":"k1","qty":2}]', 1, 0, 1, now() + interval '2 hours') ->> 'existing')::boolean, 'tekrar çağrı mevcut siparişi döndürür');
select pg_temp.check((select reserved from public.inventory where product_id = 'k1') = 2, 'tekrar çağrı stoğu iki kez ayırmaz');

-- 3) Yetersiz stok: hiçbir ürün kısmen ayrılmaz
do $$ begin
  perform public.keyora_reserve_order('KR-00000000-0000-0000-0000-00000000000b', null,
    '[{"id":"h1","qty":1},{"id":"k1","qty":9}]', 1, 0, 1, now() + interval '2 hours');
  raise exception 'FAIL: stok yetmezken sipariş oluştu';
exception when others then
  if sqlerrm not like 'out_of_stock:k1%' then raise; end if;
end $$;
select pg_temp.check((select reserved from public.inventory where product_id = 'h1') = 0, 'başarısız siparişte diğer ürün de ayrılmaz');
select pg_temp.check(not exists (select 1 from public.orders where id = 'KR-00000000-0000-0000-0000-00000000000b'), 'başarısız sipariş kaydedilmez');

-- 4) Ödeme işlenir, stok kalıcı düşer
update public.orders set shopier_product_id = 'SP-A' where id = 'KR-00000000-0000-0000-0000-00000000000a';
select pg_temp.check(public.keyora_mark_paid('SP-A', 'SO-1', 709700) ->> 'result' = 'paid', 'ödeme işlendi');
select pg_temp.check((select stock = 8 and reserved = 0 from public.inventory where product_id = 'k1'), 'k1 stoğu 10dan 8e düştü');
select pg_temp.check((select status = 'paid' and paid_at is not null and not reserved from public.orders where shopier_product_id = 'SP-A'), 'sipariş ödendi durumunda');

-- 5) Aynı bildirim iki kez gelirse stok ikinci kez düşmez
select pg_temp.check(public.keyora_mark_paid('SP-A', 'SO-1', 709700) ->> 'result' = 'already_recorded', 'tekrar bildirim tanınır');
select pg_temp.check((select stock from public.inventory where product_id = 'k1') = 8, 'tekrar bildirim stoğu değiştirmez');
select pg_temp.check(public.keyora_mark_paid('SP-YOK', 'SO-9', 1) ->> 'result' = 'unknown_listing', 'bilinmeyen ilan yok sayılır');

-- 6) Süresi dolan sipariş stoğu serbest bırakır
select public.keyora_reserve_order('KR-00000000-0000-0000-0000-00000000000c', '00000000-0000-0000-0000-000000000002',
  '[{"id":"h1","qty":3}]', 989700, 0, 989700, now() + interval '2 hours');
update public.orders set expires_at = now() - interval '1 minute', shopier_product_id = 'SP-C' where id = 'KR-00000000-0000-0000-0000-00000000000c';
select pg_temp.check((select count(*) from public.keyora_release_expired() where shopier_product_id = 'SP-C') = 1, 'süresi dolan ilan döndürülür');
select pg_temp.check((select reserved from public.inventory where product_id = 'h1') = 0, 'süresi dolan stok serbest');
select pg_temp.check((select status from public.orders where shopier_product_id = 'SP-C') = 'expired', 'sipariş süresi doldu');

-- 7) Süresi dolduktan sonra gelen ödeme yine kaydedilir ve not düşülür
select pg_temp.check(public.keyora_mark_paid('SP-C', 'SO-2', 900000) ->> 'result' = 'paid', 'geç ödeme kaydedildi');
select pg_temp.check((select stock from public.inventory where product_id = 'h1') = 7, 'geç ödeme stoğu düşer');
select pg_temp.check((select admin_note like '%süresi dolduktan%' and admin_note like '%farklı%' from public.orders where shopier_product_id = 'SP-C'), 'geç ödeme ve tutar farkı notu');

-- 8) Ödenmiş sipariş iptal edilince stok geri gelir; kargodaki iptal edilemez
select pg_temp.check(public.keyora_cancel_order('KR-00000000-0000-0000-0000-00000000000c', 'Müşteri vazgeçti') ->> 'result' = 'cancelled', 'iptal edildi');
select pg_temp.check((select stock from public.inventory where product_id = 'h1') = 10, 'iptalde stok geri eklendi');
update public.orders set status = 'shipped' where id = 'KR-00000000-0000-0000-0000-00000000000a';
select pg_temp.check(public.keyora_cancel_order('KR-00000000-0000-0000-0000-00000000000a', null) ->> 'result' = 'already_shipped', 'kargodaki sipariş iptal edilmez');

-- 9) Erişim: üye yalnızca kendi siparişini, yalnızca izinli sütunları görür
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-000000000001';
select pg_temp.check((select count(*) from public.orders) = 1, 'üye yalnızca kendi siparişini görür');
select pg_temp.check((select id from public.orders) = 'KR-00000000-0000-0000-0000-00000000000a', 'doğru sipariş');
do $$ begin
  perform admin_note from public.orders;
  raise exception 'FAIL: yönetici notu üyeye açık';
exception when insufficient_privilege then null; end $$;
do $$ begin
  perform 1 from public.inventory;
  raise exception 'FAIL: stok tablosu üyeye açık';
exception when insufficient_privilege then null; end $$;
do $$ begin
  perform public.keyora_mark_paid('SP-A', 'X', 1);
  raise exception 'FAIL: üye ödeme işleyebiliyor';
exception when insufficient_privilege then null; end $$;
do $$ begin
  update public.orders set status = 'delivered';
  raise exception 'FAIL: üye sipariş değiştirebiliyor';
exception when insufficient_privilege then null; end $$;
reset role;
set local role anon;
do $$ begin
  perform 1 from public.orders;
  raise exception 'FAIL: ziyaretçi siparişleri görebiliyor';
exception when insufficient_privilege then null; end $$;
do $$ begin
  insert into public.newsletter_subscribers (email, consent_text) values ('a@b.co', 'x');
  raise exception 'FAIL: ziyaretçi doğrudan tabloya yazabiliyor';
exception when insufficient_privilege then null; end $$;
reset role;

select 'ORDERS SQL PASS' as result;
rollback;
