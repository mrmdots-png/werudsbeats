/* WERUDS Beats store server (Cloudflare Worker).
   - POST /api/checkout  prices the cart here, then sends the buyer to Stripe's payment page
   - POST /api/webhook   Stripe tells us a payment cleared; we record the order
   - GET  /thanks        the page buyers land on after paying, with their download links
   - GET  /api/download  hands over one file from the private bucket if the link is valid
   No card details ever touch this server. Secrets are set with "wrangler secret put", never in code. */
import { BEATS, TIERS, FILES, priceCart } from './catalog.js';
import { verifyStripeSignature, signDownload, readDownload } from './crypto.js';

const LINK_HOURS = 24;          // each download link works this long
const ORDER_DAYS = 30;          // the thanks page keeps handing out fresh links this long
const MAX_DOWNLOADS = 15;       // per purchased beat, across all its files
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000',
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const now = () => Math.floor(Date.now() / 1000);

function page(title, bodyHtml, status = 200, siteUrl = '/') {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · WERUDS Beats</title>
<style>body{margin:0;background:#130b19;color:#f4ecf8;font:17px/1.5 system-ui,sans-serif}main{max-width:560px;margin:0 auto;padding:32px 20px}
h1{font-size:26px}a{color:#d877f8}.f{display:block;margin:8px 0;padding:14px 16px;border-radius:12px;background:#2a1836;text-decoration:none;font-weight:600}
.n{color:#b9a8c4;font-size:15px}</style></head><body><main><h1>${esc(title)}</h1>${bodyHtml}
<p class="n"><a href="${esc(siteUrl)}">Back to WERUDS Beats</a></p></main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS,
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" } });
}
const fail = (env, status, msg) => page('Something went wrong', `<p>${esc(msg)}</p><p class="n">Nothing was charged on this step. Need help? Email widenout@blueprintpalace.com.</p>`, status, env.SITE_URL);

async function stripe(env, method, path, params, idempotencyKey) {
  const headers = { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const r = await fetch(`https://api.stripe.com${path}`, { method, headers, body: params ? params.toString() : undefined });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data) throw new Error(`stripe_${r.status}`);
  return data;
}

/* ---------- checkout ---------- */
async function checkout(request, env, url) {
  // Only the store's own pages may start a checkout.
  if (request.headers.get('Origin') !== new URL(env.SITE_URL).origin) return fail(env, 403, 'Please start checkout from werudsbeats.com.');
  const type = request.headers.get('Content-Type') || '';
  if (!type.includes('application/x-www-form-urlencoded')) return fail(env, 400, 'That checkout request could not be read.');
  const raw = await request.text();
  if (raw.length > 8000) return fail(env, 400, 'That cart is too large.');
  const form = new URLSearchParams(raw);
  const key = form.get('key') || '';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(key)) return fail(env, 400, 'That checkout request could not be read.');
  let priced;
  try { priced = priceCart(JSON.parse(form.get('cart') || 'null'), form.get('wav') === '1'); }
  catch { return fail(env, 400, 'Something in that cart is not for sale. Please go back and add your beats again.'); }

  // An exclusive beat can be sold once, ever.
  for (const it of priced.items) {
    if (!TIERS[it.tier].exclusive) continue;
    const sold = await env.DB.prepare('SELECT 1 FROM exclusives WHERE beat = ?').bind(it.beat).first();
    if (sold) return fail(env, 409, `${it.title} has already been sold as an exclusive.`);
  }

  const paid = priced.items.filter((it) => !it.free), free = priced.items.filter((it) => it.free);
  const p = new URLSearchParams();
  p.set('mode', 'payment');
  p.set('success_url', `${url.origin}/thanks?session_id={CHECKOUT_SESSION_ID}`);
  p.set('cancel_url', `${env.SITE_URL}/#crate`);
  paid.forEach((it, i) => {
    p.set(`line_items[${i}][quantity]`, '1');
    p.set(`line_items[${i}][price_data][currency]`, 'usd');
    p.set(`line_items[${i}][price_data][unit_amount]`, String(it.cents));
    p.set(`line_items[${i}][price_data][product_data][name]`, `${it.title} · ${it.tierName}`);
  });
  if (free.length) p.set('line_items[0][price_data][product_data][description]',
    `Also included free (buy 2 leases, get 1): ${free.map((it) => `${it.title} · ${it.tierName}`).join(', ')}`.slice(0, 480));
  // What was bought rides along with the payment, so the order is recorded from Stripe's copy, not the browser's.
  p.set('metadata[items]', priced.items.map((it) => `${it.beat}:${it.tier}:${it.free ? 0 : it.cents}`).join(','));
  p.set('metadata[agreed]', 'license and refund policy');
  let session;
  try { session = await stripe(env, 'POST', '/v1/checkout/sessions', p, `co_${key}`); }
  catch { return fail(env, 502, 'The payment page could not be opened. Please try again in a minute.'); }
  if (typeof session.url !== 'string' || !session.url.startsWith('https://checkout.stripe.com/')) return fail(env, 502, 'The payment page could not be opened.');
  return new Response(null, { status: 303, headers: { Location: session.url, ...SECURITY_HEADERS } });
}

/* ---------- recording a paid order (safe to run twice for the same payment) ---------- */
function itemsFromMetadata(session) {
  const out = [];
  for (const part of String(session?.metadata?.items || '').split(',')) {
    const m = /^([a-z0-9]+):([a-z0-9]+):(\d+)$/.exec(part);
    if (!m || !Object.hasOwn(BEATS, m[1]) || !Object.hasOwn(TIERS, m[2])) continue;
    out.push({ beat: m[1], tier: m[2], cents: Number(m[3]) });
  }
  return out;
}
async function fulfill(env, session) {
  if (!session || session.payment_status !== 'paid' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(session.id || '')) return null;
  const items = itemsFromMetadata(session);
  if (!items.length) return null;
  await env.DB.prepare('INSERT OR IGNORE INTO orders (session_id, email, name, amount_total, currency, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(session.id, session.customer_details?.email || null, session.customer_details?.name || null,
      Number(session.amount_total) || 0, String(session.currency || 'usd'), now()).run();
  const order = await env.DB.prepare('SELECT id, created_at FROM orders WHERE session_id = ?').bind(session.id).first();
  const stmts = items.map((it, i) => env.DB.prepare('INSERT OR IGNORE INTO order_items (order_id, line_no, beat, tier, price_cents) VALUES (?, ?, ?, ?, ?)')
    .bind(order.id, i, it.beat, it.tier, it.cents));
  for (const it of items) if (TIERS[it.tier].exclusive) stmts.push(env.DB.prepare('INSERT OR IGNORE INTO exclusives (beat, order_id) VALUES (?, ?)').bind(it.beat, order.id));
  await env.DB.batch(stmts);
  return order;
}

async function webhook(request, env) {
  const body = await request.text();
  const ok = await verifyStripeSignature(body, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET);
  if (!ok) return new Response('bad signature', { status: 400, headers: SECURITY_HEADERS });
  let event; try { event = JSON.parse(body); } catch { return new Response('bad body', { status: 400, headers: SECURITY_HEADERS }); }
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') await fulfill(env, event.data?.object);
  return new Response('ok', { headers: SECURITY_HEADERS });
}

/* ---------- thanks page ---------- */
async function thanks(env, url) {
  const id = url.searchParams.get('session_id') || '';
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return fail(env, 400, 'That order link is not valid.');
  let session; try { session = await stripe(env, 'GET', `/v1/checkout/sessions/${id}`); } catch { return fail(env, 404, 'We could not find that order.'); }
  const order = await fulfill(env, session);
  if (!order) return page('Payment not finished', '<p>This payment has not cleared yet. If you just paid, refresh this page in a minute.</p>', 402, env.SITE_URL);
  if (now() - order.created_at > ORDER_DAYS * 86400) return page('Links expired', '<p>These download links have expired. Email widenout@blueprintpalace.com from the address you bought with and MJ will send fresh ones.</p>', 410, env.SITE_URL);
  const { results } = await env.DB.prepare('SELECT id, beat, tier FROM order_items WHERE order_id = ? ORDER BY line_no').bind(order.id).all();
  const exp = now() + LINK_HOURS * 3600;
  let html = '<p>Thank you. Your files are below. Save them now: these links work for 24 hours, and you can come back to this page for fresh ones for 30 days.</p>';
  for (const it of results) {
    html += `<h2 style="font-size:19px;margin:22px 0 4px">${esc(BEATS[it.beat].title)} <span class="n">· ${esc(TIERS[it.tier].name)}</span></h2>`;
    for (const kind of TIERS[it.tier].files) {
      const t = await signDownload(env.DOWNLOAD_SECRET, it.id, kind, exp);
      html += `<a class="f" href="/api/download?t=${t}">Download ${esc(FILES[kind].label)}</a>`;
    }
  }
  html += '<p class="n">Your license is the No-Surprises License on werudsbeats.com. Your Stripe receipt is your proof of purchase. Questions? Reply to it or email widenout@blueprintpalace.com.</p>';
  return page('Your beats are ready', html, 200, env.SITE_URL);
}

/* ---------- download ---------- */
async function download(env, url) {
  const tok = await readDownload(env.DOWNLOAD_SECRET, url.searchParams.get('t'));
  if (!tok) return fail(env, 403, 'This download link has expired or is not valid. Open your order page again for a fresh one.');
  const item = await env.DB.prepare('SELECT id, beat, tier, downloads FROM order_items WHERE id = ?').bind(tok.itemId).first();
  if (!item || !Object.hasOwn(BEATS, item.beat) || !TIERS[item.tier]?.files.includes(tok.kind)) return fail(env, 403, 'This download link is not valid.');
  if (item.downloads >= MAX_DOWNLOADS) return fail(env, 429, 'This beat has reached its download limit. Email widenout@blueprintpalace.com and MJ will sort it out.');
  const f = FILES[tok.kind];
  const obj = await env.BEATS.get(`masters/${item.beat}/${item.beat}.${f.ext}`);
  if (!obj) return fail(env, 404, 'That file is not ready yet. Email widenout@blueprintpalace.com and MJ will send it.');
  await env.DB.prepare('UPDATE order_items SET downloads = downloads + 1 WHERE id = ?').bind(item.id).run();
  const name = `${BEATS[item.beat].title.replace(/[^A-Za-z0-9 ]/g, '')} (prod. MDOTS).${f.ext}`;
  return new Response(obj.body, { headers: { ...SECURITY_HEADERS, 'Content-Type': f.type, 'Content-Disposition': `attachment; filename="${name}"`,
    ...(obj.size != null ? { 'Content-Length': String(obj.size) } : {}) } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET || !env.DOWNLOAD_SECRET || !env.SITE_URL) return new Response('not configured', { status: 503, headers: SECURITY_HEADERS });
      if (request.method === 'POST' && url.pathname === '/api/checkout') return await checkout(request, env, url);
      if (request.method === 'POST' && url.pathname === '/api/webhook') return await webhook(request, env);
      if (request.method === 'GET' && url.pathname === '/thanks') return await thanks(env, url);
      if (request.method === 'GET' && url.pathname === '/api/download') return await download(env, url);
      return new Response('not found', { status: 404, headers: SECURITY_HEADERS });
    } catch {
      // Never show internal details to a visitor.
      return fail(env, 500, 'The store hit a snag. Please try again in a minute.');
    }
  },
};
