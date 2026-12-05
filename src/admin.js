// KEYORA yönetim paneli (/admin). Yönetici anahtarı yalnızca bu sekmenin oturum belleğinde tutulur.
import './admin.css';
import { products } from '../lib/catalog.js';
import { ORDER_STATUS, SHIPPING_COMPANY, escapeHtml as esc, kurusToTry, formatDate, itemSummary, httpsUrl } from './order-labels.js';

const KEY = 'keyora-admin-token';
const ui = { tab: 'orders', status: 'paid', data: {}, loading: false, message: '', error: '', webhook: null, tried: {} };
let rerender = () => {};

const token = () => { try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; } };
const errors = {
  unauthorized: 'Yönetici anahtarı hatalı.', try_later: 'Çok fazla hatalı deneme. 15 dakika sonra tekrar dene.',
  store_not_configured: 'Supabase sunucu anahtarı Vercel’e eklenmemiş. Kurulum rehberine bak.',
  shopier_not_configured: 'SHOPIER_PAT tanımlı değil.', shopier_fulfill_failed: 'Shopier siparişi güncellemedi. Takip numarasını kontrol et ya da “Shopier’de zaten işaretledim” kutusunu seçip tekrar dene.',
  shopier_order_missing: 'Bu siparişin Shopier sipariş numarası yok; önce “Shopier ile eşitle” düğmesini dene.',
  invalid_tracking: 'Kargo firması seç ve geçerli bir takip numarası yaz (4–40 harf/rakam).', invalid_tracking_url: 'Takip bağlantısı https:// ile başlamalı.',
  invalid_transition: 'Bu durum değişikliği yapılamaz.', already_shipped: 'Kargoya verilmiş sipariş iptal edilemez.', already_closed: 'Sipariş zaten kapalı.',
  order_not_paid: 'Ödenmemiş sipariş kargoya verilemez.', invalid_stock: 'Stok 0 ile 100000 arasında tam sayı olmalı.', shopier_api_error: 'Shopier isteği reddetti.',
};

async function api(path, body) {
  const response = await fetch('/api/admin' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) { try { sessionStorage.removeItem(KEY); } catch { /* yoksay */ } }
  if (!response.ok) throw new Error(data.error || 'request_failed');
  return data;
}

async function load() {
  if (!token()) return;
  ui.tried[ui.tab] = true;
  ui.loading = true; ui.error = ''; rerender();
  try {
    if (ui.tab === 'orders') ui.data.orders = (await api('?view=orders&status=' + encodeURIComponent(ui.status))).orders;
    if (ui.tab === 'inventory') ui.data.inventory = (await api('?view=inventory')).inventory;
    if (ui.tab === 'messages') ui.data.messages = (await api('?view=messages')).messages;
    if (ui.tab === 'subscribers') ui.data.subscribers = (await api('?view=subscribers')).subscribers;
  } catch (error) { ui.error = errors[error.message] || 'Veriler alınamadı (' + error.message + ').'; }
  ui.loading = false; rerender();
}

async function run(body, success) {
  ui.error = ''; ui.message = 'İşleniyor…'; rerender();
  try {
    const result = await api('', body);
    ui.message = typeof success === 'function' ? success(result) : success;
    await load();
    return result;
  } catch (error) { ui.message = ''; ui.error = errors[error.message] || 'İşlem tamamlanamadı (' + error.message + ').'; rerender(); }
}

export function initAdmin(onChange) {
  rerender = onChange;
}

const companyOptions = Object.entries(SHIPPING_COMPANY).map(([value, label]) => `<option value="${value}">${esc(label)}</option>`).join('');

function orderMarkup(order, index) {
  const actions = [];
  if (order.status === 'paid') actions.push(`<button type="button" class="btn btn-outline" data-admin="status" data-order="${esc(order.id)}" data-status="preparing">Hazırlanıyor olarak işaretle</button>`);
  if (order.status === 'shipped') actions.push(`<button type="button" class="btn btn-outline" data-admin="status" data-order="${esc(order.id)}" data-status="delivered">Teslim edildi</button>`);
  if (['payment_pending', 'paid', 'preparing'].includes(order.status)) actions.push(`<button type="button" class="text-link danger" data-admin="cancel" data-order="${esc(order.id)}" data-paid="${order.status !== 'payment_pending'}">Siparişi iptal et</button>`);
  const ship = ['paid', 'preparing'].includes(order.status) ? `<form class="admin-ship" id="admin-ship-${index}" data-kind="ship" data-order="${esc(order.id)}"><select name="company" required><option value="">Kargo firması</option>${companyOptions}</select><input name="trackingNumber" required pattern="[A-Za-z0-9-]{4,40}" placeholder="Takip numarası"><input name="trackingUrl" type="url" placeholder="Takip bağlantısı (isteğe bağlı)"><label class="admin-check"><input type="checkbox" name="skipShopier"> Shopier’de zaten işaretledim</label><button type="submit" class="btn btn-primary">Kargoya verildi ↗</button></form>` : '';
  const amountNote = order.paid_total && order.paid_total !== order.total ? `<span class="admin-warn">Ödenen: ${esc(kurusToTry(order.paid_total))}</span>` : '';
  return `<article class="admin-order status-${esc(order.status)}">
    <header><span class="order-status">${esc(ORDER_STATUS[order.status] || order.status)}</span><b>${esc(kurusToTry(order.total))}</b>${amountNote}<span class="muted">${esc(formatDate(order.created_at))}</span></header>
    <p class="admin-items">${esc(itemSummary(order.items))}</p>
    <dl><div><dt>Sipariş no</dt><dd>${esc(order.id)}</dd></div><div><dt>Shopier sipariş</dt><dd>${esc(order.shopier_order_id || '—')}</dd></div><div><dt>Üye</dt><dd>${order.user_id ? 'Üye siparişi' : 'Misafir'}</dd></div>${order.tracking_number ? `<div><dt>Kargo</dt><dd>${esc(SHIPPING_COMPANY[order.shipping_company] || order.shipping_company || '')} · ${esc(order.tracking_number)}${httpsUrl(order.tracking_url) ? ` · <a href="${esc(httpsUrl(order.tracking_url))}" target="_blank" rel="noopener noreferrer">takip ↗</a>` : ''}</dd></div>` : ''}</dl>
    ${order.stock_conflict ? '<p class="admin-warn">Stok yetersizken ödendi: ürünü elinde olup olmadığını kontrol et.</p>' : ''}
    ${order.admin_note ? `<p class="admin-note">${esc(order.admin_note)}</p>` : ''}
    ${ship}<div class="admin-actions">${actions.join('')}</div>
  </article>`;
}

function tabContent() {
  if (ui.tab === 'orders') {
    const filters = [['paid', 'Ödenenler'], ['preparing', 'Hazırlananlar'], ['shipped', 'Kargodakiler'], ['payment_pending', 'Ödeme bekleyenler'], ['all', 'Tümü']];
    const orders = ui.data.orders || [];
    return `<div class="admin-toolbar"><label>Durum <select id="admin-status-filter">${filters.map(([v, l]) => `<option value="${v}" ${ui.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label><button type="button" class="btn btn-outline" data-admin="sync">Shopier ile eşitle</button></div>${orders.length ? orders.map(orderMarkup).join('') : '<p class="muted">Bu durumda sipariş yok.</p>'}`;
  }
  if (ui.tab === 'inventory') {
    const rows = ui.data.inventory || [];
    return `<p class="muted">“Satılabilir” = stok − ödeme bekleyen siparişlerde ayrılan adet. Ödenen siparişler stoktan otomatik düşer.</p><table class="admin-table"><thead><tr><th>Ürün</th><th>Stok</th><th>Ayrılan</th><th>Satılabilir</th></tr></thead><tbody>${rows.map((row, i) => `<tr><td><b>${esc(row.name)}</b> <span class="muted">${esc(row.product_id)}</span></td><td><form id="admin-stock-${i}" data-kind="stock" data-product="${esc(row.product_id)}" class="admin-stock"><input name="stock" type="number" min="0" max="100000" step="1" value="${Number(row.stock)}" aria-label="${esc(row.name)} stok"><button type="submit" class="text-link">Kaydet</button></form></td><td>${Number(row.reserved)}</td><td class="${row.available <= 0 ? 'admin-warn' : ''}">${Number(row.available)}</td></tr>`).join('')}</tbody></table>`;
  }
  if (ui.tab === 'messages') {
    const list = ui.data.messages || [];
    return list.length ? list.map(m => `<article class="admin-message ${m.handled ? 'handled' : ''}"><header><b>${esc(m.name)}</b> <a href="mailto:${esc(m.email)}">${esc(m.email)}</a><span class="muted">${esc(formatDate(m.created_at))}</span></header><p>${esc(m.message)}</p><button type="button" class="text-link" data-admin="handled" data-id="${Number(m.id)}" data-handled="${!m.handled}">${m.handled ? 'Yanıtlanmadı olarak işaretle' : 'Yanıtlandı olarak işaretle'}</button></article>`).join('') : '<p class="muted">Henüz mesaj yok.</p>';
  }
  if (ui.tab === 'subscribers') {
    const list = ui.data.subscribers || [];
    return `<div class="admin-toolbar"><b>${list.length} abone</b>${list.length ? '<button type="button" class="btn btn-outline" data-admin="csv">CSV indir</button>' : ''}</div><table class="admin-table"><tbody>${list.map(s => `<tr><td>${esc(s.email)}</td><td class="muted">${esc(formatDate(s.created_at))}</td></tr>`).join('')}</tbody></table>`;
  }
  const hook = ui.webhook ? `<div class="admin-secret"><p>Webhook adresi: <b>${esc(ui.webhook.url)}</b></p>${ui.webhook.created.length ? `<p>Aşağıdaki anahtar(lar)ı Vercel’de <b>SHOPIER_WEBHOOK_TOKEN</b> değişkenine virgülle ayırarak ekle ve yeniden deploy et. Bu anahtarlar bir daha gösterilmez.</p>${ui.webhook.created.map(c => `<p><code>${esc(c.event)}</code> → <code class="token">${esc(c.token || 'Shopier anahtar döndürmedi: Shopier panelindeki webhook ayarına bak')}</code></p>`).join('')}` : `<p>Webhook’lar zaten kayıtlı: ${esc(ui.webhook.alreadyRegistered.join(', ') || '—')}</p>`}</div>` : '';
  return `<div class="admin-settings"><section><h3>Shopier webhook</h3><p class="muted">Ödeme ve kargo bildirimlerinin otomatik gelmesi için bir kez kurulur.</p><button type="button" class="btn btn-primary" data-admin="webhooks">Webhook’ları kur ↗</button>${hook}</section><section><h3>Eşitleme</h3><p class="muted">Son 14 gündeki Shopier siparişlerini tarar; kaçan ödeme ve kargo bilgilerini işler. Her gece otomatik de çalışır.</p><button type="button" class="btn btn-outline" data-admin="sync">Shopier ile eşitle</button></section><section><h3>Süresi dolan siparişler</h3><p class="muted">2 saat içinde ödenmeyen siparişlerin stoğunu bırakır ve Shopier’deki ödeme ilanlarını kaldırır.</p><button type="button" class="btn btn-outline" data-admin="expire">Şimdi çalıştır</button></section><section><button type="button" class="text-link" data-admin="logout">Panelden çık →</button></section></div>`;
}

export function adminMarkup() {
  if (!token()) {
    return `<main class="admin-page admin-login"><div class="eyebrow">KEYORA / YÖNETİM</div><h1>Yönetim paneli</h1><p class="muted">Vercel’deki KEYORA_ADMIN_TOKEN değerini gir. Anahtar yalnızca bu sekmede saklanır.</p><form id="admin-login" data-kind="login"><label>Yönetici anahtarı<input name="token" type="password" autocomplete="current-password" required minlength="16"></label><button type="submit" class="btn btn-primary">Giriş yap ↗</button></form>${ui.error ? `<p class="admin-error" role="alert">${esc(ui.error)}</p>` : ''}</main>`;
  }
  if (!ui.loading && ui.tab !== 'settings' && !ui.tried[ui.tab]) setTimeout(load, 0);
  const tabs = [['orders', 'Siparişler'], ['inventory', 'Stok'], ['messages', 'Mesajlar'], ['subscribers', 'Bülten'], ['settings', 'Kurulum']];
  return `<main class="admin-page"><div class="eyebrow">KEYORA / YÖNETİM</div><h1>Yönetim paneli</h1><nav class="admin-tabs" aria-label="Yönetim bölümleri">${tabs.map(([key, label]) => `<button type="button" data-admin="tab" data-tab="${key}" ${ui.tab === key ? 'aria-current="page"' : ''}>${label}</button>`).join('')}</nav><p class="admin-status" role="status" aria-live="polite">${ui.loading ? 'Yükleniyor…' : esc(ui.message)}</p>${ui.error ? `<p class="admin-error" role="alert">${esc(ui.error)}</p>` : ''}<section class="admin-body">${tabContent()}</section></main>`;
}

export function adminClick(el) {
  const action = el.dataset.admin;
  if (action === 'tab') { ui.tab = el.dataset.tab; ui.message = ''; ui.webhook = null; if (ui.tab !== 'settings') load(); else rerender(); return; }
  if (action === 'logout') { try { sessionStorage.removeItem(KEY); } catch { /* yoksay */ } ui.data = {}; ui.tried = {}; ui.message = ''; rerender(); return; }
  if (action === 'status') { run({ action: 'status', orderId: el.dataset.order, status: el.dataset.status }, 'Sipariş durumu güncellendi.'); return; }
  if (action === 'cancel') {
    const paid = el.dataset.paid === 'true';
    if (!window.confirm(paid ? 'Ödenmiş sipariş iptal edilecek ve ürünler stoğa geri eklenecek. Para iadesini Shopier panelinden ayrıca yapman gerekir. Devam edilsin mi?' : 'Ödeme bekleyen sipariş iptal edilecek ve ödeme bağlantısı kaldırılacak. Devam edilsin mi?')) return;
    run({ action: 'cancel', orderId: el.dataset.order }, r => r.refundRequired ? 'Sipariş iptal edildi. Para iadesini Shopier panelinden yapmayı unutma.' : 'Sipariş iptal edildi.');
    return;
  }
  if (action === 'handled') { run({ action: 'message-handled', id: Number(el.dataset.id), handled: el.dataset.handled === 'true' }, 'Mesaj güncellendi.'); return; }
  if (action === 'sync') { run({ action: 'sync' }, r => `${r.checked} Shopier siparişi tarandı: ${r.paid} yeni ödeme, ${r.shipped} yeni kargo işlendi.`); return; }
  if (action === 'expire') { run({ action: 'expire' }, r => `${r.expired} sipariş kapatıldı, ${r.listingsRemoved} ödeme ilanı kaldırıldı.`); return; }
  if (action === 'webhooks') {
    run({ action: 'setup-webhooks' }, r => { ui.webhook = r; return r.created.length ? 'Webhook’lar oluşturuldu. Anahtarları şimdi kopyala.' : 'Webhook’lar zaten kurulu.'; });
    return;
  }
  if (action === 'csv') {
    const rows = [['email', 'kayit_tarihi'], ...(ui.data.subscribers || []).map(s => [s.email, s.created_at])];
    const csv = rows.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    link.download = 'keyora-bulten-aboneleri.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}

export function adminChange(el) {
  if (el.id === 'admin-status-filter') { ui.status = el.value; load(); }
}

export async function adminSubmit(form) {
  const values = Object.fromEntries(new FormData(form));
  const kind = form.dataset.kind;
  if (kind === 'login') {
    try { sessionStorage.setItem(KEY, values.token.trim()); } catch { ui.error = 'Tarayıcı oturum depolamasına izin vermiyor.'; rerender(); return; }
    ui.error = '';
    await load();
    if (!token()) { ui.error = ui.error || errors.unauthorized; rerender(); }
    return;
  }
  if (kind === 'stock') {
    const productName = products.find(p => p.id === form.dataset.product)?.name || form.dataset.product;
    run({ action: 'set-stock', productId: form.dataset.product, stock: Number(values.stock) }, productName + ' stoğu kaydedildi.');
    return;
  }
  if (kind === 'ship') {
    run({ action: 'ship', orderId: form.dataset.order, company: values.company, trackingNumber: String(values.trackingNumber || '').trim(), trackingUrl: values.trackingUrl || undefined, skipShopier: values.skipShopier === 'on' }, 'Sipariş kargoya verildi olarak işaretlendi.');
  }
}
