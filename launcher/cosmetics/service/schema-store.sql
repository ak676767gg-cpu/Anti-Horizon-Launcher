-- The store (src/store.js): accounts, orders and their messages, community goals, who owns which paid cosmetics.
-- Safe to run again: it only adds what's missing.

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,       -- lower case
  pass TEXT NOT NULL,               -- pbkdf2$<iterations>$<salt hex>$<hash hex>
  mc_name TEXT,                     -- the Minecraft account things are delivered to
  mc_uuid TEXT,
  google TEXT,                      -- Google's ID for this person, when they sign in with Google
  created INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_google ON accounts (google);

-- Signed-in browsers: only a hash of each token is kept.
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  account INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account INTEGER NOT NULL,
  kind TEXT NOT NULL,               -- items | support (toward a community goal)
  status TEXT NOT NULL,             -- open | paid | delivered | cancelled
  total INTEGER NOT NULL,           -- cents
  currency TEXT NOT NULL,
  mc_name TEXT,
  mc_uuid TEXT,
  goal TEXT,                        -- for support
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  paid_at INTEGER,
  delivered_at INTEGER,
  last_from TEXT,                   -- buyer | staff: who wrote last
  buyer_seen INTEGER NOT NULL DEFAULT 0,
  staff_seen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS orders_account ON orders (account);
CREATE INDEX IF NOT EXISTS orders_status ON orders (status);

CREATE TABLE IF NOT EXISTS order_items (
  order_id INTEGER NOT NULL,
  slot TEXT NOT NULL,
  item TEXT NOT NULL,
  price INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items (order_id);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  staff INTEGER NOT NULL,           -- 1 from the team, 0 from the buyer
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_order ON messages (order_id);

-- Paid cosmetics a Minecraft account may wear.
CREATE TABLE IF NOT EXISTS owned (
  uuid TEXT NOT NULL,
  slot TEXT NOT NULL,
  item TEXT NOT NULL,
  order_id INTEGER,
  granted INTEGER NOT NULL,
  PRIMARY KEY (uuid, slot, item)
);

-- What staff changed from the defaults in store.js: free, paid (at a price), goal (unlocked for everyone when a
-- community goal is reached) or hidden.
CREATE TABLE IF NOT EXISTS item_settings (
  slot TEXT NOT NULL,
  item TEXT NOT NULL,
  status TEXT NOT NULL,
  price INTEGER,
  goal TEXT,
  PRIMARY KEY (slot, item)
);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  about TEXT,
  target INTEGER NOT NULL,          -- cents
  raised INTEGER NOT NULL DEFAULT 0,
  reached INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO goals (id, title, about, target, sort)
  VALUES ('first-light', 'First light', 'Gold Wings and the Accretion Ring, free for everyone', 10000, 1);

CREATE TABLE IF NOT EXISTS contact (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0
);

-- Rate limits: how many times something was done in the current window.
CREATE TABLE IF NOT EXISTS limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset INTEGER NOT NULL
);
