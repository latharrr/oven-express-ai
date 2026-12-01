# Oven Xpress AI

WhatsApp ordering bot and owner dashboard for Oven Xpress (since 2008). It's one Node process with one SQLite file and one `.env`, and it doesn't depend on any other project.

- **Customers** say hi on WhatsApp, pick the outlet (BH11 for now), browse the menu as list messages or type their order ("2 margherita family and one oreo krusher"), choose pickup or delivery inside BH11, confirm, and pay inside WhatsApp (Review and pay) or, as a fallback, with a Razorpay link. After that they get status updates.
- **The owner** logs in to `/admin` on a phone. The dashboard shows orders newest first, with buttons for Preparing, Ready for pickup, Out for delivery, Delivered and Cancel (with a reason). It also has a message box (only within WhatsApp's 24-hour window), a sound alert for new paid orders, sold-out toggles, and a WhatsApp alert to `OWNER_PHONE`.

The original build brief is in [`docs/BUILD_PROMPT.md`](docs/BUILD_PROMPT.md).

## How it decides things

| Part | Who owns it |
|---|---|
| Menu items and prices | `data/menu.json` only. Never edited by code. |
| Cart, totals, payment amount | Code (`src/cart.ts`). Prices are recomputed from the menu at every step. |
| Understanding free text | Claude Haiku (`src/nlu.ts`). It sees menu ids and names (no prices) and the cart, and returns JSON intents with a 400-token cap. Any item id it returns that isn't on the menu is dropped, and any model text that mentions money is thrown away. |
| Conversation flow | A state machine in code (`src/bot.ts`). Taps never call Claude. |
| Paid or not | Only a signed webhook with the exact amount (WhatsApp payment status or Razorpay `payment_link.paid`), or the backup sweeper asking Meta or Razorpay directly. Whichever arrives first marks the order paid; any later one is a no-op or an owner refund alert. Never the customer's word. |

Order states: `placed → awaiting_payment → paid → preparing → ready (pickup) | out_for_delivery (delivery) → delivered`, plus `expired` (link timed out, a new link is allowed) and `cancelled`. Moves are guarded in `src/orders.ts`, and every change is written to `order_events`.

## Run locally

Needs Node 24.2 or newer. TypeScript runs directly, with no build step.

```bash
npm install
cp .env.example .env          # fill it in (see below)
npm run hash-password         # paste the printed OWNER_PASSWORD_HASH into .env
openssl rand -hex 32          # paste as SESSION_SECRET
npm test                      # cart maths, signatures, states, idempotency, flows, HTTP
npm run dev                   # http://localhost:3000/admin
```

Meta and Razorpay need a public HTTPS URL for webhooks. For local testing, use a tunnel (for example `cloudflared tunnel --url http://localhost:3000`) and use that URL below.

## 1. Meta (WhatsApp Cloud API)

1. At developers.facebook.com, create an app of type **Business** and add the **WhatsApp** product.
2. In **WhatsApp → API Setup**, add and verify the outlet's number. Copy the **Phone number ID** into `WA_PHONE_NUMBER_ID`.
3. Get a permanent token. In Business Settings → System users, create a system user, assign the app and the WhatsApp account, and generate a token with `whatsapp_business_messaging` and `whatsapp_business_management`. Put it in `WA_TOKEN`. The 24-hour test token expires.
4. Copy **App settings → Basic → App secret** into `WA_APP_SECRET`. Every webhook is checked against it.
5. In **WhatsApp → Configuration → Webhook**:
   - Callback URL: `https://YOUR-DOMAIN/webhooks/whatsapp`
   - Verify token: the same random string as `WA_VERIFY_TOKEN`
   - Subscribe to the **messages** field.
6. **Owner alerts outside 24 hours.** WhatsApp only allows free text to a number that wrote to you in the last 24 hours. To make new-order alerts reach the owner at any time, create a **Utility** template (for example `owner_alert`, body `Oven Xpress: {{1}}`), wait for approval, and set `OWNER_ALERT_TEMPLATE=owner_alert`. Without it, the owner should message the bot number once a day.

## 2. Razorpay (test mode first)

1. In the Razorpay dashboard, switch to **Test Mode**. Under **Account & Settings → API Keys**, generate a key pair and put it in `RAZORPAY_KEY_ID` (`rzp_test_…`) and `RAZORPAY_KEY_SECRET`.
2. Under **Webhooks → Add new webhook**:
   - URL: `https://YOUR-DOMAIN/webhooks/razorpay`
   - Secret: a random string, also set as `RAZORPAY_WEBHOOK_SECRET`
   - Events: `payment_link.paid` and `payment_link.expired`
3. Test a payment. Place an order on WhatsApp, open the link, choose UPI and pay with `success@razorpay`. The customer gets "being prepared", and the dashboard beeps (tap 🔕 once to turn sound on).
4. Notes:
   - Razorpay doesn't support UPI-only links in test mode, so test links show the standard checkout. With `PAYMENTS_LIVE=true`, links are UPI-only.
   - Links expire after `PAYMENT_LINK_MINUTES` (20, and Razorpay's minimum is 15). The customer then gets a "New payment link" button.
   - A webhook that arrives twice never confirms twice (`webhook_events` table plus the state guard). A webhook that never arrives is covered by the sweeper, which asks Razorpay once a minute about overdue links.

**Going live (the owner's decision):** create live keys and a live-mode webhook with the same URL and events, then set `PAYMENTS_LIVE=true` with the `rzp_live_` keys. The app refuses to start if the keys don't match the flag.

## 3. Pay inside WhatsApp (WhatsApp Payments API, India)

When `WA_PAYMENT_CONFIG` is set, **Confirm & pay** sends an in-chat order card (`order_details`, "Review and pay"), and the customer pays without leaving WhatsApp. Razorpay processes the payment as the payment gateway.

What the code does:
- Each payment request gets a reference id `OX1001-1`, `OX1001-2` and so on. It's unique per message, as Meta requires.
- The card's items, quantities, subtotal, delivery and total all come from the priced cart. Tax is sent as ₹0 with "Included in prices", because menu prices are tax-inclusive.
- **Fallback.** The bot sends a normal Razorpay link instead when `WA_PAYMENT_CONFIG` is empty, when the outlet has no `address` in `data/outlets.json`, or when Meta rejects the card for any reason.
- **Payment updates** arrive on the same `/webhooks/whatsapp` URL, as `statuses[]` entries with `type: "payment"`.
  - Captured and success: the order is paid, and the usual "being prepared" message and dashboard alert go out. The in-chat card is also moved to *processing*, and later to *completed*.
  - Failed attempt: the order stays open, and the customer gets one short "didn't go through" message with **Pay by link** and **Cancel order** buttons. The dashboard shows "Payment failed".
  - Each update is checked against a real pending order: the reference id, the customer's phone and the exact amount in INR. Repeats are ignored.
- **Expiry.** The card expires after `PAYMENT_LINK_MINUTES`. The sweeper then checks Meta's payment lookup API, marks the order paid if it was, or expired with a "New payment link" button.
- **Cancel.** Cancelling an unpaid order sends a *canceled* order status, so the card can't be paid any more.

**What you must do outside the code (one time):**
1. **Meta checks** (from Meta's payments checklist):
   - The business is verified in Meta Business Manager.
   - The WhatsApp number shows the verified badge.
   - The business is on a messaging tier of at least 1K a day.
   - Customer support contact details are in the WhatsApp business profile.
2. **Razorpay account.** It must be fully activated (KYC done). In-chat payments settle into the same Razorpay account and settlement schedule.
3. **Link Razorpay in WhatsApp Manager** (Meta Business Suite):
   1. Go to **Payment configuration / Direct Pay Method → Create**.
   2. Pick **Payment Gateway → Razorpay** and give it a name, for example `oven-razorpay`.
   3. When it redirects you to Razorpay, log in and allow Meta to request payments.
4. **Env.** Put the exact configuration name in `WA_PAYMENT_CONFIG`.
5. **Outlet address.** Fill in the outlet's address in `data/outlets.json`. Meta needs it on every item when no catalog is used:
   ```json
   "address": { "address_line1": "…", "city": "…", "zone_code": "PB", "postal_code": "144411", "country_code": "IN" }
   ```
   Use the outlet's real address. The values above only show the format.
6. **Webhook.** Make sure the Meta webhook is subscribed to **messages**. That subscription carries payment updates, so no new webhook or new Razorpay webhook is needed.
7. **Test.** Pay for a small real order from your own phone, then check that the dashboard shows it as paid. Neither Razorpay's nor Meta's docs say whether in-chat payments have a test mode. If they don't, this test uses real money; refund it from Razorpay.

## 4. Menu, outlets, hours

- **Menu:** `data/menu.json`, exactly as the owner verified it. Item ids come from category and name (`pizza.margherita`), so renaming an item changes its id. Names like `Dal Makhni + Rice/Butter Naan/3 Tandoori Butter Roti` or `Manchurian Dry/Gravy` make the bot ask the customer to choose. The price doesn't change. Restart after editing.
- **Photos (phase 2):** add `"image": "https://…"` to any item. The loader already reads it.
- **Outlets:** `data/outlets.json`. Today that's one outlet, BH11, with pickup and free delivery inside BH11 only. Add another object to offer another outlet in the greeting (up to 3 buttons). Set `"fee"` for a delivery charge, or `"delivery": null` for pickup only.
- **Sold out:** the dashboard's Menu tab. It applies right away, with no restart.
- **Hours:** `OPEN_HOURS` in IST. Outside these hours the bot replies that it's closed and shows the status of any active order.

## 5. Deploy (when you decide to)

Nothing is deployed yet. One container needs a persistent volume for the SQLite file and HTTPS in front of it.

```bash
docker build -t oven-xpress-ai .
docker run -d --name oven-xpress --restart unless-stopped \
  --env-file .env -e TRUST_PROXY=true \
  -v oven-data:/data -p 127.0.0.1:3000:3000 oven-xpress-ai
```

- Put Caddy or nginx in front for HTTPS (Caddy: `your-domain { reverse_proxy 127.0.0.1:3000 }`). Set `TRUST_PROXY=true` only when such a proxy exists, because the login rate limit uses the client IP.
- Run exactly **one** instance. The SQLite file, the per-customer message queue and the Claude rate limit are all per process.
- Back up the volume, for example a nightly `sqlite3 /data/oven.db ".backup /backups/oven-$(date +%F).db"`.
- After deploying, update both webhook URLs to the real domain, send "hi" from a test phone, and pay once with `success@razorpay`.

## Phase 2: Meta product catalog

The menu reaches customers through the `MenuPresenter` interface (`src/presenter.ts`). Today that's `createListPresenter`. The plan:

1. Create a Commerce Manager catalog and connect it to the WhatsApp account.
2. Sync items from `data/menu.json` with `retailer_id = item id` and `image` as the photo. Pizza sizes become separate products.
3. Add a `CatalogPresenter` that sends multi-product messages per category, falling back to the list when something fails.
4. In `server.ts`, map inbound `order` messages (`product_items[].product_retailer_id`, `quantity`) to cart lines, re-priced from `menu.json`, then continue the same checkout.

## Known limits

- In-chat payments. Meta's docs don't say whether a ₹0 tax line or a retry on the same card after a failed attempt is accepted. If Meta rejects the card, customers automatically get a Razorpay link instead, and the order's event log (`order_events` table) records `order_details_failed` with Meta's reason.

- Fixed bot text is English. Claude's replies and clarifying questions switch to Hinglish when the customer writes Hinglish.
- Status updates to a customer are skipped and logged (`notify_skipped`) if they haven't written in 24 hours.
- When an order has been paid, cancelling it doesn't refund automatically. The dashboard tells the owner to refund from Razorpay. If a customer pays an old link and a new link, the owner is alerted to refund one.
