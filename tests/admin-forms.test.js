import test from 'node:test';
import assert from 'node:assert/strict';
import admin, { deps as adminDeps } from '../api/admin.js';
import forms, { deps as formDeps, validateForm } from '../api/forms.js';
import inventory, { deps as inventoryDeps } from '../api/inventory.js';
import { fakeStore, fakeResponse } from './fake-store.js';

const ORDER = 'KR-0b7f2c1e-1111-4222-8333-944444444444';
let ip = 0;

test('yönetim API: anahtarsız erişim yok, cron yalnızca kendi görevini çalıştırır', async () => {
  const env = { ...process.env }, original = { ...adminDeps };
  process.env.KEYORA_ADMIN_TOKEN = 'admin-token-for-tests-123456';
  process.env.CRON_SECRET = 'cron-secret-for-tests';
  const store = fakeStore();
  adminDeps.getStore = () => store;
  let expired = 0;
  adminDeps.expireStaleOrders = async () => { expired++; return { expired: 1, listingsRemoved: 1 }; };
  adminDeps.syncRecentOrders = async () => ({ checked: 0, paid: 0, shipped: 0 });
  const call = async (url, auth, method = 'GET', body) => {
    const res = fakeResponse();
    await admin({ method, url, body, headers: { authorization: auth ? 'Bearer ' + auth : '', 'x-forwarded-for': 'admin-' + ip++ } }, res);
    return res;
  };
  try {
    assert.equal((await call('/api/admin?view=orders')).statusCode, 401);
    assert.equal((await call('/api/admin?view=orders', 'wrong-token')).statusCode, 401);
    assert.equal((await call('/api/admin?view=orders', 'cron-secret-for-tests')).statusCode, 401);
    const cron = await call('/api/admin?task=cron', 'cron-secret-for-tests');
    assert.equal(cron.statusCode, 200); assert.equal(expired, 1);
    assert.equal((await call('/api/admin?view=orders', 'admin-token-for-tests-123456')).statusCode, 200);
    assert.equal((await call('/api/admin', 'admin-token-for-tests-123456', 'POST', { action: 'set-stock', productId: 'zz', stock: 3 })).body.error, 'invalid_stock');
    assert.equal((await call('/api/admin', 'admin-token-for-tests-123456', 'POST', { action: 'set-stock', productId: 'k1', stock: -1 })).body.error, 'invalid_stock');
    const ok = await call('/api/admin', 'admin-token-for-tests-123456', 'POST', { action: 'set-stock', productId: 'k1', stock: 25 });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual([store.calls.at(-1).upsert.product_id, store.calls.at(-1).upsert.stock], ['k1', 25]);
  } finally {
    Object.assign(adminDeps, original);
    for (const key of ['KEYORA_ADMIN_TOKEN', 'CRON_SECRET']) { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; }
  }
});

test('yönetim API: kargo bilgisi Shopier’e gönderilir, sonra sipariş kargoda olur; ödenmemiş sipariş kargoya verilemez', async () => {
  const env = { ...process.env }, original = { ...adminDeps };
  process.env.KEYORA_ADMIN_TOKEN = 'admin-token-for-tests-123456';
  let status = 'paid';
  const store = fakeStore({ tables: { orders: op => (op.single ? { data: { id: ORDER, status, total: 100, shopier_order_id: 'SO-9' }, error: null } : { data: [], error: null }) } });
  adminDeps.getStore = () => store;
  const shopier = [];
  adminDeps.shopierRequest = async (path, options) => { shopier.push({ path, ...options }); return {}; };
  const post = async body => {
    const res = fakeResponse();
    await admin({ method: 'POST', url: '/api/admin', body, headers: { authorization: 'Bearer admin-token-for-tests-123456', 'x-forwarded-for': 'admin-' + ip++ } }, res);
    return res;
  };
  try {
    assert.equal((await post({ action: 'ship', orderId: ORDER, company: 'aras', trackingNumber: '<x>' })).body.error, 'invalid_tracking');
    assert.equal((await post({ action: 'ship', orderId: ORDER, company: 'aras', trackingNumber: 'AR12345', trackingUrl: 'http://x.test' })).body.error, 'invalid_tracking_url');
    const shipped = await post({ action: 'ship', orderId: ORDER, company: 'aras', trackingNumber: 'AR12345' });
    assert.equal(shipped.statusCode, 200);
    assert.deepEqual(shopier[0], { path: '/orders/SO-9', method: 'PUT', body: { fulfillments: { productType: 'physical', shippingCompany: 'aras', trackingNumber: 'AR12345' } } });
    const update = store.calls.filter(c => c.update).at(-1).update;
    assert.equal(update.status, 'shipped'); assert.equal(update.tracking_number, 'AR12345');

    adminDeps.shopierRequest = async () => { throw Object.assign(new Error('shopier_api_error'), { upstreamStatus: 422 }); };
    const before = store.calls.filter(c => c.update).length;
    const failed = await post({ action: 'ship', orderId: ORDER, company: 'aras', trackingNumber: 'AR12345' });
    assert.equal(failed.body.error, 'shopier_fulfill_failed');
    assert.equal(store.calls.filter(c => c.update).length, before, 'Shopier hata verirse sipariş değişmez');

    status = 'payment_pending';
    assert.equal((await post({ action: 'ship', orderId: ORDER, company: 'aras', trackingNumber: 'AR12345' })).body.error, 'order_not_paid');
    assert.equal((await post({ action: 'status', orderId: ORDER, status: 'delivered' })).body.error, 'invalid_transition');
    assert.equal((await post({ action: 'ship', orderId: 'KR-<script>', company: 'aras', trackingNumber: 'AR12345' })).body.error, 'invalid_order_id');
  } finally {
    Object.assign(adminDeps, original);
    if (env.KEYORA_ADMIN_TOKEN === undefined) delete process.env.KEYORA_ADMIN_TOKEN; else process.env.KEYORA_ADMIN_TOKEN = env.KEYORA_ADMIN_TOKEN;
  }
});

test('iletişim ve bülten formları doğrulanır, bot alanı sessizce atlanır, bülten onaysız kaydedilmez', async () => {
  assert.equal(validateForm({ type: 'newsletter', email: 'a@b.co' }).error, 'consent_required');
  assert.equal(validateForm({ type: 'newsletter', email: 'Ada@Example.COM', consent: true }).row.email, 'ada@example.com');
  assert.equal(validateForm({ type: 'contact', name: 'A', email: 'a@b.co', message: 'Merhaba, bir sorum var.' }).error, 'invalid_name');
  assert.equal(validateForm({ type: 'contact', name: 'Ada', email: 'bad', message: 'Merhaba, bir sorum var.' }).error, 'invalid_email');
  assert(validateForm({ type: 'contact', name: 'Ada', email: 'a@b.co', message: 'x', website: 'spam.example' }).spam);
  const original = { ...formDeps };
  const store = fakeStore();
  formDeps.getStore = () => store;
  const post = async (body, origin = 'https://keyora-eight.vercel.app') => {
    const res = fakeResponse();
    await forms({ method: 'POST', body, headers: { origin, 'content-type': 'application/json', 'x-forwarded-for': 'form-' + ip++ } }, res);
    return res;
  };
  try {
    assert.equal((await post({ type: 'contact', name: 'Ada', email: 'a@b.co', message: 'Merhaba, bir sorum var.' }, 'https://evil.example')).statusCode, 403);
    assert.equal((await post({ type: 'contact', name: 'Ada', email: 'a@b.co', message: 'Merhaba, bir sorum var.' })).statusCode, 200);
    assert.deepEqual(store.calls.at(-1).insert, { name: 'Ada', email: 'a@b.co', message: 'Merhaba, bir sorum var.' });
    const before = store.calls.length;
    assert.equal((await post({ type: 'contact', name: 'Ada', email: 'a@b.co', message: 'x', website: 'bot' })).statusCode, 200);
    assert.equal(store.calls.length, before, 'bot kaydı veritabanına yazılmaz');
    await post({ type: 'newsletter', email: 'a@b.co', consent: true });
    assert.equal(store.calls.at(-1).options.ignoreDuplicates, true);
  } finally { Object.assign(formDeps, original); }
});

test('stok uç noktası yalnızca satılabilir adedi döndürür', async () => {
  const original = { ...inventoryDeps };
  inventoryDeps.getStore = () => fakeStore({ tables: { inventory: { data: [{ product_id: 'k1', stock: 4, reserved: 1 }, { product_id: 'k2', stock: 1, reserved: 3 }], error: null } } });
  try {
    const res = fakeResponse();
    await inventory({ method: 'GET' }, res);
    assert.deepEqual(res.body, { stock: { k1: 3, k2: 0 } });
    inventoryDeps.getStore = () => null;
    const off = fakeResponse();
    await inventory({ method: 'GET' }, off);
    assert.equal(off.statusCode, 503);
  } finally { Object.assign(inventoryDeps, original); }
});
