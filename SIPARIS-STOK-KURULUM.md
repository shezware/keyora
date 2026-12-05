# KEYORA sipariş, stok ve yönetim paneli kurulumu

Bu sürüm şunları ekler:

- **Sipariş kaydı:** Her ödeme bağlantısı Supabase'de bir sipariş olarak saklanır. Giriş yapmış üyenin siparişi hesabına bağlanır.
- **Otomatik ödeme onayı:** Shopier `order.created` webhook'u gelince sipariş "Ödendi" olur ve stok kalıcı olarak düşer.
- **Stok:** Satılabilir adet sitede gösterilir. Ödeme bağlantısı oluşturulurken stok veritabanında ayrılır. Ödenmeyen siparişin stoğu 2 saat sonra serbest kalır.
- **Kargo takibi:** Yönetim panelinden kargo firması ve takip numarası girilir. Bilgi Shopier siparişine de yazılır. Müşteri bunu Hesabım › Siparişlerim'de görür. Shopier panelinden kargoya verilen siparişler de `order.fulfilled` webhook'uyla siteye yansır.
- **Yönetim paneli (`/admin`):** Siparişler, stok, iletişim mesajları, bülten aboneleri ve kurulum düğmeleri burada.
- **İletişim formu ve bülten:** Formlar artık gerçekten kaydediyor. Bülten için açık onay kutusu zorunlu.

Supabase sunucu anahtarı eklenmezse site eskisi gibi çalışır: stok sınırı, sipariş kaydı ve formlar devre dışı kalır, ödeme yine Shopier'den alınır.

## 1. Veritabanı (bir kez)

1. Supabase → SQL Editor'ü aç.
2. `supabase/migrations/20261206_orders_inventory.sql` dosyasının tamamını yapıştırıp çalıştır. (`20261103_members.sql` daha önce çalıştırılmış olmalı.)
3. Table Editor'de `inventory`, `orders`, `contact_messages` ve `newsletter_subscribers` tabloları görünmeli. Her ürün başlangıçta **10 adet** stokla gelir; gerçek stoğu panelden gir.

## 2. Vercel ortam değişkenleri

Vercel → Settings → Environment Variables (Production):

| Değişken | Nereden | Not |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API Keys → `service_role` (veya yeni `sb_secret_…` anahtarı; o zaman adı `SUPABASE_SECRET_KEY`) | **Yalnızca sunucu.** Asla `VITE_` ile başlayan bir değişkene, koda veya sohbete koyma. |
| `KEYORA_ADMIN_TOKEN` | Zaten var. Yoksa en az 32 karakterlik rastgele bir değer üret. | Yönetim paneline giriş anahtarı. |
| `CRON_SECRET` | En az 32 karakterlik rastgele bir değer üret. | Vercel'in gece çalışan görevi bu anahtarla gelir. |
| `SHOPIER_WEBHOOK_TOKEN` | 4. adımda panel gösterecek. | Birden fazla anahtar varsa virgülle ayır. |

Mevcut `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SHOPIER_PAT`, `KEYORA_SITE_URL` aynen kalır. `SHOPIER_PAT` için Shopier'de sipariş okuma/güncelleme, ürün silme ve webhook yönetimi izinleri de açık olmalı.

Değişkenleri ekledikten sonra **yeniden deploy** et.

## 3. Yönetim paneline giriş

`https://keyora-eight.vercel.app/admin` adresini aç ve `KEYORA_ADMIN_TOKEN` değerini gir. Anahtar yalnızca o tarayıcı sekmesinde tutulur; sekme kapanınca silinir. 10 hatalı denemeden sonra o IP 15 dakika bekletilir.

## 4. Shopier webhook'u (bir kez)

1. Panelde **Kurulum → Webhook'ları kur** düğmesine bas. `order.created` ve `order.fulfilled` olayları `…/api/shopier/webhook` adresine kaydedilir.
2. Ekranda gösterilen anahtar(lar)ı `SHOPIER_WEBHOOK_TOKEN` değişkenine ekle (birden fazlaysa virgülle). Bu anahtarlar bir daha gösterilmez.
3. Yeniden deploy et.

Shopier anahtar döndürmezse Shopier panelindeki webhook ayarından anahtarı al. Webhook ayarlanamazsa da sistem çalışır: panelde **Shopier ile eşitle** son 14 günün siparişlerini işler; Vercel her gece 03:15'te (UTC) son 3 günü otomatik eşitler ve süresi dolan siparişleri kapatır.

## 5. Uçtan uca deneme

1. Siteye üye olarak giriş yap, düşük tutarlı bir ürünü sepete ekle ve Shopier ile öde.
2. Panelde **Siparişler → Ödeme bekleyenler** altında sipariş görünmeli; **Stok** sekmesinde o ürünün "Ayrılan" sütunu artmalı.
3. Ödemeyi tamamla. Birkaç saniye içinde sipariş **Ödenenler**'e geçmeli. Geçmezse **Shopier ile eşitle**'ye bas; o da işlemezse webhook anahtarını kontrol et.
4. Kargo firması ve takip numarası girip **Kargoya verildi**'ye bas. Hesabım › Siparişlerim'de takip numarası görünmeli.
5. Gerekirse siparişi Shopier panelinden iade et ve sitede **Siparişi iptal et** ile stoğu geri ekle.

## Sınırlar

- Shopier webhook biçimi Shopier'in herkese açık olmayan geliştirici belgelerine göre değil, açık kaynak bir Shopier SDK'sının (`@nopeion/shopier`) koduna göre uygulandı: `Shopier-Signature` başlığında ham gövdenin HMAC-SHA256 imzası. Bildirim yalnızca tetikleyici olarak kullanılır; sipariş her seferinde Shopier API'sinden (`GET /orders/{id}`) yeniden okunur. İlk gerçek ödemede 5. adımı mutlaka uygula.
- Kargo firmasıyla doğrudan (anlaşmalı kargo API'si) entegrasyon yok; takip numarası panelden veya Shopier'den gelir.
- Para iadesi otomatik değil; Shopier panelinden yapılır. Sitedeki iptal yalnızca stoğu ve sipariş durumunu günceller.
- Bülten listesine e-posta gönderimi yapılmaz; aboneler CSV olarak indirilip bir e-posta servisine aktarılır. Ticari ileti göndermeden önce İYS kaydı ve abonelikten çıkış yöntemi gerekir.
- Mesafeli satış sözleşmesi, ön bilgilendirme formu ve KVKK aydınlatma metni satıcının unvan, adres ve iletişim bilgilerini gerektirir; bunlar bu sürümde eklenmedi.

## Kontroller

- `npm test` — ödeme, webhook, yönetim API'si, formlar ve stok uç noktası (18 test)
- `npm run qa:static` ve `npm run build`
- `supabase/tests/orders_inventory.test.sql` — stok ayırma, çift bildirim, süre dolumu, geç ödeme, iptal ve erişim kuralları. Supabase rollerini taklit eden yerel bir PostgreSQL 16 üzerinde iki migration'dan sonra çalıştırıldı ve geçti. Canlı Supabase projesinde çalıştırılmadı.
