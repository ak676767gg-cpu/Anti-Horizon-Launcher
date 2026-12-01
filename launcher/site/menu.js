// The account menu in every page's top bar: "Sign in" (or your Minecraft face and name), opening a list of your cart,
// your chat with us and your orders. On store pages the cart opens in place (store.js passes its own hooks);
// elsewhere the links go to the store.
"use strict";

const AccountMenu = (() => {
  const LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  const API = LOCAL ? "http://127.0.0.1:8787" : "https://cosmetics.anti-horizon.com";
  const token = () => { try { return localStorage.getItem("ah-store-token") || ""; } catch { return ""; } };
  const cartCount = () => { try { return JSON.parse(localStorage.getItem("ah-store-cart") || "[]").length; } catch { return 0; } };
  let hooks = {}, host = null, me = null, orders = null, isOpen = false, faceUrl = null, faceFor = null;

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : String(kid));
    return el;
  }
  const PATHS = {
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
    bag: '<path d="M5 8h14l-1.2 11.2a2 2 0 0 1-2 1.8H8.2a2 2 0 0 1-2-1.8z"/><path d="M9 8V6.5a3 3 0 0 1 6 0V8"/>',
    chat: '<path d="M4 5h16v11H8l-4 4z"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z"/>',
    out: '<path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"/>',
    caret: '<path d="M6 9l6 6 6-6"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
  };
  function icon(n) {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, v);
    s.innerHTML = PATHS[n];
    return s;
  }

  async function call(path) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token()}` } });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  async function account(fresh) {
    if (hooks.account) return hooks.account(fresh);
    if (!token()) return null;
    try { return await call("/v1/store/account"); } catch { return null; }
  }
  /** Your Minecraft face from your skin (the store's own helper when it's there). */
  async function face(name) {
    if (!name) return null;
    if (window.Store?.face) return Store.face(name);
    try {
      const s = await (await fetch(`${API}/v1/skin/${encodeURIComponent(name)}`)).json();
      return await new Promise((ok) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement("canvas");
          c.width = c.height = 8;
          const g = c.getContext("2d");
          g.drawImage(img, 8, 8, 8, 8, 0, 0, 8, 8);
          g.drawImage(img, 40, 8, 8, 8, 0, 0, 8, 8);
          ok(c.toDataURL());
        };
        img.onerror = () => ok(null);
        img.src = s.skin;
      });
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- where each item goes
  function openCart() {
    close();
    if (hooks.openCart) hooks.openCart();
    else location.href = "/store/#cart";
  }
  /** The chat to open: one with a new message, else the order in progress, else the newest. */
  function chatTarget() {
    if (!orders || !orders.length) return null;
    return (orders.find((o) => o.unread) || orders.find((o) => o.status === "open" || o.status === "paid") || orders[0]).id;
  }
  function go(href) {
    close();
    location.href = href;
    if (href.includes("#") && location.pathname === new URL(href, location.href).pathname) dispatchEvent(new HashChangeEvent("hashchange"));
  }

  // ---------------------------------------------------------------- drawing
  function paint() {
    if (!host) return;
    const n = (hooks.cartCount || cartCount)();
    const button = h("button", { class: "acct-btn", type: "button", "aria-haspopup": "menu", "aria-expanded": String(isOpen), onclick: (e) => { e.stopPropagation(); isOpen ? close() : open(); } });
    if (me) {
      const img = h("img", { class: "acct-face", alt: "" });
      const name = me.minecraft?.name || null;
      if (faceFor === name && faceUrl) img.src = faceUrl;
      else face(name).then((u) => { faceFor = name; faceUrl = u; if (u) img.src = u; });
      button.append(img, h("span", { class: "acct-label" }, name || "Account"));
    } else button.append(icon("user"), h("span", { class: "acct-label" }, "Sign in"));
    if (n) button.append(h("span", { class: "acct-count", title: `${n} in your cart` }, String(n)));
    if (me?.unread) button.append(h("i", { class: "acct-dot", title: "New message" }));
    button.append(icon("caret"));

    const item = (ico, label, onclick, extra) => h("button", { class: "acct-item", type: "button", role: "menuitem", onclick }, icon(ico), h("span", {}, label), extra || null);
    const chatId = chatTarget();
    const list = me
      ? [
        h("div", { class: "acct-who" }, h("b", {}, me.minecraft?.name || "Your account"), h("small", {}, me.email)),
        item("bag", "Cart", openCart, n ? h("span", { class: "acct-count" }, String(n)) : null),
        item("chat", "Chat", () => go(chatId ? `/store/account/#order-${chatId}` : "/store/account/"), me.unread ? h("i", { class: "acct-dot in" }) : orders && !orders.length ? h("small", {}, "No orders yet") : null),
        item("list", "Orders", () => go("/store/account/")),
        item("spark", "Store", () => go("/store/")),
        me.staff ? item("shield", "Staff dashboard", () => go("/store/staff/")) : null,
        h("hr"),
        item("out", "Sign out", async () => {
          close();
          if (hooks.signOut) await hooks.signOut();
          else {
            try { await fetch(`${API}/v1/store/logout`, { method: "POST", headers: { Authorization: `Bearer ${token()}` } }); } catch {}
            try { localStorage.removeItem("ah-store-token"); } catch {}
          }
          me = null;
          orders = null;
          paint();
        }),
      ]
      : [
        h("a", { class: "btn btn-gold acct-signin", href: "/store/account/" }, "Sign in or create an account"),
        item("bag", "Cart", openCart, n ? h("span", { class: "acct-count" }, String(n)) : null),
        item("chat", "Chat", () => go("/store/account/")),
        item("list", "Orders", () => go("/store/account/")),
        item("spark", "Store", () => go("/store/")),
      ];
    const drop = h("div", { class: "acct-drop", role: "menu", "aria-label": "Your account", hidden: !isOpen }, list);
    host.replaceChildren(h("div", { class: "acct-menu" }, button, drop));
  }

  async function open() {
    isOpen = true;
    paint();
    host.querySelector(".acct-item, .acct-signin")?.focus();
    if (me && token()) {
      try { orders = await call("/v1/store/orders"); } catch { orders = null; }
      if (isOpen) { paint(); host.querySelector(".acct-item")?.focus(); }
    }
  }
  function close() {
    if (!isOpen) return;
    isOpen = false;
    paint();
  }

  async function load(fresh) {
    me = await account(fresh).catch(() => null);
    paint();
  }

  /** Puts the menu in `el`. Hooks (all optional): account(fresh), openCart(), signOut(), cartCount(). */
  function mount(el, opts = {}) {
    host = el;
    hooks = opts;
    paint();
    load(false);
  }

  document.addEventListener("click", (e) => { if (isOpen && host && !host.contains(e.target)) close(); });
  document.addEventListener("keydown", (e) => {
    if (!isOpen) return;
    if (e.key === "Escape") { close(); host.querySelector(".acct-btn")?.focus(); }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const items = [...host.querySelectorAll(".acct-signin, .acct-item")];
      const i = items.indexOf(document.activeElement);
      items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      e.preventDefault();
    }
  });
  addEventListener("storage", (e) => { if (e.key === "ah-store-cart" || e.key === "ah-store-token") load(true); });

  /** Repaints with this account (or null: signed out), without asking the service. */
  function update(account) {
    me = account;
    if (!me) orders = null;
    paint();
  }

  return { mount, update, refresh: () => load(false), reload: () => load(true) };
})();

window.AccountMenu = AccountMenu;

// Pages that aren't the store just mark where the menu goes.
document.addEventListener("DOMContentLoaded", () => {
  for (const el of document.querySelectorAll("[data-account-menu]")) if (!window.Store) AccountMenu.mount(el);
});
