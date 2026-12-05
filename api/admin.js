// KEYORA yönetim API'si. Her istek 'Authorization: Bearer <KEYORA_ADMIN_TOKEN>' ister.
// Vercel Cron, CRON_SECRET ile yalnızca ?task=cron görevini (süre dolumu + Shopier eşitleme) çalıştırabilir.
import { timingSafeEqual } from 'node:crypto';
import { products } from '../lib/catalog.js';
import { getStore } from '../lib/store-db.js';
import { shopierRequest, syncRecentOrders, expireStaleOrders, SHIPPING_COMPANIES, safeTrackingUrl } from '../lib/shopier-orders.js';

export const deps = { getStore, shopierRequest, syncRecentOrders, expireStaleOrders };
const failures = new Map();
const ORDER_ID = /^KR-[0-9a-f-]{36}$/;
const ORDER_COLUMNS = 'id,user_id,status,items,subtotal,shipping,total,paid_total,shopier_order_id,shopier_product_id,payment_url,shipping_company,tracking_number,tracking_url,stock_conflict,admin_note,expires_at,created_at,paid_at,shipped_at';

function sameSecret(supplied, expected) {
  if (!expected || !supplied) return false;
  const a = Buffer.from(supplied); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

class AdminError extends Error { constructor(code, status = 400, extra = {}) { super(code); this.status = status; this.extra = extra; } }

async function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 32768) throw new AdminError('body_too_large', 413); chunks.push(Buffer.from(chunk)); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

const must = ({ data, error }) => { if (error) throw new AdminError('order_store_failed', 503); return data; };

export default async function handler(req, res) {
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    return res.end(JSON.stringify(body));
  };
  const url = new URL(req.url || '/', 'https://keyora.invalid');
  const supplied = (req.headers?.authorization || '').startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const ip = String(req.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const fail = failures.get(ip);
  if (fail && fail.until > now && fail.count >= 10) return send(429, { error: 'try_later' });

  const isCron = url.searchParams.get('task') === 'cron' && sameSecret(supplied, process.env.CRON_SECRET);
  if (!isCron && !sameSecret(supplied, process.env.KEYORA_ADMIN_TOKEN)) {
    const entry = fail && fail.until > now ? fail : { count: 0, until: now + 15 * 60000 };
    entry.count++; failures.set(ip, entry);
    return send(401, { error: 'unauthorized' });
  }
  failures.delete(ip);
  const store = deps.getStore();
  if (!store) return send(503, { error: 'store_not_configured' });

  try {
    if (isCron) {
      const expired = await deps.expireStaleOrders(store);
      let synced = null;
      try { synced = await deps.syncRecentOrders(store, 3); } catch (error) { synced = { error: error.message }; }
      return send(200, { ok: true, expired, synced });
    }
    if (req.method === 'GET') {
      const view = url.searchParams.get('view');
      if (view === 'orders') {
        let query = store.from('orders').select(ORDER_COLUMNS).order('created_at', { ascending: false }).limit(200);
        const status = url.searchParams.get('status');
        if (status && status !== 'all') query = query.eq('status', status);
        return send(200, { orders: must(await query) });
      }
      if (view === 'inventory') {
        const rows = must(await store.from('inventory').select('product_id,stock,reserved,updated_at').order('product_id'));
        return send(200, { inventory: rows.map(row => ({ ...row, name: products.find(p => p.id === row.product_id)?.name || row.product_id, available: Math.max(0, row.stock - row.reserved) })) });
      }
      if (view === 'messages') return send(200, { messages: must(await store.from('contact_messages').select('*').order('created_at', { ascending: false }).limit(200)) });
      if (view === 'subscribers') return send(200, { subscribers: must(await store.from('newsletter_subscribers').select('email,created_at').order('created_at', { ascending: false }).limit(1000)) });
      return send(400, { error: 'unknown_view' });
    }
    if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); return send(405, { error: 'method_not_allowed' }); }
    let body;
    try { body = await readJson(req); } catch (error) { throw error instanceof AdminError ? error : new AdminError('invalid_json'); }
    const action = body?.action;

    if (action === 'set-stock') {
      if (!products.some(p => p.id === body.productId) || !Number.isInteger(body.stock) || body.stock < 0 || body.stock > 100000) throw new AdminError('invalid_stock');
      must(await store.from('inventory').upsert({ product_id: body.productId, stock: body.stock, updated_at: new Date().toISOString() }, { onConflict: 'product_id' }));
      return send(200, { ok: true });
    }
    if (['ship', 'status', 'cancel', 'note'].includes(action)) {
      if (!ORDER_ID.test(body.orderId || '')) throw new AdminError('invalid_order_id');
      const order = must(await store.from('orders').select(ORDER_COLUMNS).eq('id', body.orderId).maybeSingle());
      if (!order) throw new AdminError('order_not_found', 404);

      if (action === 'ship') {
        if (!['paid', 'preparing', 'shipped'].includes(order.status)) throw new AdminError('order_not_paid', 409);
        const company = body.company;
        const trackingNumber = String(body.trackingNumber || '').trim();
        if (!SHIPPING_COMPANIES.includes(company) || !/^[A-Za-z0-9-]{4,40}$/.test(trackingNumber)) throw new AdminError('invalid_tracking');
        const trackingUrl = body.trackingUrl ? safeTrackingUrl(body.trackingUrl) : null;
        if (body.trackingUrl && !trackingUrl) throw new AdminError('invalid_tracking_url');
        if (!body.skipShopier) {
          if (!order.shopier_order_id) throw new AdminError('shopier_order_missing', 409);
          // Shopier siparişi 'gönderildi' olarak işaretlenir ve takip numarası müşteriye Shopier üzerinden de iletilir.
          try {
            await deps.shopierRequest('/orders/' + encodeURIComponent(order.shopier_order_id), {
              method: 'PUT', body: { fulfillments: { productType: 'physical', shippingCompany: company, trackingNumber } },
            });
          } catch (error) { throw new AdminError('shopier_fulfill_failed', 502, { upstreamStatus: error.upstreamStatus }); }
        }
        must(await store.from('orders').update({
          status: 'shipped', shipping_company: company, tracking_number: trackingNumber, tracking_url: trackingUrl,
          shipped_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }).eq('id', order.id));
        return send(200, { ok: true });
      }
      if (action === 'status') {
        const allowed = { paid: ['preparing'], preparing: ['paid'], shipped: ['delivered'], delivered: ['shipped'] };
        if (!allowed[order.status]?.includes(body.status)) throw new AdminError('invalid_transition', 409);
        must(await store.from('orders').update({ status: body.status, updated_at: new Date().toISOString() }).eq('id', order.id));
        return send(200, { ok: true });
      }
      if (action === 'note') {
        const note = String(body.note || '').slice(0, 1000);
        must(await store.from('orders').update({ admin_note: note || null, updated_at: new Date().toISOString() }).eq('id', order.id));
        return send(200, { ok: true });
      }
      const result = must(await store.rpc('keyora_cancel_order', { p_id: order.id, p_note: String(body.note || 'Yönetim panelinden iptal edildi.').slice(0, 1000) }));
      if (result?.result !== 'cancelled') throw new AdminError(result?.result || 'cancel_failed', 409);
      if (order.status === 'payment_pending' && order.shopier_product_id) {
        await deps.shopierRequest('/products/' + encodeURIComponent(order.shopier_product_id), { method: 'DELETE' }).catch(() => {});
      }
      return send(200, { ok: true, refundRequired: Boolean(result.wasPaid) });
    }
    if (action === 'message-handled') {
      if (!Number.isInteger(body.id)) throw new AdminError('invalid_id');
      must(await store.from('contact_messages').update({ handled: body.handled !== false }).eq('id', body.id));
      return send(200, { ok: true });
    }
    if (action === 'sync') return send(200, { ok: true, ...(await deps.syncRecentOrders(store, 14)) });
    if (action === 'expire') return send(200, { ok: true, ...(await deps.expireStaleOrders(store)) });
    if (action === 'setup-webhooks') {
      const site = (process.env.KEYORA_SITE_URL || 'https://keyora-eight.vercel.app').replace(/\/+$/, '');
      const target = site + '/api/shopier/webhook';
      const existing = await deps.shopierRequest('/webhooks');
      const list = Array.isArray(existing) ? existing : [];
      const created = [];
      for (const event of ['order.created', 'order.fulfilled']) {
        if (list.some(w => w?.event === event && w?.url === target)) continue;
        const sub = await deps.shopierRequest('/webhooks', { method: 'POST', body: { event, url: target } });
        created.push({ event, id: sub?.id || null, token: sub?.token || null });
      }
      return send(200, { ok: true, url: target, alreadyRegistered: list.filter(w => w?.url === target).map(w => w.event), created });
    }
    return send(400, { error: 'unknown_action' });
  } catch (error) {
    if (error instanceof AdminError) return send(error.status, { error: error.message, ...error.extra });
    return send(error.status || 500, { error: error.message || 'admin_failed', ...(error.upstreamStatus ? { upstreamStatus: error.upstreamStatus } : {}) });
  }
}
