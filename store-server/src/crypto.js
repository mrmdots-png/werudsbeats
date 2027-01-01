const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

/* Compare without leaking where two strings differ. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* Stripe signs every webhook: "t=<time>,v1=<signature>" over "<time>.<body>". Reject anything unsigned or older than 5 minutes. */
export async function verifyStripeSignature(body, header, secret, nowSec = Math.floor(Date.now() / 1000), toleranceSec = 300) {
  if (!header || !secret) return false;
  let t = null; const sigs = [];
  for (const part of header.split(',')) {
    const [k, v] = part.split('=', 2);
    if (k === 't') t = v; else if (k === 'v1') sigs.push(v);
  }
  if (!t || !/^\d+$/.test(t) || !sigs.length) return false;
  if (Math.abs(nowSec - Number(t)) > toleranceSec) return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  return sigs.some((s) => safeEqual(s, expected));
}

/* Download links: "<order item id>.<file kind>.<expiry>.<signature>". They stop working at the expiry time
   and cannot be altered to point at another file. */
export async function signDownload(secret, itemId, kind, expSec) {
  const payload = `${itemId}.${kind}.${expSec}`;
  return `${payload}.${await hmacHex(secret, payload)}`;
}
export async function readDownload(secret, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string' || token.length > 200) return null;
  const m = /^(\d+)\.(mp3|wav|stems)\.(\d+)\.([0-9a-f]{64})$/.exec(token);
  if (!m) return null;
  const expected = await hmacHex(secret, `${m[1]}.${m[2]}.${m[3]}`);
  if (!safeEqual(m[4], expected)) return null;
  if (Number(m[3]) < nowSec) return null;
  return { itemId: Number(m[1]), kind: m[2], exp: Number(m[3]) };
}
