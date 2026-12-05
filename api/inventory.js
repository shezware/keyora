// Herkese açık stok durumu: yalnızca ürün kodu ve satılabilir adet döner.
import { getStore, availableStock } from '../lib/store-db.js';

export const deps = { getStore };

export default async function handler(req, res) {
  const send = (status, body, cache = 'no-store') => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', cache);
    return res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(405, { error: 'method_not_allowed' }); }
  const store = deps.getStore();
  if (!store) return send(503, { error: 'store_not_configured' });
  try {
    return send(200, { stock: await availableStock(store) }, 'public, s-maxage=20, stale-while-revalidate=60');
  } catch { return send(503, { error: 'stock_unavailable' }); }
}
