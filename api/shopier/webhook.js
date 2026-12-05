// Shopier REST webhook alıcısı: ödeme (order.created) ve kargo (order.fulfilled) bildirimlerini işler.
// Gerekli ortam değişkenleri: SHOPIER_WEBHOOK_TOKEN (abonelik anahtar(lar)ı, virgülle), SHOPIER_PAT, Supabase sunucu anahtarı.
// Bildirim yalnızca tetikleyicidir: sipariş her zaman Shopier API'sinden yeniden okunur ve o veriye güvenilir.
import { getStore } from '../../lib/store-db.js';
import { webhookTokens, verifyShopierSignature, fetchShopierOrder, recordShopierOrder, recordFulfillment } from '../../lib/shopier-orders.js';

export const deps = { getStore, fetchShopierOrder };
const MAX_BODY = 256 * 1024;

async function readRawBody(req) {
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Buffer.from(req.rawBody);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('body_too_large'), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const header = (req, name) => {
  const value = req.headers?.[name] ?? req.headers?.[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

export default async function handler(req, res) {
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(405, { error: 'method_not_allowed' }); }
  const tokens = webhookTokens();
  const store = deps.getStore();
  if (!tokens.length || !store || !process.env.SHOPIER_PAT) return send(503, { error: 'webhook_not_configured' });
  let raw;
  try { raw = await readRawBody(req); } catch (error) { return send(error.status || 400, { error: 'invalid_body' }); }
  if (!verifyShopierSignature(raw, header(req, 'shopier-signature'), tokens)) return send(401, { error: 'invalid_signature' });
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); } catch { return send(400, { error: 'invalid_json' }); }
  const event = header(req, 'shopier-event') || payload?.event || payload?.type;
  if (!['order.created', 'order.fulfilled'].includes(event)) return send(200, { ok: true, ignored: event || 'unknown' });
  const orderId = payload?.id ?? payload?.data?.id ?? payload?.orderId ?? payload?.data?.orderId;
  if (!orderId || String(orderId).length > 100) return send(400, { error: 'order_id_missing' });
  try {
    const order = await deps.fetchShopierOrder(String(orderId));
    const result = event === 'order.created' ? await recordShopierOrder(store, order) : await recordFulfillment(store, order);
    return send(200, { ok: true, event, result: result.result });
  } catch (error) {
    // 5xx yanıtı Shopier'in bildirimi daha sonra yeniden denemesine izin verir; ayrıca yönetim panelindeki "Shopier ile eşitle" düğmesi vardır.
    return send(error.status && error.status >= 500 ? error.status : 502, { error: error.message || 'webhook_failed' });
  }
}
