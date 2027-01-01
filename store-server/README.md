# WERUDS Beats store server

The small server behind checkout on werudsbeats.com. It runs on Cloudflare (a Worker), takes no card details itself, and does four things:

| Address | What it does |
| --- | --- |
| `POST /api/checkout` | Prices the cart from its own price list, then sends the buyer to Stripe's payment page |
| `POST /api/webhook` | Stripe reports a cleared payment; the order is saved to the `werudsbeats-orders` database |
| `GET /thanks` | The page buyers land on after paying, with their download links |
| `GET /api/download` | Hands over one file from the private bucket if the link is valid |

Status: built and tested with stand-ins for Stripe, the database and the bucket. **Not deployed, and not yet run against real Stripe.** The first real run is the test-card purchase in step 7.

## How it keeps buyers and beats safe

- **Prices are set here, not in the browser.** The site sends only beat and license ids. Editing the page cannot change a price.
- **Checkout only starts from werudsbeats.com.** Requests from any other site are refused.
- **Orders are recorded from Stripe's signed message**, so nobody can fake a payment. Old or replayed messages are refused.
- **Masters stay in a private bucket.** Files leave only through links that are signed, tied to one purchased file, and stop working after 24 hours. Each beat has a download limit of 15.
- **A buyer gets only what their license includes.** An MP3 lease cannot fetch the WAV or stems.
- **An exclusive can be sold once.**
- **Very little personal data is kept:** name, email and what was bought. No card numbers, no passwords, no accounts.

## Set-up (MJ at his computer, about 30 minutes)

Secrets are typed by MJ only. They never go in this folder, in chat or in a doc.

1. Cloudflare dashboard: turn on R2, then create a bucket named `werudsbeats-masters`. Leave public access **off**.
2. Upload the untagged masters as `masters/<beat id>/<beat id>.mp3`, `.wav` and `.zip` (stems). Beat ids are in `src/catalog.js`: `calmly`, `didyousay`.
3. In this folder: `npx wrangler login`, then `npx wrangler d1 execute werudsbeats-orders --remote --file schema.sql`.
4. Type the three secrets (start with Stripe **test** keys):
   - `npx wrangler secret put STRIPE_SECRET_KEY`
   - `npx wrangler secret put DOWNLOAD_SECRET` (any long random text; a password manager can make one)
   - `npx wrangler secret put STRIPE_WEBHOOK_SECRET` (from step 6)
5. `npx wrangler deploy`, then give it the address `store.werudsbeats.com` (Workers, Settings, Domains and Routes).
6. Stripe dashboard, Developers, Webhooks: add `https://store.werudsbeats.com/api/webhook` for the event `checkout.session.completed`. Copy its signing secret into step 4.
7. Set `STORE_API='https://store.werudsbeats.com'` in `index.html` on a branch, and buy a beat with Stripe test card 4242 4242 4242 4242. Check the thanks page, each download, and the order row in the database.
8. Swap the two Stripe secrets for the live ones, add the live webhook, and merge the `STORE_API` change.

## Adding a beat

Add it to `BEATS` in `src/catalog.js` and to the list in `index.html` with the same id, upload its masters, then `npx wrangler deploy`.

## Tests

`npm test` (needs Node 22 or newer). They check that the server's total matches the site's cart for every cart of up to four beats, and that tampered carts, forged payments, and altered, expired or over-limit download links are refused.

## Known gaps

- Buyers get their files on the thanks page and a receipt from Stripe, but no email from us with the links. Add that when Omnisend is connected.
- Refunds are handled by hand in Stripe; a refund does not switch off that order's links.
- Add a Cloudflare rate-limiting rule on `/api/*` once the address is live.
- Two people paying for the same exclusive at the same moment is not handled. No exclusive-only beats are listed yet.
