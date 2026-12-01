You are building "Oven Xpress AI", a standalone WhatsApp ordering bot plus owner dashboard for a real food outlet (Oven Xpress, since 2008). This is a brand new project in an empty repo. It must not depend on any other project, server or agent. Use data/menu.json as the only source of menu items and prices (owner verified). Never invent items or prices.

STACK
Node.js + TypeScript, Fastify, SQLite (better-sqlite3), WhatsApp Cloud API (Meta), Razorpay, Anthropic Claude Haiku for chat understanding. Dashboard: simple server-rendered pages or a small React app, mobile first. One process, one .env, one Dockerfile. Config only from env.

CUSTOMER FLOW (WhatsApp)
1. Customer messages the number. The bot greets in 1 to 2 lines and shows the menu by category with WhatsApp list messages (max 10 rows per list).
2. Customer adds items by tapping or by typing naturally ("2 margherita family and one oreo krusher"). The bot understands this, keeps a cart per customer, and supports changes and removals. Pizza has sizes. Ask when something is unclear.
2b. PHASE 2 (after payments and dashboard work): Meta product catalog. Each menu item gets a photo, the bot sends multi-product messages grouped by category, and the customer's native WhatsApp cart order is turned into the same cart and flow. Build the menu layer behind an interface (list messages now, catalog later) and add an optional "image" field per item in data/menu.json so photos can be added without code changes. Always keep the list as the fallback.
3. Bot asks the customer's name and pickup or delivery (delivery needs a hostel/room or address), then repeats the full order with the exact total and asks to confirm with buttons.
4. On confirm, create the order and send a Razorpay UPI payment link for the exact total (expires in 20 minutes).
5. When payment is confirmed, reply with the order number and "being prepared". Then send automatic messages when the owner changes status: ready for pickup, out for delivery, delivered, cancelled. If the link expires, tell the customer and offer a new one.
6. Handle: closed hours, unavailable items, questions about the menu, "talk to a person", and unrelated chat (steer back politely).

PAYMENTS
Razorpay Payment Links in TEST MODE first (keys from env, test UPI id success@razorpay). Verify the webhook HMAC signature on payment_link.paid and payment_link.expired before changing any order. Make the webhook idempotent, so a repeated webhook never double-confirms. Never trust the customer's word that they paid. Live keys only when the owner switches an env flag.

OWNER DASHBOARD
Separate owner-only pages with login (single password from env, hashed, rate limited). Order list newest first: order number, time, customer name and phone, items, total, paid/unpaid, status. Buttons: Preparing, Ready for pickup, Out for delivery, Delivered, Cancel (with a reason). A box to send a custom WhatsApp text to the customer (only within 24 hours of their last message, show an error otherwise). New paid order alert on the page (sound) and a WhatsApp message to the owner's number from env. Also a menu availability toggle per item (sold out).

STATES
placed, awaiting_payment, paid, preparing, ready, out_for_delivery, delivered, cancelled, expired.

SAFETY AND QUALITY
Verify Meta webhook signatures. Validate all input. No secrets in the repo. Keep replies short, friendly, English with simple Hinglish when the customer uses it. Claude gets only the menu and the current cart, 400 max output tokens, and must never confirm prices from memory; all totals are calculated by code. Log every order event. Write tests for the cart and total maths, the webhook signature, state changes and idempotency. Write a README with setup (Meta app, Razorpay test keys, webhook URLs) and a deploy guide.

PROCESS
Show me a short plan first, with your pick, why, runner-up and risk for each major choice. Then build in small commits. Do not deploy anything. Ask me only about things you cannot decide yourself. Open decisions: pickup only or delivery too (and charge), opening hours, owner phone number for alerts.
