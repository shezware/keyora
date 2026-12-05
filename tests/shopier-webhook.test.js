import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { verifyShopierSignature, recordShopierOrder, recordFulfillment } from '../lib/shopier-orders.js';
import handler, { deps } from '../api/shopier/webhook.js';
import { fakeStore, fakeResponse } from './fake-store.js';

const sign = (body, token, encoding = 'hex') => createHmac('sha256', token).update(body).digest(encoding);

test('Shopier imzası hex ve base64 olarak doğrulanır, yanlış anahtar ve değiştirilmiş gövde reddedilir', () => {
  const body = Buffer.from('{"id":"77"}');
  assert(verifyShopierSignature(body, sign(body, 'tok-a'), ['tok-a']));
  assert(verifyShopierSignature(body, sign(body, 'tok-b', 'base64'), ['tok-a', 'tok-b']));
  assert(!verifyShopierSignature(body, sign(body, 'tok-x'), ['tok-a']));
  assert(!verifyShopierSignature(Buffer.from('{"id":"78"}'), sign(body, 'tok-a'), ['tok-a']));
  assert(!verifyShopierSignature(body, '', ['tok-a']));
  assert(!verifyShopierSignature(body, sign(body, 'tok-a'), []));
});

test('ödenmiş sipariş işlenir; ilan kimliği kayıtlı değilse başlıktaki sipariş numarasıyla eşleşir', async () => {
  let attempts = 0;
  const store = fakeStore({ rpc: { keyora_mark_paid: () => (++attempts === 1 ? { data: { result: 'unknown_listing' }, error: null } : { data: { result: 'paid', orderId: 'KR-x' }, error: null }) } });
  const order = { id: 'SO-5', paymentStatus: 'paid', totals: { total: '3997.00' }, lineItems: [{ productId: 'P9', title: 'KEYORA Sipariş #KR-0b7f2c1e-1111-4222-8333-944444444444' }] };
  const result = await recordShopierOrder(store, order);
  assert.equal(result.outcomes[0].result, 'paid');
  const rpc = store.calls.filter(c => c.rpc);
  assert.deepEqual(rpc[0].args, { p_shopier_product_id: 'P9', p_shopier_order_id: 'SO-5', p_paid_total: 399700 });
  const link = store.calls.find(c => c.table === 'orders');
  assert.deepEqual(link.update, { shopier_product_id: 'P9' });
  assert.deepEqual(link.filters[0], ['eq', 'id', 'KR-0b7f2c1e-1111-4222-8333-944444444444']);
  assert.equal((await recordShopierOrder(store, { ...order, paymentStatus: 'unpaid' })).result, 'unpaid');
});

test('kargo bildirimi takip bilgisini yalnızca ödenmiş/hazırlanan siparişe yazar ve güvensiz bağlantıyı atar', async () => {
  const store = fakeStore({ tables: { orders: { data: [{ id: 'KR-1' }], error: null } } });
  const result = await recordFulfillment(store, { id: 'SO-5', status: 'fulfilled', fulfillments: [{ company: 'aras', trackingNumber: 'AR123456', trackingUrl: 'javascript:alert(1)' }] });
  assert.equal(result.result, 'shipped');
  const op = store.calls[0];
  assert.equal(op.update.status, 'shipped');
  assert.equal(op.update.tracking_number, 'AR123456');
  assert.equal(op.update.tracking_url, null);
  assert.deepEqual(op.filters, [['eq', 'shopier_order_id', 'SO-5'], ['in', 'status', ['paid', 'preparing']]]);
});

test('webhook uç noktası: yapılandırma, imza, olay türü ve Shopier’den yeniden okuma', async () => {
  const env = { ...process.env };
  const original = { ...deps };
  const call = async (body, headers = {}) => {
    const req = Readable.from([Buffer.from(body)]);
    req.method = 'POST'; req.headers = headers;
    const res = fakeResponse();
    await handler(req, res);
    return res;
  };
  try {
    delete process.env.SHOPIER_WEBHOOK_TOKEN;
    deps.getStore = () => null;
    assert.equal((await call('{}')).statusCode, 503);

    process.env.SHOPIER_WEBHOOK_TOKEN = 'old-token, live-token';
    process.env.SHOPIER_PAT = 'pat-test';
    const store = fakeStore({ rpc: { keyora_mark_paid: { data: { result: 'paid' }, error: null } } });
    deps.getStore = () => store;
    const fetched = [];
    deps.fetchShopierOrder = async id => { fetched.push(id); return { id, paymentStatus: 'paid', totals: { total: '100.00' }, lineItems: [{ productId: 'P1' }] }; };

    const body = JSON.stringify({ id: 'SO-1', paymentStatus: 'paid', totals: { total: '0.01' } });
    assert.equal((await call(body, { 'shopier-signature': 'wrong', 'shopier-event': 'order.created' })).statusCode, 401);
    assert.equal(fetched.length, 0);

    const ok = await call(body, { 'shopier-signature': sign(body, 'live-token'), 'shopier-event': 'order.created' });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(fetched, ['SO-1']);
    // Tutar bildirimdeki değerden değil, Shopier API'sinden okunan siparişten alınır.
    assert.equal(store.calls.find(c => c.rpc).args.p_paid_total, 10000);

    const ignored = await call(body, { 'shopier-signature': sign(body, 'old-token'), 'shopier-event': 'product.updated' });
    assert.equal(ignored.body.ignored, 'product.updated');
    assert.equal(fetched.length, 1);

    deps.fetchShopierOrder = async () => { throw Object.assign(new Error('shopier_unreachable'), { status: 502 }); };
    assert.equal((await call(body, { 'shopier-signature': sign(body, 'live-token'), 'shopier-event': 'order.created' })).statusCode, 502);
  } finally {
    Object.assign(deps, original);
    for (const key of ['SHOPIER_WEBHOOK_TOKEN', 'SHOPIER_PAT']) { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; }
  }
});
