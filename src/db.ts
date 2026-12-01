import Database from 'better-sqlite3';

export type DB = Database.Database;

export function openDb(file: string): DB {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      phone TEXT PRIMARY KEY,
      name TEXT,
      last_inbound_at INTEGER,
      session TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT UNIQUE,
      phone TEXT NOT NULL,
      name TEXT NOT NULL,
      outlet_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('pickup','delivery')),
      address TEXT,
      items TEXT NOT NULL,
      subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL,
      total INTEGER NOT NULL,
      status TEXT NOT NULL,
      payment_link_id TEXT,
      payment_link_url TEXT,
      expires_at INTEGER,
      paid_at INTEGER,
      payment_id TEXT,
      cancel_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
    CREATE TABLE IF NOT EXISTS payment_links (
      id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      amount_paise INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      type TEXT NOT NULL,
      data TEXT,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_events (
      source TEXT NOT NULL,
      event_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (source, event_id)
    );
    CREATE TABLE IF NOT EXISTS sold_out (item_id TEXT PRIMARY KEY);
  `);
  const cols = (db.prepare('PRAGMA table_info(payment_links)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('kind')) db.exec("ALTER TABLE payment_links ADD COLUMN kind TEXT NOT NULL DEFAULT 'link'");
  return db;
}

// Idempotency: true only the first time an event id is seen.
export const claimEvent = (db: DB, source: string, eventId: string) =>
  db.prepare('INSERT OR IGNORE INTO webhook_events (source, event_id, at) VALUES (?, ?, ?)').run(source, eventId, Date.now()).changes === 1;

export const soldOut = (db: DB) => new Set((db.prepare('SELECT item_id FROM sold_out').all() as { item_id: string }[]).map((r) => r.item_id));

export function setSoldOut(db: DB, itemId: string, out: boolean) {
  if (out) db.prepare('INSERT OR IGNORE INTO sold_out (item_id) VALUES (?)').run(itemId);
  else db.prepare('DELETE FROM sold_out WHERE item_id = ?').run(itemId);
}

export function touchCustomer(db: DB, phone: string) {
  db.prepare(`INSERT INTO customers (phone, last_inbound_at) VALUES (?, ?)
    ON CONFLICT(phone) DO UPDATE SET last_inbound_at = excluded.last_inbound_at`).run(phone, Date.now());
}

export const lastInboundAt = (db: DB, phone: string) =>
  (db.prepare('SELECT last_inbound_at FROM customers WHERE phone = ?').get(phone) as { last_inbound_at: number } | undefined)?.last_inbound_at ?? null;

export function getSession<T>(db: DB, phone: string, fallback: T): T {
  const row = db.prepare('SELECT session FROM customers WHERE phone = ?').get(phone) as { session: string } | undefined;
  const s = row ? JSON.parse(row.session) : {};
  return Object.keys(s).length ? s : fallback;
}

export function saveSession(db: DB, phone: string, session: unknown) {
  db.prepare(`INSERT INTO customers (phone, session) VALUES (?, ?)
    ON CONFLICT(phone) DO UPDATE SET session = excluded.session`).run(phone, JSON.stringify(session));
}
