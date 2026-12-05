// İletişim formu ve bülten kaydı. Veriler Supabase'de, tarayıcıya kapalı tablolarda saklanır.
import { getStore } from '../lib/store-db.js';

export const deps = { getStore };
export const NEWSLETTER_CONSENT = 'KEYORA yeni ürün ve kampanya e-postaları göndermesine onay veriyorum. Onayımı istediğim zaman geri alabilirim.';
const rate = new Map();
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const SITE = 'https://keyora-eight.vercel.app';

export function validateForm(body) {
  if (!body || typeof body !== 'object') return { error: 'invalid_request' };
  if (typeof body.website === 'string' && body.website) return { spam: true }; // Botlar için gizli alan.
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (email.length > 254 || !EMAIL.test(email)) return { error: 'invalid_email' };
  if (body.type === 'newsletter') {
    if (body.consent !== true) return { error: 'consent_required' };
    return { table: 'newsletter_subscribers', row: { email, consent_text: NEWSLETTER_CONSENT } };
  }
  if (body.type === 'contact') {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (name.length < 2 || name.length > 80) return { error: 'invalid_name' };
    if (message.length < 10 || message.length > 2000) return { error: 'invalid_message' };
    return { table: 'contact_messages', row: { name, email, message } };
  }
  return { error: 'invalid_request' };
}

export default async function handler(req, res) {
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.end(JSON.stringify(body));
  };
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(405, { error: 'method_not_allowed' }); }
  const origins = [SITE, process.env.KEYORA_SITE_URL, process.env.VERCEL_URL && 'https://' + process.env.VERCEL_URL].filter(Boolean);
  if (!origins.includes(req.headers?.origin)) return send(403, { error: 'invalid_origin' });
  if (!String(req.headers?.['content-type'] || '').startsWith('application/json')) return send(415, { error: 'json_required' });
  const ip = String(req.headers?.['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  const now = Date.now();
  for (const [key, entry] of rate) if (entry.until < now) rate.delete(key);
  const entry = rate.get(ip) || { count: 0, until: now + 10 * 60000 };
  if (++entry.count > 5) return send(429, { error: 'try_later' });
  rate.set(ip, entry);
  let body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch { return send(400, { error: 'invalid_request' }); }
  if (JSON.stringify(body ?? {}).length > 8192) return send(413, { error: 'body_too_large' });
  const result = validateForm(body);
  if (result.spam) return send(200, { ok: true });
  if (result.error) return send(400, { error: result.error });
  const store = deps.getStore();
  if (!store) return send(503, { error: 'store_not_configured' });
  const query = result.table === 'newsletter_subscribers'
    // Kayıtlı adres tekrar gönderilirse aynı yanıt verilir; böylece kimin abone olduğu anlaşılmaz.
    ? store.from(result.table).upsert(result.row, { onConflict: 'email', ignoreDuplicates: true })
    : store.from(result.table).insert(result.row);
  const { error } = await query;
  if (error) return send(503, { error: 'save_failed' });
  return send(200, { ok: true });
}
