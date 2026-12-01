// The Anti-Horizon cosmetics store, for the pages at anti-horizon.com/store/.
//
// Capes are always free (Mojang's rules: capes may never be sold). Wings and head pieces are each free, paid, or part
// of a community goal: when the goal is reached they're free for everyone. Nothing here takes card details: an order
// is placed, staff and the buyer arrange payment in the order's chat, staff mark it paid and then delivered, and
// delivered items can be worn by the Minecraft account on the order (index.js checks this when the launcher saves).
//
// Stored: each account's email, a password hash (PBKDF2) and the Minecraft name/ID given for deliveries; orders and
// their messages; which Minecraft IDs own which paid items; contact messages; and short-lived rate-limit counters.
// Signed-in browsers hold a random token of which only a hash is kept.
//
// Staff are the accounts whose emails are in the STAFF_EMAILS secret (comma separated). Their accounts can only be
// made with the STAFF_SETUP secret, or by signing in with Google (which proves the email is theirs), so nobody else
// can sign up with a staff email first.
//
// Signing in and making accounts go through Cloudflare Turnstile (TURNSTILE_SECRET; the token must be for one of
// TURNSTILE_HOSTNAMES and the right action). "Sign in with Google" sends Google's ID token, checked here against
// Google's keys and GOOGLE_CLIENT_ID; it only needs the client ID, no Google secret.
import catalog from "../../catalog.json";

const CURRENCY = "AUD";
const SESSION_DAYS = 30;
const ITERATIONS = 100000; // the most Cloudflare allows for PBKDF2
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const NAME = /^[A-Za-z0-9_]{1,16}$/;
const STATUSES = ["free", "paid", "goal", "hidden"];
const enc = new TextEncoder();

// How things start out, before staff change them in the dashboard (cents). Anything not listed is paid at the
// slot's usual price.
const PRICE = { wings: 499, head: 299 };
const DEFAULTS = {
  "wings/angel": { status: "free" },
  "head/halo": { status: "free" },
  "wings/gold": { status: "goal", goal: "first-light" },
  "head/accretion": { status: "goal", goal: "first-light" },
  "wings/horizon": { status: "paid", price: 699 },
  "wings/phoenix": { status: "paid", price: 599 },
  "head/singularity": { status: "paid", price: 449 },
  "head/wizard": { status: "paid", price: 349 },
};

export class Bad extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- the routes

/** Answers a store, staff or skin request, or returns null if the path is none of those. */
export async function store(request, env, url) {
  const path = url.pathname;
  if (!/^\/v1\/(store|staff|skin)(\/|$)/.test(path)) return null;
  const origin = allowedOrigin(request, env);
  if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }), origin, true);
  let res;
  try {
    res = await route(request, env, url, path);
  } catch (err) {
    if (!(err instanceof Bad)) console.error(err);
    res = json(err instanceof Bad ? { error: err.message } : { error: "Something went wrong. Try again in a moment." }, err instanceof Bad ? err.status : 500);
  }
  return cors(res, origin, false);
}

async function route(request, env, url, path) {
  const m = request.method;
  const parts = path.split("/").filter(Boolean); // v1, store|staff|skin, ...
  const [, area, a, b, c] = parts;
  if (area === "skin" && m === "GET" && a) return skin(a);
  if (area === "store") {
    if (!a && m === "GET") return json(await shop(env), 200, { "Cache-Control": "public, max-age=20" });
    if (a === "signup" && m === "POST") return signup(request, env);
    if (a === "login" && m === "POST") return login(request, env);
    if (a === "google" && m === "POST") return google(request, env);
    if (a === "logout" && m === "POST") return logout(request, env);
    if (a === "contact" && m === "POST") return contact(request, env);
    const me = await account(request, env);
    if (a === "account" && m === "GET") return json(await accountView(env, me));
    if (a === "account" && m === "PUT") return updateAccount(request, env, me);
    if (a === "orders" && !b && m === "GET") return json(await ordersOf(env, me.id));
    if (a === "orders" && !b && m === "POST") return placeOrder(request, env, me);
    if (a === "orders" && b && !c && m === "GET") return json(await orderView(env, mine(await order(env, b), me), "buyer"));
    if (a === "orders" && b && c === "messages" && m === "POST") return say(request, env, mine(await order(env, b), me), me, false);
    if (a === "orders" && b && c === "cancel" && m === "POST") return cancelOwn(env, mine(await order(env, b), me));
  }
  if (area === "staff") {
    const me = await account(request, env);
    if (!isStaff(env, me.email)) throw new Bad(403, "Staff only");
    if (a === "overview" && m === "GET") return json(await overview(env));
    if (a === "orders" && !b && m === "GET") return json(await staffOrders(env, url.searchParams.get("status") || "active", url.searchParams.get("q") || ""));
    if (a === "orders" && b && !c && m === "GET") return json(await orderView(env, await order(env, b), "staff"));
    if (a === "orders" && b && c === "messages" && m === "POST") return say(request, env, await order(env, b), me, true);
    if (a === "orders" && b && c === "status" && m === "POST") return setStatus(request, env, await order(env, b));
    if (a === "items" && m === "PUT") return setItem(request, env);
    if (a === "goals" && m === "PUT") return setGoal(request, env);
    if (a === "goals" && b && m === "DELETE") return dropGoal(env, b);
    if (a === "contact" && !b && m === "GET") return json(await contactList(env));
    if (a === "contact" && b && c === "done" && m === "POST") return contactDone(env, b);
    if (a === "grant" && m === "POST") return grant(request, env, true);
    if (a === "grant" && m === "DELETE") return grant(request, env, false);
    if (a === "accounts" && m === "GET") return json(await findAccounts(env, url.searchParams.get("q") || ""));
    if (a === "player" && m === "GET") return json(await player(env, url.searchParams));
  }
  throw new Bad(404, "Not found");
}

// ---------------------------------------------------------------- helpers

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...headers },
  });
}

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  const list = (env.STORE_ORIGINS || "https://anti-horizon.com,https://www.anti-horizon.com").split(",").map((s) => s.trim());
  return list.includes(origin) ? origin : null;
}

function cors(res, origin, preflight) {
  const h = new Headers(res.headers);
  h.set("Vary", "Origin");
  if (origin) {
    h.set("Access-Control-Allow-Origin", origin);
    if (preflight) {
      h.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE");
      h.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
      h.set("Access-Control-Max-Age", "86400");
    }
  }
  return new Response(res.body, { status: res.status, headers: h });
}

async function body(request, max = 8192) {
  if ((request.headers.get("Content-Length") | 0) > max) throw new Bad(413, "That's too long");
  try {
    return await request.json();
  } catch {
    throw new Bad(400, "Send JSON");
  }
}

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array(s.match(/../g).map((x) => parseInt(x, 16)));
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));

function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password, saltHex = hex(crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unhex(saltHex), iterations: ITERATIONS }, key, 256);
  return `pbkdf2$${ITERATIONS}$${saltHex}$${hex(bits)}`;
}

async function checkPassword(password, stored) {
  const [, , salt] = String(stored).split("$");
  return salt ? same(await hashPassword(password, salt), stored) : false;
}

/** At most `max` times per `seconds` for this key; throws once it's used up. */
async function limit(env, key, max, seconds) {
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("SELECT count, reset FROM limits WHERE key = ?").bind(key).first();
  if (!row || row.reset <= now) {
    await env.DB.prepare("INSERT INTO limits (key, count, reset) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = 1, reset = excluded.reset")
      .bind(key, now + seconds).run();
    return;
  }
  if (row.count >= max) throw new Bad(429, "Too many tries. Wait a few minutes and try again.");
  await env.DB.prepare("UPDATE limits SET count = count + 1 WHERE key = ?").bind(key).run();
}

const ip = (request) => request.headers.get("CF-Connecting-IP") || "local";

// ---------------------------------------------------------------- is it a person (Turnstile)

const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const NOT_HUMAN = "The security check didn't pass. Wait for it to finish (just above the button), then try again.";

/** Checks the request's Turnstile token (one use only) for one of `actions`; throws if it doesn't pass. */
async function human(request, env, b, actions) {
  const token = b?.turnstile;
  const hosts = new Set(String(env.TURNSTILE_HOSTNAMES || "").split(",").map((h) => h.trim()).filter(Boolean));
  if (!env.TURNSTILE_SECRET || !hosts.size) throw new Bad(503, "Signing in isn't available right now. Try again later.");
  if (typeof token !== "string" || !token || token.length > 2048) throw new Bad(403, NOT_HUMAN);
  let r;
  try {
    const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
    const from = request.headers.get("CF-Connecting-IP");
    if (from) form.set("remoteip", from);
    const res = await fetch(TURNSTILE_VERIFY, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`siteverify ${res.status}`);
    r = await res.json();
  } catch {
    throw new Bad(403, NOT_HUMAN);
  }
  // Cloudflare's always-pass test keys (only on a copy run on this PC with TURNSTILE_TESTING) carry no action.
  const testing = env.TURNSTILE_TESTING === "1" && r.metadata?.result_with_testing_key === true;
  if (r.success !== true || !(actions.includes(r.action) || testing) || !hosts.has(r.hostname)) throw new Bad(403, NOT_HUMAN);
}
const isStaff = (env, email) => (env.STAFF_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean).includes(email);
const money = (cents) => `A$${(cents / 100).toFixed(2)}`;

const UA = { "User-Agent": "AntiHorizonStore/1.0 (+https://anti-horizon.com/store/)", Accept: "application/json" };
const PLAYERDB = "https://playerdb.co/api/player/minecraft/";

/**
 * Asks each source in turn and keeps the first real answer. A source answers a profile, "none" (no such player), or
 * null (it couldn't say: down, or refusing requests from Cloudflare, which Mojang sometimes does).
 */
async function first(sources) {
  let none = false;
  for (const [label, ask] of sources) {
    try {
      const got = await ask();
      if (got === "none") none = true;
      else if (got) return { ...got, via: label };
    } catch {
      // try the next one
    }
  }
  return none ? "none" : null;
}

/**
 * A Minecraft name to its current spelling and ID: from Mojang's two name lookups, then PlayerDB (a public mirror
 * of Mojang's data), whichever answers first.
 */
async function minecraft(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw new Bad(400, "That isn't a Minecraft name");
  const got = await first([
    ["mojang-services", async () => {
      const r = await fetch(`https://api.minecraftservices.com/minecraft/profile/lookup/name/${name}`, { headers: UA });
      if (r.status === 404) return "none";
      if (!r.ok) return null;
      const p = await r.json();
      return { name: p.name, uuid: String(p.id).toLowerCase() };
    }],
    ["mojang", async () => {
      const r = await fetch(`https://api.mojang.com/users/profiles/minecraft/${name}`, { headers: UA });
      if (r.status === 404 || r.status === 204) return "none";
      if (!r.ok) return null;
      const p = await r.json();
      return { name: p.name, uuid: String(p.id).toLowerCase() };
    }],
    ["playerdb", async () => {
      const r = await fetch(PLAYERDB + name, { headers: UA });
      const d = await r.json().catch(() => null);
      if (d?.success && d.data?.player?.raw_id) return { name: d.data.player.username, uuid: String(d.data.player.raw_id).toLowerCase(), properties: d.data.player.properties };
      return /invalid_username|not_found|unknown/i.test(String(d?.code || "")) ? "none" : null;
    }],
  ]);
  if (got === "none") throw new Bad(400, `There's no Minecraft: Java Edition player called ${name}`);
  if (!got || !/^[0-9a-f]{32}$/.test(got.uuid)) throw new Bad(502, "Couldn't look that name up right now. Try again in a moment.");
  return got;
}

/** A player's skin textures (Mojang's "textures" property, decoded), from Mojang or PlayerDB. */
async function textures(mc) {
  const decode = (props) => {
    const v = (props || []).find((x) => x.name === "textures")?.value;
    return v ? JSON.parse(atob(v)) : null;
  };
  if (mc.properties) {
    const t = decode(mc.properties);
    if (t) return t;
  }
  const got = await first([
    ["mojang-session", async () => {
      const r = await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${mc.uuid}`, { headers: UA });
      if (!r.ok) return null;
      return { t: decode((await r.json()).properties) };
    }],
    ["playerdb", async () => {
      const d = await (await fetch(PLAYERDB + mc.uuid, { headers: UA })).json();
      return d?.success ? { t: decode(d.data?.player?.properties) } : null;
    }],
  ]);
  return got && got !== "none" ? got.t : null;
}

// ---------------------------------------------------------------- what's in the store

const known = (slot, id) => (catalog[slot] || []).some((c) => c.id === id);

/** Every wing and head piece with its status and price (staff changes over the defaults), and the goals. */
async function shop(env) {
  const [{ results: rows }, { results: goals }] = await Promise.all([
    env.DB.prepare("SELECT slot, item, status, price, goal FROM item_settings").all(),
    env.DB.prepare("SELECT id, title, about, target, raised, reached FROM goals ORDER BY sort, id").all(),
  ]);
  const set = new Map(rows.map((r) => [`${r.slot}/${r.item}`, r]));
  const reached = new Map(goals.map((g) => [g.id, !!g.reached]));
  const items = { cape: catalog.cape.map((c) => ({ id: c.id, status: "free" })) };
  for (const slot of ["wings", "head"]) {
    items[slot] = (catalog[slot] || []).map((c) => {
      const s = set.get(`${slot}/${c.id}`) || DEFAULTS[`${slot}/${c.id}`] || {};
      const status = STATUSES.includes(s.status) ? s.status : "paid";
      const out = { id: c.id, status };
      if (status === "paid") out.price = s.price ?? PRICE[slot];
      if (status === "goal") {
        out.goal = s.goal;
        out.reached = reached.get(s.goal) || false;
      }
      return out;
    });
  }
  const unlocks = (gid) => ["wings", "head"].flatMap((slot) => items[slot].filter((i) => i.goal === gid).map((i) => ({ slot, id: i.id })));
  return {
    currency: CURRENCY,
    items,
    goals: goals.map((g) => ({ ...g, reached: !!g.reached, unlocks: unlocks(g.id) })),
  };
}

async function itemState(env, slot, id) {
  const s = await shop(env);
  return (s.items[slot] || []).find((i) => i.id === id) || null;
}

/** Whether this Minecraft account may wear this: capes always, others if free, their goal is reached, or owned. */
export async function mayWear(env, uuid, slot, id) {
  if (slot === "cape") return true;
  const st = await itemState(env, slot, id);
  if (!st) return false;
  if (st.status === "free" || (st.status === "goal" && st.reached)) return true;
  return !!(await env.DB.prepare("SELECT 1 FROM owned WHERE uuid = ? AND slot = ? AND item = ?").bind(uuid, slot, id).first());
}

export async function ownedBy(env, uuid) {
  const { results } = await env.DB.prepare("SELECT slot, item FROM owned WHERE uuid = ?").bind(uuid).all();
  return results.map((r) => ({ slot: r.slot, id: r.item }));
}

// ---------------------------------------------------------------- accounts

async function newSession(env, accountId) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Date.now() + SESSION_DAYS * 86400000;
  await env.DB.prepare("INSERT INTO sessions (hash, account, expires) VALUES (?, ?, ?)").bind(await sha256(token), accountId, expires).run();
  return token;
}

async function account(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!/^[0-9a-f]{64}$/.test(token)) throw new Bad(401, "Sign in first");
  const row = await env.DB.prepare(
    "SELECT a.id, a.email, a.mc_name, a.mc_uuid, s.expires FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.hash = ?",
  ).bind(await sha256(token)).first();
  if (!row || row.expires < Date.now()) throw new Bad(401, "Sign in again");
  return row;
}

async function signup(request, env) {
  await limit(env, `signup:${ip(request)}`, 5, 3600);
  const b = await body(request);
  await human(request, env, b, ["signup"]);
  const email = String(b.email || "").trim().toLowerCase();
  const password = String(b.password || "");
  if (!EMAIL.test(email)) throw new Bad(400, "That email doesn't look right");
  if (password.length < 8) throw new Bad(400, "Use a password of at least 8 characters");
  if (password.length > 200) throw new Bad(400, "That password is too long");
  if (isStaff(env, email) && !(env.STAFF_SETUP && same(String(b.setup || ""), env.STAFF_SETUP))) {
    throw new Bad(403, "That email belongs to the Anti-Horizon team. Use the staff setup link.");
  }
  if (await env.DB.prepare("SELECT 1 FROM accounts WHERE email = ?").bind(email).first()) {
    throw new Bad(409, "There's already an account with that email. Sign in instead.");
  }
  const mc = b.minecraft ? await minecraft(String(b.minecraft).trim()) : null;
  const res = await env.DB.prepare("INSERT INTO accounts (email, pass, mc_name, mc_uuid, created) VALUES (?, ?, ?, ?, ?)")
    .bind(email, await hashPassword(password), mc?.name ?? null, mc?.uuid ?? null, Date.now()).run();
  const id = res.meta.last_row_id;
  return json({ token: await newSession(env, id), account: await accountView(env, { id, email, mc_name: mc?.name, mc_uuid: mc?.uuid }) });
}

async function login(request, env) {
  const b = await body(request);
  const email = String(b.email || "").trim().toLowerCase();
  await limit(env, `login:${ip(request)}`, 12, 600);
  await limit(env, `login:${email}`, 8, 600);
  await human(request, env, b, ["login"]);
  const row = await env.DB.prepare("SELECT id, email, pass, mc_name, mc_uuid FROM accounts WHERE email = ?").bind(email).first();
  if (row && row.pass === "!") throw new Bad(401, "This account signs in with Google: use Continue with Google");
  if (!row || !(await checkPassword(String(b.password || ""), row.pass))) throw new Bad(401, "That email and password don't match");
  return json({ token: await newSession(env, row.id), account: await accountView(env, row) });
}

// ---------------------------------------------------------------- Sign in with Google

let googleKeysCache = null;
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));

async function googleKeys(env, fresh) {
  if (!fresh && googleKeysCache && googleKeysCache.until > Date.now()) return googleKeysCache.keys;
  const res = await fetch(env.GOOGLE_CERTS || "https://www.googleapis.com/oauth2/v3/certs");
  if (!res.ok) throw new Bad(502, "Google didn't answer. Try again in a moment.");
  const age = Number((res.headers.get("Cache-Control") || "").match(/max-age=(\d+)/)?.[1] || 3600);
  const { keys } = await res.json();
  googleKeysCache = { keys: new Map((keys || []).map((k) => [k.kid, k])), until: Date.now() + Math.min(age, 86400) * 1000 };
  return googleKeysCache.keys;
}

/** The claims of a Google ID token, once its signature, issuer, audience, time and verified email check out. */
async function googleClaims(env, jwt) {
  const bad = new Bad(401, "That Google sign-in didn't work. Try again.");
  if (!env.GOOGLE_CLIENT_ID) throw new Bad(503, "Google sign-in isn't available right now");
  const parts = typeof jwt === "string" && jwt.length < 4096 ? jwt.split(".") : [];
  if (parts.length !== 3) throw bad;
  let head, claims;
  try {
    head = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  } catch {
    throw bad;
  }
  if (head.alg !== "RS256" || typeof head.kid !== "string") throw bad;
  let jwk = (await googleKeys(env, false)).get(head.kid);
  if (!jwk) jwk = (await googleKeys(env, true)).get(head.kid); // Google turned its keys over
  if (!jwk) throw bad;
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  const now = Date.now() / 1000;
  if (!ok) throw bad;
  if (!["accounts.google.com", "https://accounts.google.com"].includes(claims.iss)) throw bad;
  if (claims.aud !== env.GOOGLE_CLIENT_ID) throw bad;
  if (!(Number(claims.exp) > now - 60) || !(Number(claims.iat) < now + 300)) throw bad;
  if (!(claims.email_verified === true || claims.email_verified === "true")) throw new Bad(401, "Your Google account's email isn't verified yet");
  if (typeof claims.sub !== "string" || !claims.sub || !EMAIL.test(String(claims.email || ""))) throw bad;
  return claims;
}

/** Signs in with Google, making the account the first time (or joining it to an account with the same email). */
async function google(request, env) {
  await limit(env, `google:${ip(request)}`, 20, 600);
  const b = await body(request, 8192);
  await human(request, env, b, ["login", "signup"]);
  const claims = await googleClaims(env, b.credential);
  const email = String(claims.email).toLowerCase();
  let row = await env.DB.prepare("SELECT id, email, mc_name, mc_uuid, google FROM accounts WHERE google = ?").bind(claims.sub).first();
  if (!row) {
    row = await env.DB.prepare("SELECT id, email, mc_name, mc_uuid, google FROM accounts WHERE email = ?").bind(email).first();
    if (row && row.google && row.google !== claims.sub) throw new Bad(409, "That email belongs to a different Google account");
    if (row) await env.DB.prepare("UPDATE accounts SET google = ? WHERE id = ?").bind(claims.sub, row.id).run();
  }
  if (!row) {
    // No password: this account signs in with Google ("!" never matches a password).
    const res = await env.DB.prepare("INSERT INTO accounts (email, pass, google, created) VALUES (?, '!', ?, ?)").bind(email, claims.sub, Date.now()).run();
    row = { id: res.meta.last_row_id, email, mc_name: null, mc_uuid: null };
  }
  return json({ token: await newSession(env, row.id), account: await accountView(env, row) });
}

async function logout(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (/^[0-9a-f]{64}$/.test(token)) await env.DB.prepare("DELETE FROM sessions WHERE hash = ?").bind(await sha256(token)).run();
  return json({ ok: true });
}

async function accountView(env, a) {
  const open = await env.DB.prepare("SELECT id FROM orders WHERE account = ? AND status IN ('open', 'paid') ORDER BY id DESC").bind(a.id).first();
  const unread = await env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE account = ? AND last_from = 'staff' AND updated > buyer_seen").bind(a.id).first();
  const g = await env.DB.prepare("SELECT google, pass FROM accounts WHERE id = ?").bind(a.id).first();
  return {
    email: a.email,
    google: !!g?.google,
    password: g ? g.pass !== "!" : true,
    minecraft: a.mc_uuid ? { name: a.mc_name, uuid: a.mc_uuid } : null,
    staff: isStaff(env, a.email),
    owned: a.mc_uuid ? await ownedBy(env, a.mc_uuid) : [],
    openOrder: open?.id ?? null,
    unread: unread?.n ?? 0,
  };
}

async function updateAccount(request, env, me) {
  const b = await body(request);
  if (b.minecraft !== undefined) {
    await limit(env, `mc:${me.id}`, 10, 600);
    const mc = await minecraft(String(b.minecraft).trim());
    await env.DB.prepare("UPDATE accounts SET mc_name = ?, mc_uuid = ? WHERE id = ?").bind(mc.name, mc.uuid, me.id).run();
    Object.assign(me, { mc_name: mc.name, mc_uuid: mc.uuid });
  }
  if (b.newPassword !== undefined) {
    const row = await env.DB.prepare("SELECT pass FROM accounts WHERE id = ?").bind(me.id).first();
    if (row.pass !== "!" && !(await checkPassword(String(b.password || ""), row.pass))) throw new Bad(401, "Your current password isn't right");
    if (String(b.newPassword).length < 8) throw new Bad(400, "Use a password of at least 8 characters");
    await env.DB.prepare("UPDATE accounts SET pass = ? WHERE id = ?").bind(await hashPassword(String(b.newPassword)), me.id).run();
  }
  return json(await accountView(env, me));
}

// ---------------------------------------------------------------- orders

async function order(env, id) {
  if (!/^\d{1,9}$/.test(id)) throw new Bad(404, "No such order");
  const o = await env.DB.prepare("SELECT * FROM orders WHERE id = ?").bind(Number(id)).first();
  if (!o) throw new Bad(404, "No such order");
  return o;
}

function mine(o, me) {
  if (o.account !== me.id) throw new Bad(404, "No such order");
  return o;
}

async function itemsOf(env, ids) {
  if (!ids.length) return new Map();
  const { results } = await env.DB.prepare(`SELECT order_id, slot, item, price FROM order_items WHERE order_id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
  const out = new Map();
  for (const r of results) {
    if (!out.has(r.order_id)) out.set(r.order_id, []);
    out.get(r.order_id).push({ slot: r.slot, id: r.item, price: r.price });
  }
  return out;
}

const summary = (o, items) => ({
  id: o.id, kind: o.kind, status: o.status, total: o.total, currency: o.currency, minecraft: o.mc_name, goal: o.goal,
  created: o.created, updated: o.updated, paidAt: o.paid_at, deliveredAt: o.delivered_at, items: items || [],
});

async function ordersOf(env, accountId) {
  const { results } = await env.DB.prepare("SELECT * FROM orders WHERE account = ? ORDER BY id DESC LIMIT 100").bind(accountId).all();
  const items = await itemsOf(env, results.map((o) => o.id));
  return results.map((o) => ({ ...summary(o, items.get(o.id)), unread: o.last_from === "staff" && o.updated > o.buyer_seen }));
}

async function orderView(env, o, who) {
  const [items, { results: msgs }] = await Promise.all([
    itemsOf(env, [o.id]),
    env.DB.prepare("SELECT id, staff, author, body, created FROM messages WHERE order_id = ? ORDER BY id").bind(o.id).all(),
  ]);
  await env.DB.prepare(`UPDATE orders SET ${who === "staff" ? "staff_seen" : "buyer_seen"} = ? WHERE id = ?`).bind(Date.now(), o.id).run();
  const out = { ...summary(o, items.get(o.id)), messages: msgs.map((m) => ({ id: m.id, staff: !!m.staff, author: m.author, body: m.body, created: m.created })) };
  if (who === "staff") {
    const a = await env.DB.prepare("SELECT email, mc_name FROM accounts WHERE id = ?").bind(o.account).first();
    out.buyer = { account: o.account, email: a?.email, minecraft: o.mc_name, uuid: o.mc_uuid };
  }
  return out;
}

async function placeOrder(request, env, me) {
  await limit(env, `order:${me.id}`, 10, 3600);
  const b = await body(request);
  const open = await env.DB.prepare("SELECT id FROM orders WHERE account = ? AND status IN ('open', 'paid')").bind(me.id).first();
  if (open) throw new Bad(409, `You already have an order in progress (#${open.id}). Finish or cancel it before starting another.`);
  const now = Date.now();
  let kind, total, goal = null, lines = [];
  if (b.support) {
    kind = "support";
    goal = String(b.support.goal || "");
    const amount = Math.round(Number(b.support.amount));
    const g = await env.DB.prepare("SELECT id, reached FROM goals WHERE id = ?").bind(goal).first();
    if (!g) throw new Bad(400, "That goal isn't there any more");
    if (g.reached) throw new Bad(400, "That goal has already been reached. Thank you!");
    if (!(amount >= 100 && amount <= 50000)) throw new Bad(400, "Pick an amount from A$1 to A$500");
    total = amount;
  } else {
    kind = "items";
    if (!me.mc_uuid) throw new Bad(400, "Add your Minecraft name first, so we know who to give it to");
    const want = Array.isArray(b.items) ? b.items : [];
    if (!want.length) throw new Bad(400, "Your cart is empty");
    if (want.length > 20) throw new Bad(400, "That's a lot! At most 20 things in one order");
    const s = await shop(env);
    const owned = new Set((await ownedBy(env, me.mc_uuid)).map((o) => `${o.slot}/${o.id}`));
    const seen = new Set();
    for (const w of want) {
      const slot = String(w.slot), id = String(w.id), key = `${slot}/${id}`;
      if (slot === "cape") throw new Bad(400, "Capes are free: pick them in the launcher");
      const it = (s.items[slot] || []).find((i) => i.id === id);
      if (!it || !known(slot, id)) throw new Bad(400, "Something in your cart isn't in the store any more");
      if (it.status !== "paid") throw new Bad(400, `${nameOf(slot, id)} isn't for sale: ${it.status === "free" ? "it's free" : "it unlocks with a community goal"}`);
      if (owned.has(key)) throw new Bad(400, `You already own ${nameOf(slot, id)}`);
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({ slot, id, price: it.price });
    }
    total = lines.reduce((t, l) => t + l.price, 0);
  }
  const res = await env.DB.prepare(
    `INSERT INTO orders (account, kind, status, total, currency, mc_name, mc_uuid, goal, created, updated, last_from, buyer_seen, staff_seen)
     VALUES (?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, 'staff', ?, 0)`,
  ).bind(me.id, kind, total, CURRENCY, me.mc_name ?? null, me.mc_uuid ?? null, goal, now, now, now).run();
  const id = res.meta.last_row_id;
  const stmts = lines.map((l) => env.DB.prepare("INSERT INTO order_items (order_id, slot, item, price) VALUES (?, ?, ?, ?)").bind(id, l.slot, l.id, l.price));
  stmts.push(env.DB.prepare("INSERT INTO messages (order_id, staff, author, body, created) VALUES (?, 1, 'Anti-Horizon', ?, ?)").bind(id,
    kind === "support"
      ? `Thank you for supporting the community goal with ${money(total)}! We'll message you here soon about how to pay. Please only pay the way we tell you here.`
      : `Thanks for your order of ${money(total)}! We'll message you here soon about how to pay. Please only pay the way we tell you here. Once it's paid, your items unlock for ${me.mc_name} in the Anti-Horizon launcher.`,
    now));
  await env.DB.batch(stmts);
  await notify(env, `New ${kind === "support" ? "goal support" : "order"} #${id}: ${money(total)}${me.mc_name ? ` for ${me.mc_name}` : ""}`);
  return json(await orderView(env, await order(env, String(id)), "buyer"));
}

const nameOf = (slot, id) => (catalog[slot] || []).find((c) => c.id === id)?.name || id;

async function say(request, env, o, me, staff) {
  await limit(env, `msg:${me.id}`, 30, 600);
  const b = await body(request);
  const text = String(b.body || "").trim();
  if (!text) throw new Bad(400, "Write something first");
  if (text.length > 2000) throw new Bad(400, "That message is too long");
  const now = Date.now();
  const author = staff ? "Anti-Horizon" : me.mc_name || "You";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO messages (order_id, staff, author, body, created) VALUES (?, ?, ?, ?, ?)").bind(o.id, staff ? 1 : 0, author, text, now),
    env.DB.prepare(`UPDATE orders SET updated = ?, last_from = ?, ${staff ? "staff_seen" : "buyer_seen"} = ? WHERE id = ?`).bind(now, staff ? "staff" : "buyer", now, o.id),
  ]);
  if (!staff) await notify(env, `New message on order #${o.id}${o.mc_name ? ` from ${o.mc_name}` : ""}`);
  return json(await orderView(env, await order(env, String(o.id)), staff ? "staff" : "buyer"));
}

async function cancelOwn(env, o) {
  if (o.status !== "open") throw new Bad(400, "Only an order that isn't paid yet can be cancelled here. Message us in the chat.");
  await changeStatus(env, o, "cancelled", "You cancelled this order.");
  return json(await orderView(env, await order(env, String(o.id)), "buyer"));
}

/** Moves an order on, with a note in its chat; paid support counts toward its goal, delivered items unlock. */
async function changeStatus(env, o, status, note) {
  const now = Date.now();
  const stmts = [env.DB.prepare("INSERT INTO messages (order_id, staff, author, body, created) VALUES (?, 1, 'Anti-Horizon', ?, ?)").bind(o.id, note, now)];
  const wasPaid = o.status === "paid" || o.status === "delivered";
  const nowPaid = status === "paid" || status === "delivered";
  stmts.push(env.DB.prepare(
    `UPDATE orders SET status = ?, updated = ?, last_from = 'staff', paid_at = COALESCE(paid_at, ?), delivered_at = ? WHERE id = ?`,
  ).bind(status, now, nowPaid ? now : null, status === "delivered" ? now : null, o.id));
  if (o.kind === "support" && o.goal && wasPaid !== nowPaid) {
    const delta = nowPaid ? o.total : -o.total;
    stmts.push(env.DB.prepare("UPDATE goals SET raised = MAX(0, raised + ?) WHERE id = ?").bind(delta, o.goal));
    stmts.push(env.DB.prepare("UPDATE goals SET reached = CASE WHEN raised >= target THEN 1 ELSE reached END WHERE id = ?").bind(o.goal));
  }
  if (o.kind === "items" && o.mc_uuid) {
    const { results } = await env.DB.prepare("SELECT slot, item FROM order_items WHERE order_id = ?").bind(o.id).all();
    for (const r of results) {
      if (status === "delivered") {
        stmts.push(env.DB.prepare("INSERT OR IGNORE INTO owned (uuid, slot, item, order_id, granted) VALUES (?, ?, ?, ?, ?)").bind(o.mc_uuid, r.slot, r.item, o.id, now));
      } else if (o.status === "delivered") {
        stmts.push(env.DB.prepare("DELETE FROM owned WHERE uuid = ? AND slot = ? AND item = ? AND order_id = ?").bind(o.mc_uuid, r.slot, r.item, o.id));
      }
    }
  }
  await env.DB.batch(stmts);
}

async function setStatus(request, env, o) {
  const { status } = await body(request);
  const notes = {
    open: "This order is open again.",
    paid: o.kind === "support" ? "Payment received. It counts toward the goal now. Thank you!" : "Payment received, thank you! Your items are on their way.",
    delivered: o.kind === "support" ? "All done. Thanks for supporting Anti-Horizon!" : `Delivered! Open the Cosmetics tab in the Anti-Horizon launcher, signed in as ${o.mc_name}, to wear your new things.`,
    cancelled: "This order was cancelled.",
  };
  if (!notes[status]) throw new Bad(400, "Unknown status");
  if (status === o.status) return json(await orderView(env, o, "staff"));
  await changeStatus(env, o, status, notes[status]);
  return json(await orderView(env, await order(env, String(o.id)), "staff"));
}

// ---------------------------------------------------------------- staff

async function overview(env) {
  const q = (sql, ...args) => env.DB.prepare(sql).bind(...args).first();
  const since = Date.now() - 30 * 86400000;
  const [counts, money, waiting, contact, accounts, week, sales, top, owners] = await Promise.all([
    env.DB.prepare("SELECT status, COUNT(*) AS n FROM orders GROUP BY status").all(),
    q("SELECT COALESCE(SUM(total), 0) AS total FROM orders WHERE status IN ('paid', 'delivered')"),
    q("SELECT COUNT(*) AS n FROM orders WHERE last_from = 'buyer' AND status != 'cancelled'"),
    q("SELECT COUNT(*) AS n FROM contact WHERE done = 0"),
    q("SELECT COUNT(*) AS n FROM accounts"),
    q("SELECT COALESCE(SUM(total), 0) AS total FROM orders WHERE status IN ('paid', 'delivered') AND paid_at > ?", Date.now() - 7 * 86400000),
    env.DB.prepare("SELECT paid_at, total, kind FROM orders WHERE status IN ('paid', 'delivered') AND paid_at > ? ORDER BY paid_at LIMIT 2000").bind(since).all(),
    env.DB.prepare(
      `SELECT i.slot, i.item, COUNT(*) AS n, SUM(i.price) AS revenue FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.status IN ('paid', 'delivered') GROUP BY i.slot, i.item ORDER BY n DESC, revenue DESC`,
    ).all(),
    env.DB.prepare("SELECT slot, item, COUNT(*) AS n FROM owned GROUP BY slot, item").all(),
  ]);
  const by = Object.fromEntries(counts.results.map((r) => [r.status, r.n]));
  return {
    orders: { open: by.open || 0, paid: by.paid || 0, delivered: by.delivered || 0, cancelled: by.cancelled || 0 },
    revenue: money.total, week: week.total, waiting: waiting.n, contact: contact.n, accounts: accounts.n, currency: CURRENCY,
    sales: sales.results.map((r) => [r.paid_at, r.total, r.kind]),
    sold: top.results.map((r) => ({ slot: r.slot, id: r.item, n: r.n, revenue: r.revenue })),
    owners: Object.fromEntries(owners.results.map((r) => [`${r.slot}/${r.item}`, r.n])),
    shop: await shop(env),
  };
}

async function staffOrders(env, status, q) {
  const where = [], args = [];
  if (status === "active") where.push("o.status IN ('open', 'paid')");
  else if (status === "waiting") where.push("o.last_from = 'buyer' AND o.status != 'cancelled'");
  else if (["open", "paid", "delivered", "cancelled"].includes(status)) {
    where.push("o.status = ?");
    args.push(status);
  }
  const text = String(q || "").trim().toLowerCase().slice(0, 60);
  if (/^#?\d+$/.test(text)) {
    where.push("o.id = ?");
    args.push(Number(text.replace("#", "")));
  } else if (text) {
    where.push("(lower(o.mc_name) LIKE ? OR lower(a.email) LIKE ?)");
    args.push(`%${text}%`, `%${text}%`);
  }
  const { results } = await env.DB.prepare(
    `SELECT o.*, a.email FROM orders o LEFT JOIN accounts a ON a.id = o.account ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY (o.last_from = 'buyer' AND o.updated > o.staff_seen) DESC, o.updated DESC LIMIT 200`,
  ).bind(...args).all();
  const items = await itemsOf(env, results.map((o) => o.id));
  return results.map((o) => ({ ...summary(o, items.get(o.id)), email: o.email, waiting: o.last_from === "buyer" && o.status !== "cancelled", unread: o.last_from === "buyer" && o.updated > o.staff_seen }));
}

async function setItem(request, env) {
  const b = await body(request);
  const slot = String(b.slot), id = String(b.id);
  if (slot === "cape") throw new Bad(400, "Capes always stay free: Mojang's rules don't allow selling them");
  if (!["wings", "head"].includes(slot) || !known(slot, id)) throw new Bad(400, "Unknown item");
  if (!STATUSES.includes(b.status)) throw new Bad(400, "Unknown status");
  let price = null, goal = null;
  if (b.status === "paid") {
    price = Math.round(Number(b.price));
    if (!(price >= 50 && price <= 100000)) throw new Bad(400, "Set a price from A$0.50 to A$1000");
  }
  if (b.status === "goal") {
    goal = String(b.goal || "");
    if (!(await env.DB.prepare("SELECT 1 FROM goals WHERE id = ?").bind(goal).first())) throw new Bad(400, "Pick a goal");
  }
  await env.DB.prepare(
    "INSERT INTO item_settings (slot, item, status, price, goal) VALUES (?, ?, ?, ?, ?) ON CONFLICT(slot, item) DO UPDATE SET status = excluded.status, price = excluded.price, goal = excluded.goal",
  ).bind(slot, id, b.status, price, goal).run();
  return json(await shop(env));
}

async function setGoal(request, env) {
  const b = await body(request);
  const id = String(b.id || "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  if (!id) throw new Bad(400, "Give the goal a name");
  const title = String(b.title || "").trim().slice(0, 80);
  if (!title) throw new Bad(400, "Give the goal a title");
  const target = Math.round(Number(b.target));
  if (!(target >= 100 && target <= 10000000)) throw new Bad(400, "Set a target from A$1");
  const raised = Math.max(0, Math.round(Number(b.raised) || 0));
  const reached = b.reached === true || raised >= target ? 1 : 0;
  await env.DB.prepare(
    `INSERT INTO goals (id, title, about, target, raised, reached, sort) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, about = excluded.about, target = excluded.target, raised = excluded.raised, reached = excluded.reached`,
  ).bind(id, title, String(b.about || "").slice(0, 200), target, raised, reached, Date.now()).run();
  return json(await shop(env));
}

async function dropGoal(env, id) {
  const s = await shop(env);
  if (["wings", "head"].some((slot) => s.items[slot].some((i) => i.status === "goal" && i.goal === id))) {
    throw new Bad(400, "Move its items to another status or goal first");
  }
  await env.DB.prepare("DELETE FROM goals WHERE id = ?").bind(id).run();
  return json(await shop(env));
}

async function contact(request, env) {
  await limit(env, `contact:${ip(request)}`, 4, 3600);
  const b = await body(request);
  const email = String(b.email || "").trim().toLowerCase();
  const subject = String(b.subject || "").trim().slice(0, 120);
  const text = String(b.body || "").trim();
  if (!EMAIL.test(email)) throw new Bad(400, "That email doesn't look right");
  if (!subject) throw new Bad(400, "Add a subject");
  if (text.length < 10) throw new Bad(400, "Tell us a bit more");
  if (text.length > 4000) throw new Bad(400, "That message is too long");
  await env.DB.prepare("INSERT INTO contact (email, subject, body, created) VALUES (?, ?, ?, ?)").bind(email, subject, text, Date.now()).run();
  await notify(env, `New contact message: ${subject}`);
  return json({ ok: true });
}

async function contactList(env) {
  const { results } = await env.DB.prepare("SELECT * FROM contact ORDER BY done, id DESC LIMIT 200").all();
  return results.map((r) => ({ ...r, done: !!r.done }));
}

async function contactDone(env, id) {
  await env.DB.prepare("UPDATE contact SET done = 1 WHERE id = ?").bind(Number(id) || 0).run();
  return json(await contactList(env));
}

async function grant(request, env, give) {
  const b = await body(request);
  const slot = String(b.slot), id = String(b.id);
  if (!["wings", "head"].includes(slot) || !known(slot, id)) throw new Bad(400, "Unknown item");
  const mc = await minecraft(String(b.minecraft || "").trim());
  if (give) {
    await env.DB.prepare("INSERT OR IGNORE INTO owned (uuid, slot, item, order_id, granted) VALUES (?, ?, ?, NULL, ?)").bind(mc.uuid, slot, id, Date.now()).run();
  } else {
    await env.DB.prepare("DELETE FROM owned WHERE uuid = ? AND slot = ? AND item = ?").bind(mc.uuid, slot, id).run();
  }
  return json({ minecraft: mc, owned: await ownedBy(env, mc.uuid) });
}

async function findAccounts(env, q) {
  const like = `%${q.trim().toLowerCase().slice(0, 60)}%`;
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.email, a.mc_name, a.created, (SELECT COUNT(*) FROM orders o WHERE o.account = a.id) AS orders
     FROM accounts a WHERE lower(a.email) LIKE ? OR lower(a.mc_name) LIKE ? ORDER BY a.id DESC LIMIT 50`,
  ).bind(like, like).all();
  return results;
}

/**
 * One player, for the dashboard: their store account (by ?account=<id>, or the account that uses ?name=), their
 * Minecraft name and ID, what they own and how they got it, and their orders. A Minecraft player with no account
 * (given things by hand) works too.
 */
async function player(env, params) {
  let acct = null, mc = null;
  const id = Number(params.get("account") || 0);
  const name = String(params.get("name") || "").trim();
  if (id) {
    acct = await env.DB.prepare("SELECT id, email, mc_name, mc_uuid, google, created FROM accounts WHERE id = ?").bind(id).first();
    if (!acct) throw new Bad(404, "No such account");
    if (acct.mc_uuid) mc = { name: acct.mc_name, uuid: acct.mc_uuid };
  } else if (name) {
    acct = await env.DB.prepare("SELECT id, email, mc_name, mc_uuid, google, created FROM accounts WHERE lower(mc_name) = lower(?) ORDER BY id DESC").bind(name).first();
    if (acct?.mc_uuid) mc = { name: acct.mc_name, uuid: acct.mc_uuid };
    else {
      const got = await minecraft(name);
      mc = { name: got.name, uuid: got.uuid };
    }
  } else {
    throw new Bad(400, "Give a Minecraft name or an account");
  }
  const [owned, orders] = await Promise.all([
    mc ? env.DB.prepare("SELECT slot, item, order_id, granted FROM owned WHERE uuid = ? ORDER BY granted DESC").bind(mc.uuid).all() : { results: [] },
    env.DB.prepare(`SELECT * FROM orders WHERE account = ? ${mc ? "OR mc_uuid = ?" : ""} ORDER BY id DESC LIMIT 100`).bind(...(mc ? [acct?.id || 0, mc.uuid] : [acct?.id || 0])).all(),
  ]);
  const items = await itemsOf(env, orders.results.map((o) => o.id));
  return {
    account: acct ? { id: acct.id, email: acct.email, google: !!acct.google, created: acct.created } : null,
    minecraft: mc,
    owned: owned.results.map((r) => ({ slot: r.slot, id: r.item, order: r.order_id, granted: r.granted })),
    orders: orders.results.map((o) => summary(o, items.get(o.id))),
  };
}

/** A short note to the team's Discord channel, if STAFF_WEBHOOK is set (no emails or personal details in it). */
async function notify(env, text) {
  if (!env.STAFF_WEBHOOK) return;
  try {
    await fetch(env.STAFF_WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: `${text}\nhttps://anti-horizon.com/store/staff/` }) });
  } catch {
    // a missed note is fine: the dashboard has everything
  }
}

// ---------------------------------------------------------------- skins for the try-on preview

/** A player's skin (as a data URL) and arm style, for the store's 3D preview. */
async function skin(name) {
  const mc = await minecraft(decodeURIComponent(name));
  const tex = await textures(mc);
  if (!tex) throw new Bad(502, "Couldn't get that skin right now. Try again in a moment.");
  const url = tex.textures?.SKIN?.url;
  if (!url || !/^https?:\/\/textures\.minecraft\.net\//.test(url)) throw new Bad(404, "That player has the default skin");
  const png = await fetch(url.replace(/^http:/, "https:"));
  if (!png.ok) throw new Bad(502, "Couldn't get the skin");
  const bytes = new Uint8Array(await png.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return json({ name: mc.name, slim: tex.textures.SKIN.metadata?.model === "slim", skin: `data:image/png;base64,${btoa(bin)}` }, 200,
    { "Cache-Control": "public, max-age=3600", "X-Lookup": mc.via || "" });
}
