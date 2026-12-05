// Sunucu tarafı Supabase bağlantısı (yalnızca Vercel fonksiyonlarında kullanılır).
// SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEY asla tarayıcıya veya VITE_* değişkenine konmaz.
import { createClient } from '@supabase/supabase-js';

let cached = null;
let cachedFor = '';

export function serviceKey(env = process.env) {
  return env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
}

export function storeConfigured(env = process.env) {
  try {
    const url = new URL(env.SUPABASE_URL || '');
    return url.protocol === 'https:' && url.hostname.endsWith('.supabase.co') && Boolean(serviceKey(env));
  } catch { return false; }
}

// Yapılandırılmamışsa null döner: site eski davranışıyla (stok/sipariş kaydı olmadan) çalışmaya devam eder.
export function getStore(env = process.env) {
  if (!storeConfigured(env)) return null;
  const key = env.SUPABASE_URL + '|' + serviceKey(env);
  if (!cached || cachedFor !== key) {
    cached = createClient(new URL(env.SUPABASE_URL).origin, serviceKey(env), {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    cachedFor = key;
  }
  return cached;
}

// Tarayıcıdan gelen üye oturum anahtarını doğrular; geçersizse null döner (misafir sipariş).
export async function memberIdFromRequest(store, req) {
  const header = req.headers?.authorization || '';
  if (!store || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token || token.length > 4096) return null;
  try {
    const { data, error } = await store.auth.getUser(token);
    return error ? null : data?.user?.id || null;
  } catch { return null; }
}

export const ORDER_HOLD_MS = 2 * 60 * 60 * 1000; // Ödenmeyen sipariş stoğu 2 saat tutulur.

export class StoreError extends Error {
  constructor(code, status = 400, extra = {}) { super(code); this.status = status; this.extra = extra; }
}

// Stok ayırır ve siparişi kaydeder. Aynı sipariş tekrar gelirse yeniden ayırmaz.
export async function reserveOrder(store, quote, userId) {
  const items = quote.lines.map(line => ({
    id: line.id, name: line.name, qty: line.qty, unitPrice: line.unitPrice,
    ...(line.color ? { color: line.color } : {}), ...(line.sw ? { sw: line.sw } : {}), ...(line.connection ? { connection: line.connection } : {}),
  }));
  const { data, error } = await store.rpc('keyora_reserve_order', {
    p_id: quote.orderId, p_user: userId, p_items: items, p_subtotal: quote.subtotal, p_shipping: quote.shipping,
    p_total: quote.total, p_expires: new Date(Math.max(Date.now(), quote.createdAt) + ORDER_HOLD_MS).toISOString(),
  });
  if (error) {
    const match = /out_of_stock:([a-z0-9]+)/.exec(error.message || '');
    if (match) throw new StoreError('out_of_stock', 409, { productId: match[1] });
    if (error.code === '23505') return { existing: true, status: 'payment_pending' };
    throw new StoreError('order_store_failed', 503);
  }
  if (data?.existing && data.status !== 'payment_pending') {
    throw new StoreError(data.status === 'expired' || data.status === 'cancelled' ? 'quote_expired' : 'order_already_paid', 409);
  }
  return data;
}

export async function attachListing(store, orderId, productId, paymentUrl) {
  const { error } = await store.from('orders')
    .update({ shopier_product_id: String(productId), payment_url: paymentUrl, updated_at: new Date().toISOString() })
    .eq('id', orderId).is('shopier_product_id', null);
  if (error) throw new StoreError('order_store_failed', 503);
}

export async function availableStock(store) {
  const { data, error } = await store.from('inventory').select('product_id, stock, reserved');
  if (error) throw new StoreError('order_store_failed', 503);
  return Object.fromEntries(data.map(row => [row.product_id, Math.max(0, row.stock - row.reserved)]));
}
