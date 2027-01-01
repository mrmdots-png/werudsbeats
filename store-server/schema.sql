-- Orders for WERUDS Beats. Card details never reach this database: Stripe holds them.
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL UNIQUE,      -- Stripe Checkout Session id
  email TEXT,
  name TEXT,
  amount_total INTEGER NOT NULL,        -- cents, as charged by Stripe
  currency TEXT NOT NULL,
  created_at INTEGER NOT NULL           -- seconds since 1970
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  line_no INTEGER NOT NULL,
  beat TEXT NOT NULL,
  tier TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  downloads INTEGER NOT NULL DEFAULT 0,
  UNIQUE (order_id, line_no)            -- lets the same payment be recorded twice without doubling up
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);
-- One row per exclusive beat sold, so it can never be sold twice.
CREATE TABLE IF NOT EXISTS exclusives (
  beat TEXT PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id)
);
