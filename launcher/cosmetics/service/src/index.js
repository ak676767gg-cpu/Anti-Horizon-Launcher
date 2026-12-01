// The Anti-Horizon cosmetics service: which cape, wings and head piece each player wears, and the store
// (src/store.js: accounts, orders, goals, who owns which paid cosmetics).
//
// For wearing, it stores only a Minecraft player ID (UUID), the IDs of the cosmetics they picked and when. The store
// keeps more (see store.js): only for people who make a store account.
//
//   GET  /v1/players?ids=<uuid>,<uuid>,...   what up to 100 players wear (the client mod asks about players near you)
//   POST /v1/login/challenge               a one-time challenge to sign
//   POST /v1/login/key {uuid, name, challenge, expiresAt, publicKey, keySignature, signature}
//                                           the account's player certificate and the signed challenge: a token
//   POST /v1/login/start, /v1/login/finish  the old sign-in (Mojang's "joined" check), for launchers before 0.2.19
//   GET  /v1/me / PUT /v1/me {cape, wings, head}   your own cosmetics (with the token from login/key), and which
//                                                   paid ones you own; paid ones can only be worn once owned
//   /v1/store..., /v1/staff..., /v1/skin/<name>      the store (store.js)
//
// Signing in uses the player certificate every Minecraft account has (the key it signs chat with): the launcher gets
// it from Mojang, signs this service's challenge with its private key, and sends the certificate and the signature.
// The service checks Mojang's signature on the certificate (that key belongs to that player, until it runs out)
// with Mojang's public keys, then the signature on the challenge. Nothing is asked of Mojang from here, which
// matters: Mojang turns away requests from Cloudflare's network. The service never sees a password, a token, or
// the private key.
import catalog from "../../catalog.json";
import { PLAYER_CERT_KEYS } from "./mojang-keys.js";
import { mayWear, ownedBy, store } from "./store.js";

const KNOWN = {
  cape: new Set(catalog.cape.map((c) => c.id)),
  wings: new Set(catalog.wings.map((c) => c.id)),
  head: new Set(catalog.head.map((c) => c.id)),
};
const SLOTS = ["cape", "wings", "head"];
const UUID = /^[0-9a-f]{32}$/;
const NAME = /^[A-Za-z0-9_]{1,16}$/;
const TOKEN_DAYS = 30;
const CHALLENGE_SECONDS = 120;
const enc = new TextEncoder();

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    try {
      const shop = await store(request, env, url);
      if (shop) return shop;
      switch (route) {
        case "GET /v1/players":
          return await players(url, env);
        case "POST /v1/login/challenge":
          return await loginChallenge(env);
        case "POST /v1/login/key":
          return await loginKey(request, env);
        case "POST /v1/login/start":
          return await loginStart(request, env);
        case "POST /v1/login/finish":
          return await loginFinish(request, env);
        case "GET /v1/me":
          return await getMe(request, env);
        case "PUT /v1/me":
          return await putMe(request, env);
        case "GET /v1/catalog":
          return json(catalog, 200, { "Cache-Control": "public, max-age=300" });
        case "GET /":
          return new Response(
            "Anti-Horizon cosmetics service. What it stores and why: https://anti-horizon.com/privacy/\n",
            { headers: { "Content-Type": "text/plain; charset=utf-8" } },
          );
        default:
          return json({ error: "Not found" }, 404);
      }
    } catch (err) {
      if (err instanceof Bad) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: "Something went wrong" }, 500);
    }
  },
};

class Bad extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff", ...headers },
  });
}

async function body(request) {
  if ((request.headers.get("Content-Length") | 0) > 4096) throw new Bad(413, "Too big");
  try {
    return await request.json();
  } catch {
    throw new Bad(400, "Send JSON");
  }
}

// ---------------------------------------------------------------- looks

async function players(url, env) {
  const ids = [...new Set((url.searchParams.get("ids") || "").toLowerCase().split(","))].filter((id) => UUID.test(id));
  if (ids.length === 0) return json({}, 200, { "Cache-Control": "public, max-age=60" });
  if (ids.length > 100) throw new Bad(400, "At most 100 players at a time");
  const { results } = await env.DB.prepare(
    `SELECT uuid, cape, wings, head FROM looks WHERE uuid IN (${ids.map(() => "?").join(",")})`,
  ).bind(...ids).all();
  const out = {};
  for (const r of results) out[r.uuid] = clean(r);
  return json(out, 200, { "Cache-Control": "public, max-age=60" });
}

function clean(r) {
  const look = {};
  for (const s of SLOTS) if (r[s]) look[s] = r[s];
  return look;
}

async function getMe(request, env) {
  const uuid = await signedIn(request, env);
  const row = await env.DB.prepare("SELECT cape, wings, head FROM looks WHERE uuid = ?").bind(uuid).first();
  return json({ uuid, ...(row ? clean(row) : {}), owned: await ownedBy(env, uuid) });
}

async function putMe(request, env) {
  const uuid = await signedIn(request, env);
  const b = await body(request);
  const look = {};
  for (const s of SLOTS) {
    const v = b[s] ?? null;
    if (v !== null && !(typeof v === "string" && KNOWN[s].has(v))) throw new Bad(400, `Unknown ${s}`);
    if (v !== null && !(await mayWear(env, uuid, s, v))) throw new Bad(403, "You don't own that yet: get it in the store at anti-horizon.com/store");
    look[s] = v;
  }
  if (SLOTS.every((s) => look[s] === null)) {
    await env.DB.prepare("DELETE FROM looks WHERE uuid = ?").bind(uuid).run();
  } else {
    await env.DB.prepare(
      `INSERT INTO looks (uuid, cape, wings, head, updated) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(uuid) DO UPDATE SET cape = excluded.cape, wings = excluded.wings, head = excluded.head, updated = excluded.updated`,
    ).bind(uuid, look.cape, look.wings, look.head, Date.now()).run();
  }
  return json({ uuid, ...clean(look), owned: await ownedBy(env, uuid) });
}

// ---------------------------------------------------------------- signing in

async function hmac(env, text) {
  if (!env.SECRET || env.SECRET.length < 32) throw new Error("SECRET isn't set");
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The server ID for this player and minute: made here, so a Minecraft server elsewhere can't use a join it saw. */
async function serverId(env, name, minute) {
  return (await hmac(env, `join|${name.toLowerCase()}|${minute}`)).slice(0, 40);
}

async function loginStart(request, env) {
  const { name } = await body(request);
  if (typeof name !== "string" || !NAME.test(name)) throw new Bad(400, "Not a Minecraft name");
  return json({ serverId: await serverId(env, name, Math.floor(Date.now() / 60000)) });
}

async function loginFinish(request, env) {
  const { name, serverId: sid } = await body(request);
  if (typeof name !== "string" || !NAME.test(name) || typeof sid !== "string") throw new Bad(400, "Name and server ID, please");
  const minute = Math.floor(Date.now() / 60000);
  const ok = same(sid, await serverId(env, name, minute)) || same(sid, await serverId(env, name, minute - 1));
  if (!ok) throw new Bad(400, "That server ID is old or not from here; start again");
  const check = new URL(env.MOJANG_HAS_JOINED || "https://sessionserver.mojang.com/session/minecraft/hasJoined");
  check.searchParams.set("username", name);
  check.searchParams.set("serverId", sid);
  const res = await fetch(check, { headers: { "User-Agent": "AntiHorizonCosmetics" } });
  if (res.status !== 200) throw new Bad(403, `Mojang didn't confirm the sign-in (HTTP ${res.status}). Update the launcher: newer ones sign in another way.`);
  const profile = await res.json();
  const uuid = String(profile.id || "").toLowerCase();
  if (!UUID.test(uuid)) throw new Bad(502, "Mojang's answer had no player ID");
  const exp = Math.floor(Date.now() / 1000) + TOKEN_DAYS * 86400;
  const token = `${uuid}.${exp}.${await hmac(env, `token|${uuid}|${exp}`)}`;
  return json({ token, uuid, name: profile.name, expires: exp });
}

/** A challenge for the launcher to sign: when it was made, a random part, and this service's seal on both. */
async function loginChallenge(env) {
  const made = `${Math.floor(Date.now() / 1000)}.${crypto.randomUUID().replace(/-/g, "")}`;
  return json({ challenge: `${made}.${await hmac(env, `challenge|${made}`)}` });
}

const unbase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** Java's Instant.parse(text).toEpochMilli(), for Mojang's expiresAt ("2026-12-03T01:02:03.456789Z"). */
function epochMillis(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))?(?:Z|([+-])(\d\d):(\d\d))$/.exec(text);
  if (!m) return NaN;
  const offset = m[8] ? (m[8] === "-" ? -1 : 1) * (+m[9] * 60 + +m[10]) * 60000 : 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + Number((m[7] || "").padEnd(3, "0").slice(0, 3)) - offset;
}

let mojangKeys = null;
/** Whether one of Mojang's player certificate keys signed these bytes (SHA1withRSA, as Minecraft checks it). */
async function mojangSigned(env, bytes, signature) {
  // Tests run with their own stand-in for Mojang's keys (MOJANG_CERT_KEYS, in .dev.vars only).
  mojangKeys ||= Promise.all((env.MOJANG_CERT_KEYS ? env.MOJANG_CERT_KEYS.split(",") : PLAYER_CERT_KEYS).map((k) =>
    crypto.subtle.importKey("spki", unbase64(k.trim()), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" }, false, ["verify"])));
  for (const key of await mojangKeys) {
    if (await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, bytes)) return true;
  }
  return false;
}

async function loginKey(request, env) {
  const b = await body(request);
  const challenge = String(b.challenge || "");
  const [made, nonce, seal] = challenge.split(".");
  if (!/^\d+$/.test(made || "") || !/^[0-9a-f]{32}$/.test(nonce || "") || !same(seal, await hmac(env, `challenge|${made}.${nonce}`))) {
    throw new Bad(400, "That challenge isn't from here; start again");
  }
  if (Date.now() / 1000 - Number(made) > CHALLENGE_SECONDS) throw new Bad(400, "That sign-in took too long; start again");
  const uuid = String(b.uuid || "").replace(/-/g, "").toLowerCase();
  if (!UUID.test(uuid)) throw new Bad(400, "That isn't a player ID");
  const expires = epochMillis(String(b.expiresAt || ""));
  if (!(expires > Date.now())) throw new Bad(400, "That player certificate has run out; sign in again");
  let key, mojangSig, sig;
  try {
    key = unbase64(String(b.publicKey || "").replace(/\s/g, ""));
    mojangSig = unbase64(String(b.keySignature || ""));
    sig = unbase64(String(b.signature || ""));
  } catch {
    throw new Bad(400, "The key or a signature isn't readable");
  }
  if (!key.length || key.length > 1024 || mojangSig.length > 1024 || sig.length > 1024) throw new Bad(400, "The key or a signature isn't readable");

  // Mojang's signature covers the player ID, when the key runs out, and the key (Minecraft's ProfilePublicKey).
  const signed = new Uint8Array(24 + key.length);
  for (let i = 0; i < 16; i++) signed[i] = parseInt(uuid.slice(i * 2, i * 2 + 2), 16);
  new DataView(signed.buffer).setBigInt64(16, BigInt(expires));
  signed.set(key, 24);
  if (!(await mojangSigned(env, signed, mojangSig))) throw new Bad(403, "Mojang didn't sign that key for this player");

  // The challenge, signed with the private half of that key. The words around it keep the signature from meaning
  // anything anywhere else (a chat message, say).
  let pub;
  try {
    pub = await crypto.subtle.importKey("spki", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch {
    throw new Bad(400, "The key isn't readable");
  }
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, sig, enc.encode(`anti-horizon-cosmetics|${challenge}|${uuid}`)))) {
    throw new Bad(403, "The challenge wasn't signed with that key");
  }

  const exp = Math.floor(Date.now() / 1000) + TOKEN_DAYS * 86400;
  const token = `${uuid}.${exp}.${await hmac(env, `token|${uuid}|${exp}`)}`;
  return json({ token, uuid, name: typeof b.name === "string" && NAME.test(b.name) ? b.name : null, expires: exp });
}

async function signedIn(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const [uuid, exp, sig] = auth.replace(/^Bearer\s+/i, "").split(".");
  if (!UUID.test(uuid || "") || !/^\d+$/.test(exp || "") || Number(exp) < Date.now() / 1000) throw new Bad(401, "Sign in again");
  if (!same(sig, await hmac(env, `token|${uuid}|${exp}`))) throw new Bad(401, "Sign in again");
  return uuid;
}
