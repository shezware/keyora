// Shopier siparişlerini KEYORA sipariş kayıtlarıyla eşleştiren ortak sunucu kodu.
// Shopier REST webhook'ları 'Shopier-Signature' başlığında ham gövdenin HMAC-SHA256 imzasını gönderir.
import { createHmac, timingSafeEqual } from 'node:crypto';

const API_BASE = () => (process.env.SHOPIER_API_BASE || 'https://api.shopier.com/v1').replace(/\/+$/, '');
const ORDER_TITLE = /KEYORA Sipariş #(KR-[0-9a-f-]{36})/;
export const SHIPPING_COMPANIES = ['yurtici', 'mng', 'ptt', 'aras', 'surat', 'ups', 'fedex', 'dhl', 'tnt', 'pts', 'aramex', 'interGlobal', 'other'];

export function webhookTokens(env = process.env) {
  return String(env.SHOPIER_WEBHOOK_TOKEN || '').split(',').map(t => t.trim()).filter(Boolean);
}

function same(a, b) {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Shopier'in imzası hex veya base64 olabilir; her abonelik kendi anahtarına sahip olabileceği için birden fazla anahtar denenir.
export function verifyShopierSignature(rawBody, signature, tokens) {
  if (typeof signature !== 'string' || !signature || signature.length > 200 || !tokens.length) return false;
  const received = signature.trim().replace(/^sha256=/i, '');
  return tokens.some(token => {
    const mac = createHmac('sha256', token).update(rawBody);
    const digest = mac.digest();
    return same(digest.toString('hex'), received.toLowerCase()) || same(digest.toString('base64'), received);
  });
}

export async function shopierRequest(path, { method = 'GET', body, pat = process.env.SHOPIER_PAT } = {}) {
  if (!pat) { const error = new Error('shopier_not_configured'); error.status = 503; throw error; }
  let response;
  try {
    response = await fetch(API_BASE() + path, {
      method,
      headers: { Authorization: 'Bearer ' + pat, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12000),
    });
  } catch { const error = new Error('shopier_unreachable'); error.status = 502; throw error; }
  if (!response.ok) { const error = new Error('shopier_api_error'); error.status = 502; error.upstreamStatus = response.status; throw error; }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export function fetchShopierOrder(orderId) {
  if (typeof orderId !== 'string' && typeof orderId !== 'number') throw new Error('invalid_order_id');
  return shopierRequest('/orders/' + encodeURIComponent(String(orderId)));
}

const kurus = value => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) : null;
};

// Ödenmiş bir Shopier siparişini KEYORA siparişine işler. Aynı sipariş tekrar gelse de stok bir kez düşer.
export async function recordShopierOrder(store, order) {
  if (!order || !order.id) return { result: 'invalid_order' };
  if (order.paymentStatus === 'unpaid') return { result: 'unpaid' };
  const outcomes = [];
  for (const item of Array.isArray(order.lineItems) ? order.lineItems : []) {
    if (!item?.productId) continue;
    const productId = String(item.productId);
    const call = () => store.rpc('keyora_mark_paid', { p_shopier_product_id: productId, p_shopier_order_id: String(order.id), p_paid_total: kurus(order.totals?.total) });
    let { data, error } = await call();
    if (error) throw Object.assign(new Error('order_store_failed'), { status: 503 });
    const match = ORDER_TITLE.exec(item.title || '');
    if (data?.result === 'unknown_listing' && match) {
      // İlan kimliği kaydedilememişse sipariş numarasını ilan başlığından bul.
      await store.from('orders').update({ shopier_product_id: productId }).eq('id', match[1]).is('shopier_product_id', null);
      ({ data, error } = await call());
      if (error) throw Object.assign(new Error('order_store_failed'), { status: 503 });
    }
    outcomes.push({ productId, ...data });
  }
  return { result: 'processed', outcomes };
}

// Shopier'de kargoya verilen siparişin takip bilgisini KEYORA siparişine yazar.
export async function recordFulfillment(store, order) {
  const list = Array.isArray(order?.fulfillments) ? order.fulfillments : [];
  const shipment = list.find(f => f?.trackingNumber) || list[0];
  if (!shipment && order?.status !== 'fulfilled') return { result: 'not_fulfilled' };
  const update = {
    status: 'shipped', updated_at: new Date().toISOString(), shipped_at: new Date().toISOString(),
    shipping_company: shipment?.company ? String(shipment.company).slice(0, 40) : null,
    tracking_number: shipment?.trackingNumber ? String(shipment.trackingNumber).slice(0, 80) : null,
    tracking_url: safeTrackingUrl(shipment?.trackingUrl),
  };
  const { data, error } = await store.from('orders').update(update)
    .eq('shopier_order_id', String(order.id)).in('status', ['paid', 'preparing']).select('id');
  if (error) throw Object.assign(new Error('order_store_failed'), { status: 503 });
  return { result: data?.length ? 'shipped' : 'no_matching_order' };
}

export function safeTrackingUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Shopier'deki son siparişleri tarayarak webhook'un kaçırdığı ödemeleri ve kargoları işler.
export async function syncRecentOrders(store, days = 14) {
  const dateStart = new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const summary = { checked: 0, paid: 0, shipped: 0 };
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({ dateStart, limit: '50', page: String(page) });
    const orders = await shopierRequest('/orders?' + query);
    if (!Array.isArray(orders)) break;
    for (const order of orders) {
      summary.checked++;
      const paid = await recordShopierOrder(store, order);
      if (paid.outcomes?.some(o => o.result === 'paid')) summary.paid++;
      if (order.status === 'fulfilled' || order.fulfillments?.length) {
        const shipped = await recordFulfillment(store, order);
        if (shipped.result === 'shipped') summary.shipped++;
      }
    }
    if (orders.length < 50) break;
  }
  return summary;
}

// Süresi dolan siparişlerin stoğunu bırakır ve Shopier'deki ödeme ilanlarını kaldırır.
export async function expireStaleOrders(store) {
  const { data, error } = await store.rpc('keyora_release_expired');
  if (error) throw Object.assign(new Error('order_store_failed'), { status: 503 });
  let removed = 0;
  for (const row of data || []) {
    if (!row.shopier_product_id) continue;
    try { await shopierRequest('/products/' + encodeURIComponent(row.shopier_product_id), { method: 'DELETE' }); removed++; }
    catch { /* İlan elle kaldırılmış olabilir; sipariş zaten 'süresi doldu' durumunda. */ }
  }
  return { expired: (data || []).length, listingsRemoved: removed };
}
