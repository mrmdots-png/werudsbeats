/* Runs the whole server in Node with a stand-in database, bucket and Stripe. No real keys, no network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';
import { priceCart, TIERS } from '../src/catalog.js';
import { hmacHex, verifyStripeSignature, signDownload, readDownload } from '../src/crypto.js';

const SITE = 'https://werudsbeats.com', API = 'https://store.werudsbeats.com';
function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    sql, args, bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
  });
  const DB = { prepare: (sql) => stmt(sql), batch: async (list) => { for (const s of list) db.prepare(s.sql).run(...s.args); } };
  const files = new Map([['masters/calmly/calmly.mp3', 'MP3DATA'], ['masters/calmly/calmly.wav', 'WAVDATA']]);
  const BEATS = { get: async (k) => (files.has(k) ? { body: files.get(k), size: files.get(k).length } : null) };
  return { DB, BEATS, db, SITE_URL: SITE, STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake', DOWNLOAD_SECRET: 'dl_fake_secret' };
}
let stripeCalls = [], sessions = {};
globalThis.fetch = async (url, init) => {
  stripeCalls.push({ url, init });
  assert.ok(String(url).startsWith('https://api.stripe.com/'), 'server may only call Stripe');
  assert.equal(init.headers.Authorization, 'Bearer sk_test_fake');
  if (init.method === 'POST') return Response.json({ id: 'cs_test_abc1234567890', url: 'https://checkout.stripe.com/c/pay/cs_test_abc1234567890' });
  const id = String(url).split('/').pop();
  return sessions[id] ? Response.json(sessions[id]) : Response.json({ error: {} }, { status: 404 });
};
const post = (env, cart, { origin = SITE, wav = '0', key = 'abcd1234-key' } = {}) => worker.fetch(new Request(`${API}/api/checkout`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin ? { Origin: origin } : {}) },
  body: new URLSearchParams({ cart: JSON.stringify(cart), wav, key }).toString() }), env);
const paidSession = (items, extra = {}) => ({ id: 'cs_test_abc1234567890', payment_status: 'paid', amount_total: 1999, currency: 'usd',
  customer_details: { email: 'buyer@example.com', name: 'Test Buyer' }, metadata: { items }, ...extra });

/* The site's own cart maths, copied from index.html, to prove the server charges what the cart shows. */
function sitePrice(cart, wavBump) {
  const LIC = { mp3: 29.99, wav: 49.99, stems: 99.99, excl: 499 };
  const priceOf = (c) => { let l = c.tier; if (wavBump && l === 'mp3') l = 'wav'; if (l === 'mp3' && c.beat === 'calmly') return 19.99; return LIC[l]; };
  const leases = cart.map((c, i) => ({ i, p: priceOf(c), ex: c.tier === 'excl' })).filter((x) => !x.ex).sort((a, b) => a.p - b.p);
  const free = new Set(leases.slice(0, Math.floor(leases.length / 3)).map((x) => x.i));
  let total = 0; cart.forEach((c, i) => { if (!free.has(i)) total += priceOf(c); });
  return Math.round(total * 100);
}

test('server total matches the site cart for every small cart', () => {
  const opts = []; for (const beat of ['calmly', 'didyousay']) for (const tier of ['mp3', 'wav', 'stems']) opts.push({ beat, tier });
  let n = 0;
  const walk = (cart) => { if (cart.length) for (const wav of [false, true]) { assert.equal(priceCart(cart, wav).total, sitePrice(cart, wav), JSON.stringify({ cart, wav })); n++; }
    if (cart.length < 4) for (const o of opts) walk([...cart, o]); };
  walk([]); assert.ok(n > 3000);
});

test('tampered carts are refused', () => {
  for (const bad of [null, [], 'x', [{ beat: 'calmly', tier: 'mp3', price: 1 }, { beat: 'nope', tier: 'mp3' }], [{ beat: 'calmly', tier: 'free' }],
    [{ beat: '__proto__', tier: 'mp3' }], [{ beat: 'calmly', tier: 'constructor' }], [{ beat: 'calmly', tier: 'excl' }], Array(11).fill({ beat: 'calmly', tier: 'mp3' })])
    assert.throws(() => priceCart(bad, false));
  assert.equal(priceCart([{ beat: 'calmly', tier: 'mp3', price: 1, cents: 1 }], false).total, 1999, 'a price sent by the browser is ignored');
});

test('checkout only from the store, prices set by the server', async () => {
  const env = makeEnv(); stripeCalls = [];
  assert.equal((await post(env, [{ beat: 'calmly', tier: 'mp3' }], { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(env, [{ beat: 'calmly', tier: 'mp3' }], { origin: null })).status, 403);
  assert.equal((await post(env, [{ beat: 'calmly', tier: 'mp3' }], { key: '../x' })).status, 400);
  assert.equal((await post(env, [{ beat: 'hax', tier: 'mp3' }])).status, 400);
  assert.equal(stripeCalls.length, 0, 'Stripe is never called for a refused request');
  const r = await post(env, [{ beat: 'calmly', tier: 'mp3' }, { beat: 'didyousay', tier: 'mp3' }, { beat: 'didyousay', tier: 'wav' }]);
  assert.equal(r.status, 303); assert.ok(r.headers.get('Location').startsWith('https://checkout.stripe.com/'));
  const sent = new URLSearchParams(stripeCalls[0].init.body);
  assert.equal(stripeCalls[0].init.headers['Idempotency-Key'], 'co_abcd1234-key');
  assert.equal(sent.get('line_items[0][price_data][unit_amount]'), '2999');
  assert.equal(sent.get('line_items[1][price_data][unit_amount]'), '4999');
  assert.equal(sent.get('line_items[2][quantity]'), null, 'the free third lease is not charged');
  assert.match(sent.get('line_items[0][price_data][product_data][description]'), /Calmly/);
  assert.equal(sent.get('metadata[items]'), 'calmly:mp3:0,didyousay:mp3:2999,didyousay:wav:4999');
  assert.equal(sent.get('success_url'), `${API}/thanks?session_id={CHECKOUT_SESSION_ID}`);
});

test('webhook: only Stripe-signed, recent messages are accepted', async () => {
  const env = makeEnv(); const t = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: paidSession('calmly:wav:4999') } });
  const send = (sig) => worker.fetch(new Request(`${API}/api/webhook`, { method: 'POST', headers: sig ? { 'Stripe-Signature': sig } : {}, body }), env);
  assert.equal((await send(null)).status, 400);
  assert.equal((await send(`t=${t},v1=${'0'.repeat(64)}`)).status, 400);
  assert.equal((await send(`t=${t},v1=${await hmacHex('whsec_wrong', `${t}.${body}`)}`)).status, 400);
  const old = t - 3600; assert.equal((await send(`t=${old},v1=${await hmacHex('whsec_fake', `${old}.${body}`)}`)).status, 400, 'replayed old message');
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0);
  const good = `t=${t},v1=${await hmacHex('whsec_fake', `${t}.${body}`)}`;
  assert.equal((await send(good)).status, 200); assert.equal((await send(good)).status, 200);
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 1, 'same payment twice records one order');
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM order_items').get().n, 1);
  assert.equal(await verifyStripeSignature(body, good, ''), false);
});

test('thanks page and downloads', async () => {
  const env = makeEnv();
  sessions = { cs_test_abc1234567890: paidSession('calmly:wav:4999'), cs_test_unpaid12345678: { ...paidSession('calmly:wav:4999'), id: 'cs_test_unpaid12345678', payment_status: 'unpaid' } };
  const get = (path) => worker.fetch(new Request(API + path), env);
  assert.equal((await get('/thanks?session_id=<script>')).status, 400);
  assert.equal((await get('/thanks?session_id=cs_test_doesnotexist123')).status, 404);
  assert.equal((await get('/thanks?session_id=cs_test_unpaid12345678')).status, 402);
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM orders').get().n, 0, 'an unpaid session gets nothing');
  const r = await get('/thanks?session_id=cs_test_abc1234567890'); assert.equal(r.status, 200);
  const html = await r.text(); const links = [...html.matchAll(/href="(\/api\/download\?t=[^"]+)"/g)].map((m) => m[1]);
  assert.equal(links.length, 2, 'a WAV lease gets MP3 and WAV');
  const d = await get(links[1]); assert.equal(d.status, 200); assert.equal(await d.text(), 'WAVDATA');
  assert.match(d.headers.get('Content-Disposition'), /attachment; filename="Calmly \(prod\. MDOTS\)\.wav"/);
  // A WAV buyer cannot reach the stems, even with a correctly signed link for them.
  const exp = Math.floor(Date.now() / 1000) + 600;
  assert.equal((await get(`/api/download?t=${await signDownload('dl_fake_secret', 1, 'stems', exp)}`)).status, 403);
  // Altered, forged and expired links are refused.
  const tok = links[0].split('t=')[1];
  assert.equal((await get(`/api/download?t=${tok.replace(/^1\./, '2.')}`)).status, 403);
  assert.equal((await get(`/api/download?t=${tok.replace('.mp3.', '.wav.')}`)).status, 403);
  assert.equal((await get(`/api/download?t=${await signDownload('guess', 1, 'mp3', exp)}`)).status, 403);
  assert.equal((await get(`/api/download?t=${await signDownload('dl_fake_secret', 1, 'mp3', exp - 700)}`)).status, 403);
  assert.equal(await readDownload('dl_fake_secret', `1.mp3.${exp}.${'a'.repeat(64)}`), null);
  assert.equal((await get('/api/download')).status, 403);
  // Download limit.
  env.db.prepare('UPDATE order_items SET downloads = 15').run();
  assert.equal((await get(links[0])).status, 429);
  // Old orders stop handing out links.
  env.db.prepare('UPDATE orders SET created_at = created_at - 31*86400').run();
  assert.equal((await get('/thanks?session_id=cs_test_abc1234567890')).status, 410);
});

test('an exclusive can only be sold once; unknown paths and missing keys are closed', async () => {
  const env = makeEnv();
  env.db.prepare("INSERT INTO orders (session_id, amount_total, currency, created_at) VALUES ('cs_test_x', 1, 'usd', 1)").run();
  sessions = { cs_test_abc1234567890: paidSession('calmly:excl:49900') };
  assert.ok(TIERS.excl.exclusive);
  await worker.fetch(new Request(`${API}/thanks?session_id=cs_test_abc1234567890`), env);
  await worker.fetch(new Request(`${API}/thanks?session_id=cs_test_abc1234567890`), env);
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM exclusives').get().n, 1);
  assert.equal((await worker.fetch(new Request(`${API}/admin`), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`${API}/api/checkout`), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`${API}/thanks`), { ...env, DOWNLOAD_SECRET: '' })).status, 503);
  const r = await worker.fetch(new Request(`${API}/thanks?session_id=x`), env);
  assert.equal(r.headers.get('X-Frame-Options'), 'DENY'); assert.ok(r.headers.get('Content-Security-Policy'));
});
