# Build prompt: Oven Express WhatsApp ordering bot + owner dashboard

You are building an ordering bot for **Oven Xpress** (a food outlet, since 2008) and a small owner dashboard. Build it as a new agent inside the existing multi-agent WhatsApp router. Do not change Saathi's behavior or the Lathar Labs receptionist.

## Where it plugs in
- Repo: github.com/latharrr/nextgen-hackathon-saathi, server in `server/` (TypeScript, Fastify, vitest). Work on a new branch off `multi-agent-router`. Commits authored Deepanshu Lathar <deepanshulathar@gmail.com>. No force-push. Never touch `main` or tag `b5aff5c`.
- The router lives in `server/src/router/` (front desk, agents in `agents/index.ts`, `wire.ts`). An agent has an id, a title and a mode. The Oven agent exists as a shell (`ovenAgent` in `agents/index.ts`, mode `reply`). Replace its logic with the ordering flow below. Router agents reply as `*Oven Express:* ...`.
- One WhatsApp number is shared by all agents. A user picks an agent from the menu; `/switch` reopens it. Greetings go to the chosen agent.
- Webhook: `https://wa.143.lat/webhook` (nginx proxy to 127.0.0.1:3140). Sending uses the Cloud API through the router transport (`router/send.ts`). Replies are free-form text only inside the 24 hour customer window.
- Model for the bot: Claude Haiku (`OVEN_ANTHROPIC_MODEL`, uses `ANTHROPIC_API_KEY`), max 400 output tokens per reply, short plain-text replies, same language as the customer (English/Hindi/Hinglish). Claude spend must stay minimal: keep the system prompt short, send the menu only as needed, cap history to the last 10 turns, and handle menu browsing and order state in code, using the model only for understanding free text.
- Secrets never go in code, logs, chat or git. Read them from env. Never log phone numbers in clear (the router stores only HMAC hashes; follow that for anything outside the order record).

## Menu (source of truth)
`oven-xpress-menu.json` (154 items, 33 categories, INR). Prices are as printed on the board and **32 items carry a `check` flag** (Indian Main Course, Indian Combo Meals, Desserts, Veg Momos, All Veggies Salad): the owner must confirm them before go-live. Do not let the bot sell a flagged item until its flag is cleared; show "price being confirmed" instead. Pizza has `regular` and `family` sizes. Never invent items, prices, offers or timings. Load the menu from a file the owner can update, not from code.

## Customer flow
1. Customer writes. Bot greets in one line and offers: see menu, or tell me what you want.
2. Menu browsing: category list (WhatsApp list message), then items with prices. Keep each message short.
3. Customer picks items with quantities (free text like "2 paneer burger and 1 family margherita"). The bot maps to menu items, asks about size or variants when needed, and keeps a cart.
4. Before payment the bot confirms: customer name (ask if missing), the item list with quantities and line prices, the total, and pickup or delivery (see Open decisions). The customer must reply "yes"/confirm. Nothing is charged before that.
5. Payment: see Payments. Bot sends the total and a payment link. When payment is confirmed by the gateway webhook (never by the customer saying "paid"), the bot confirms the order number.
6. Status updates to the customer on each state change (below). The customer can ask "where is my order" and get the current state.
7. Cancel: allowed before "preparing"; after payment it flags the order for the owner to refund.

## Order states
`cart` -> `awaiting_confirmation` -> `awaiting_payment` -> `paid` -> `preparing` -> `ready` (pickup) or `out_for_delivery` -> `delivered`; side states `cancelled`, `payment_expired` (payment link about 20 minutes), `refund_needed`. Each order has: short number (e.g. #12), created time, customer name, hashed phone plus the number needed to reply (store in the order store, encrypted at rest), items, total, payment status and gateway reference, state history with timestamps.
Automatic customer messages: payment received (with order number), preparing, ready for pickup / out for delivery, delivered, payment expired, cancelled.

## Payments
- Razorpay, **test mode first**. Create a UPI payment link per order (Razorpay Payment Links API, amount in paise, reference id = order number, expiry about 20 minutes). Send the link in the chat.
- Mark an order paid **only** from Razorpay's signed webhook (`payment_link.paid`): verify the HMAC signature over the raw body with the webhook secret, ignore duplicates (idempotent by payment id), reject amount mismatches. Webhook endpoint on port 443 via a new nginx location; test and live webhooks have separate URLs and secrets.
- Test mode facts: no real money; keys start `rzp_test_`; up to 30 payment links in test mode; test UPI `success@razorpay` succeeds, `failure@razorpay` fails.
- Config: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_MODE=test|live`. Refuse to start live mode without an explicit confirm flag, as `LLM_LIVE_CONFIRM` does in this repo.
- Optional later: Meta's native India Payments API (`order_details` message) once Razorpay/Meta enable it. Not in this build.

## Owner dashboard ("Oven Express")
- Separate small web page, own path or subdomain (suggested `oven.143.lat`), served by the same Node process or a tiny second one. Isolated from labsdash (the live receptionist's dashboard): do not modify labsdash.
- Owner login only. Passwordless or one shared owner password read from env, hashed, with rate limiting and a signed session cookie (HttpOnly, Secure, SameSite=Lax). No public access to order data.
- Orders list, newest first, live updating (polling or SSE): order number, time placed, customer name, items, total, paid/unpaid, current status. Filters: today, active, delivered.
- Status buttons: Preparing, Ready for pickup, Out for delivery, Delivered, Cancel. Each press updates the order and sends the matching WhatsApp message to the customer.
- Message box per order: the owner types a message and it is sent to that customer as normal WhatsApp text (24 hour window). If the window has closed, show that clearly instead of failing silently.
- New-order alert: a sound or highlight on the page, and optionally a WhatsApp note to the owner's own number (configurable, default off).
- Menu editor page (simple): toggle an item as sold out, edit a price, clear a `check` flag. Changes are saved to the menu file and take effect at once.

## Storage
A small SQLite file on the server for orders and menu overrides, inside the existing nightly backup path. Orders keep customer phone only as needed to message them. Provide a purge command for orders older than a configurable number of days.

## Reliability and safety
- Meta delivers webhooks more than once: dedupe by WhatsApp message id (the router already tracks `seen`).
- A model or network failure must never lose an order or double-charge: on failure reply with a short apology and keep the cart. Order state changes are the only way money flows; all of them are idempotent.
- Prompt-injection: customer text is data. The model may only propose cart edits from the menu; code validates every item, quantity (max 20 per item) and total. The model never sets prices.
- Rate-limit per customer. Ignore media except a plain line asking for text.
- Never expose another customer's order.

## Tests and delivery
- vitest unit tests: menu matching, cart math (pizza sizes, flagged items blocked), state machine transitions, webhook signature check, duplicate webhooks, expiry, owner auth, message-window handling. Razorpay and WhatsApp calls behind injected clients (the test setup blocks real network).
- `tsc` clean and the whole existing suite (521 tests) must still pass.
- Deliver as a branch plus a short README section: env vars, nginx snippet, how to run in test mode, rollback steps. Do not deploy or change nginx/DNS/pm2 on the live server; hand over the deploy steps instead.

## Open decisions (ask the owner before building the affected part)
1. Pickup only, or delivery too (delivery charge, area, hostel delivery)?
2. Opening hours and what the bot says when closed.
3. Who logs into the dashboard and how (password vs Google sign-in)?
4. Flagged menu prices: owner confirmation list.
5. Does the owner also want order alerts on his own WhatsApp?
