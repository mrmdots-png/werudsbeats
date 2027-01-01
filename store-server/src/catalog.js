/* Prices live here, on the server. The browser only sends beat and license ids,
   so nobody can change a price by editing the page. Keep in step with index.html. */
export const BEATS = {
  calmly:    { title: 'Calmly',             exclusiveOnly: false },
  didyousay: { title: 'Did You Say To Her', exclusiveOnly: false },
};
export const TIERS = {
  mp3:   { name: 'MP3 lease',      cents: 2999,  files: ['mp3'] },
  wav:   { name: 'WAV lease',      cents: 4999,  files: ['mp3', 'wav'] },
  stems: { name: 'Trackout lease', cents: 9999,  files: ['mp3', 'wav', 'stems'] },
  excl:  { name: 'Exclusive',      cents: 49900, files: ['mp3', 'wav', 'stems'], exclusive: true },
};
export const FILES = {
  mp3:   { ext: 'mp3', type: 'audio/mpeg',      label: 'MP3' },
  wav:   { ext: 'wav', type: 'audio/wav',       label: 'WAV' },
  stems: { ext: 'zip', type: 'application/zip', label: 'Stems (zip)' },
};
export const BEAT_OF_THE_WEEK = { beat: 'calmly', cents: 1999 };
export const MAX_ITEMS = 10;

/* Same rules as the cart on the site: the WAV upgrade turns MP3 leases into WAV leases,
   Beat of the Week applies to its MP3 lease, and every third lease (the cheapest) is free. */
export function priceCart(cart, wavUpgrade) {
  if (!Array.isArray(cart) || cart.length < 1 || cart.length > MAX_ITEMS) throw new Error('bad_cart');
  const items = cart.map((c) => {
    if (!c || typeof c.beat !== 'string' || typeof c.tier !== 'string') throw new Error('bad_cart');
    if (!Object.hasOwn(BEATS, c.beat) || !Object.hasOwn(TIERS, c.tier)) throw new Error('bad_cart');
    const beat = BEATS[c.beat];
    let tierId = c.tier;
    if (!!TIERS[tierId].exclusive !== !!beat.exclusiveOnly) throw new Error('bad_cart');
    if (wavUpgrade && tierId === 'mp3') tierId = 'wav';
    const tier = TIERS[tierId];
    let cents = tier.cents;
    if (tierId === 'mp3' && c.beat === BEAT_OF_THE_WEEK.beat) cents = BEAT_OF_THE_WEEK.cents;
    return { beat: c.beat, tier: tierId, title: beat.title, tierName: tier.name, cents, free: false };
  });
  const leases = items.map((it, i) => ({ i, cents: it.cents })).filter((x) => !TIERS[items[x.i].tier].exclusive)
    .sort((a, b) => a.cents - b.cents || a.i - b.i);
  for (const x of leases.slice(0, Math.floor(leases.length / 3))) items[x.i].free = true;
  const total = items.reduce((s, it) => s + (it.free ? 0 : it.cents), 0);
  return { items, total };
}
