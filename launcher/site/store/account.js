// Your account: sign in or make one; then your Minecraft name, what you own, your orders (all of them: your purchase
// history) and each order's chat with the team.
"use strict";

(async () => {
  const { h, $, icon, money, day, thumb, api, account, signOut, header, face, nameOf } = Store;
  header();
  const app = $("#app");
  let poll = 0;

  async function render() {
    clearInterval(poll);
    const me = await account(true).catch(() => null);
    if (!me) return renderAuth();
    const m = location.hash.match(/^#order-(\d+)$/);
    const orders = await api("GET", "/v1/store/orders").catch(() => []);
    const side = await sidebar(me);
    const main = h("div", { class: "orders-main" });
    app.replaceChildren(h("h1", {}, "Your account"), h("p", { class: "muted" }, me.email), h("div", { class: "acct" }, side, main));
    if (m) await renderOrder(main, m[1]);
    else renderOrders(main, orders);
  }

  // ---------------------------------------------------------------- signed out
  function renderAuth() {
    app.replaceChildren(h("div", { class: "auth" },
      h("div", { style: { display: "grid", gap: "8px" } }, h("span", { class: "eyebrow" }, "Anti-Horizon store"), h("h1", { style: { margin: 0 } }, "Your account")),
      Store.authPanel({ then: () => render() }),
      h("p", { class: "muted", style: { fontSize: ".86rem" } }, "We keep your email, a scrambled copy of your password (or your Google sign-in) and your Minecraft name, only to run your orders. Forgot your password? Write to us with the store's contact form.")));
  }

  // ---------------------------------------------------------------- the side: you, what you own
  async function sidebar(me) {
    const img = h("img", { class: "face", alt: "" });
    if (me.minecraft) face(me.minecraft.name).then((u) => u && (img.src = u));
    const owned = me.owned.length
      ? h("div", { class: "owned-list" }, await Promise.all(me.owned.map(async (o) => h("img", { src: thumb(o.slot, o.id), alt: await nameOf(o.slot, o.id), title: await nameOf(o.slot, o.id) }))))
      : h("p", { class: "muted", style: { fontSize: ".9rem" } }, "Nothing yet. Capes and free pieces don't need buying: pick them in the launcher.");
    return h("aside", { class: "side" },
      h("div", { class: "box" }, h("h3", {}, "Minecraft"),
        h("div", { class: "who" }, img, h("div", {}, h("b", {}, me.minecraft?.name || "Not set"), h("small", { class: "muted" }, "Cosmetics go to this account"))),
        h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => Store.askMinecraft(render) }, me.minecraft ? "Change" : "Add your Minecraft name")),
      h("div", { class: "box" }, h("h3", {}, "You own"), owned, me.owned.length ? h("p", { class: "muted", style: { fontSize: ".86rem" } }, "Wear them from the Cosmetics tab in the Anti-Horizon launcher.") : null),
      h("div", { class: "box" }, h("h3", {}, "Account"),
        me.google ? h("p", { class: "muted", style: { fontSize: ".86rem" } }, "Signs in with Google") : null,
        h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => changePassword(me) }, me.password ? "Change password" : "Add a password"),
        me.staff ? h("a", { class: "btn btn-line btn-sm", href: "/store/staff/" }, "Staff dashboard") : null,
        h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: async () => { await signOut(); render(); } }, "Sign out")));
  }

  function changePassword(me) {
    const err = h("p", { class: "err", role: "alert" });
    const cur = h("input", { type: "password", id: "p-cur", autocomplete: "current-password", required: !!me.password });
    const next = h("input", { type: "password", id: "p-new", autocomplete: "new-password", required: true, minlength: "8" });
    const d = Store.modal("Change password", h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api("PUT", "/v1/store/account", { password: cur.value, newPassword: next.value });
        d.close();
        Store.toast("Password changed");
      } catch (ex) { err.textContent = ex.message; }
    } },
      me.password ? h("div", { class: "field" }, h("label", { for: "p-cur" }, "Current password"), cur) : null,
      h("div", { class: "field" }, h("label", { for: "p-new" }, "New password"), next), err,
      h("button", { class: "btn btn-gold btn-lg", type: "submit" }, "Save")));
  }

  // ---------------------------------------------------------------- your orders
  function renderOrders(main, orders) {
    main.replaceChildren(h("div", { class: "order-top" }, h("h2", { style: { fontSize: "1.3rem" } }, "Your orders"), h("a", { class: "btn btn-line btn-sm", href: "/store/" }, "Back to the store")));
    if (!orders.length) return main.append(h("p", { class: "empty" }, "No orders yet. Everything you order shows up here, with a chat with us for each."));
    main.append(h("div", { class: "orders" }, orders.map((o) => h("a", { class: "order-row", href: `#order-${o.id}` },
      h("span", { class: "thumbs" }, o.kind === "support" ? h("img", { src: "/logo.svg", alt: "" }) : o.items.slice(0, 4).map((it) => h("img", { src: thumb(it.slot, it.id), alt: "" }))),
      h("span", {}, h("b", {}, `Order #${o.id}`, o.unread ? [" ", h("i", { class: "unread", title: "New message" })] : null),
        h("small", {}, `${day(o.created)} · ${o.kind === "support" ? "Goal support" : `${o.items.length} item${o.items.length === 1 ? "" : "s"}`}`)),
      h("span", { style: { display: "grid", justifyItems: "end", gap: "6px" } }, h("span", { class: `pill ${o.status}` }, o.status), h("b", {}, money(o.total)))))));
  }

  async function renderOrder(main, id) {
    let o;
    try {
      o = await api("GET", `/v1/store/orders/${id}`);
    } catch (e) {
      return main.replaceChildren(h("p", { class: "err" }, e.message), h("a", { class: "btn btn-line btn-sm", href: "#" }, "Your orders"));
    }
    const paint = async (order, sent) => {
      const draft = sent ? "" : main.querySelector(".compose textarea")?.value || "";
      o = order;
      const cancel = o.status === "open" ? h("button", { class: "btn btn-bad btn-sm", type: "button", onclick: async () => {
        if (!confirm("Cancel this order?")) return;
        try { paint(await api("POST", `/v1/store/orders/${o.id}/cancel`)); } catch (ex) { Store.toast(ex.message); }
      } }, "Cancel order") : null;
      main.replaceChildren(h("div", { class: "order" },
        h("div", { class: "order-top" }, h("a", { class: "btn btn-ghost btn-sm", href: "#" }, "← Your orders"), h("span", { class: `pill ${o.status}` }, o.status)),
        h("h2", { style: { fontSize: "1.4rem" } }, `Order #${o.id}`),
        OrderView.timeline(o),
        await OrderView.items(o),
        o.status === "open" ? h("p", { class: "safe" }, icon("shield"), h("span", {}, "We'll tell you here how to pay. Only pay the way we say in this chat.")) : null,
        OrderView.chat(o, { staffSide: false, send: async (body) => paint(await api("POST", `/v1/store/orders/${o.id}/messages`, { body }), true) }),
        cancel));
      const box = main.querySelector(".compose textarea");
      if (box && draft) box.value = draft;
    };
    await paint(o);
    // New messages show up on their own while the page is open.
    poll = setInterval(async () => {
      if (document.hidden) return;
      try {
        const fresh = await api("GET", `/v1/store/orders/${o.id}`);
        if (fresh.messages.length !== o.messages.length || fresh.status !== o.status) paint(fresh);
      } catch {}
    }, 8000);
  }

  addEventListener("hashchange", render);
  render();
})();
