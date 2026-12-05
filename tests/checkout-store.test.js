import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { deps } from '../api/shopier/checkout.js';
import { fakeStore, fakeResponse } from './fake-store.js';

let ip = 0;
const call = async (body, headers = {}) => {
  const res = fakeResponse();
  await handler({ method: 'POST', headers: { origin: 'https://keyora-eight.vercel.app', 'content-type': 'application/json', 'x-forwarded-for': 'store-' + ip++, ...headers }, body }, res);
  return res;
};

test('ödeme adımı stoğu kontrol eder, üyeyi bağlar, stoğu ayırır ve ilan kimliğini kaydeder', async () => {
  const originalFetch = globalThis.fetch, originalPat = process.env.SHOPIER_PAT, original = { ...deps };
  process.env.SHOPIER_PAT = 'pat-test-secret';
  const store = fakeStore({
    user: { token: 'member-jwt', id: '00000000-0000-0000-0000-0000000000aa' },
    tables: { inventory: { data: [{ product_id: 'k2', stock: 3, reserved: 1 }, { product_id: 'w1', stock: 0, reserved: 0 }], error: null } },
    rpc: { keyora_reserve_order: { data: { existing: false, status: 'payment_pending' }, error: null } },
  });
  deps.getStore = () => store;
  try {
    // Stok: k2 için satılabilir 2 adet, w1 tükendi.
    const blocked = await call({ action: 'quote', items: [{ id: 'k2', qty: 1 }, { id: 'w1', qty: 1 }] });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.error, 'out_of_stock');
    assert.equal(blocked.body.productId, 'w1');
    assert.equal((await call({ action: 'quote', items: [{ id: 'k2', qty: 3 }] })).body.error, 'out_of_stock');

    const signed = (await call({ action: 'quote', items: [{ id: 'k2', qty: 2 }] })).body;
    assert(signed.token);
    globalThis.fetch = async (url, opts) => {
      if (opts.method !== 'POST') return { ok: true, json: async () => [] };
      const sent = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ ...sent, id: 'SP-55', url: 'https://www.shopier.com/55' }) };
    };
    const created = await call({ action: 'create', token: signed.token }, { authorization: 'Bearer member-jwt' });
    assert.equal(created.statusCode, 200);
    const reserve = store.calls.find(c => c.rpc === 'keyora_reserve_order');
    assert.equal(reserve.args.p_user, '00000000-0000-0000-0000-0000000000aa');
    assert.equal(reserve.args.p_total, signed.quote.total);
    assert.deepEqual(reserve.args.p_items.map(i => [i.id, i.qty]), [['k2', 2]]);
    assert(new Date(reserve.args.p_expires) > new Date(Date.now() + 100 * 60000));
    const attach = store.calls.find(c => c.table === 'orders' && c.update);
    assert.equal(attach.update.shopier_product_id, 'SP-55');
    assert.equal(attach.update.payment_url, 'https://www.shopier.com/55');

    // Geçersiz oturum anahtarı misafir siparişi olur.
    const signed2 = (await call({ action: 'quote', items: [{ id: 'k2', qty: 1 }] })).body;
    await call({ action: 'create', token: signed2.token }, { authorization: 'Bearer forged' });
    assert.equal(store.calls.filter(c => c.rpc === 'keyora_reserve_order').at(-1).args.p_user, null);
  } finally {
    globalThis.fetch = originalFetch; Object.assign(deps, original);
    if (originalPat === undefined) delete process.env.SHOPIER_PAT; else process.env.SHOPIER_PAT = originalPat;
  }
});

test('veritabanı stok yetmediğini söylerse Shopier ilanı açılmaz; kesin hatada ayrılan stok bırakılır', async () => {
  const originalFetch = globalThis.fetch, originalPat = process.env.SHOPIER_PAT, original = { ...deps };
  process.env.SHOPIER_PAT = 'pat-test-secret';
  let shopierCalls = 0;
  globalThis.fetch = async () => { shopierCalls++; return { ok: false, status: 403, json: async () => ({}) }; };
  try {
    const empty = fakeStore({
      tables: { inventory: { data: [{ product_id: 'k2', stock: 5, reserved: 0 }], error: null } },
      rpc: { keyora_reserve_order: { data: null, error: { message: 'out_of_stock:k2', code: 'P0001' } } },
    });
    deps.getStore = () => empty;
    const signed = (await call({ action: 'quote', items: [{ id: 'k2', qty: 1 }] })).body;
    const res = await call({ action: 'create', token: signed.token });
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error, 'out_of_stock');
    assert.equal(shopierCalls, 0);

    const store = fakeStore({
      tables: { inventory: { data: [{ product_id: 'k2', stock: 5, reserved: 0 }], error: null } },
      rpc: { keyora_reserve_order: { data: { existing: false, status: 'payment_pending' }, error: null } },
    });
    deps.getStore = () => store;
    globalThis.fetch = async (url, opts) => (opts.method === 'POST' ? { ok: false, status: 403, json: async () => ({}) } : { ok: true, json: async () => [] });
    const signed2 = (await call({ action: 'quote', items: [{ id: 'k2', qty: 1 }] })).body;
    const denied = await call({ action: 'create', token: signed2.token });
    assert.equal(denied.body.error, 'shopier_permission_denied');
    const cancel = store.calls.find(c => c.rpc === 'keyora_cancel_order');
    assert.equal(cancel.args.p_id, signed2.quote.orderId);
  } finally {
    globalThis.fetch = originalFetch; Object.assign(deps, original);
    if (originalPat === undefined) delete process.env.SHOPIER_PAT; else process.env.SHOPIER_PAT = originalPat;
  }
});
