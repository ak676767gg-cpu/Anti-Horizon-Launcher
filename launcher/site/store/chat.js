// An order's page, for its buyer (account.js) and for staff (staff.js): what's on it, where it's up to, and its chat.
"use strict";

const OrderView = (() => {
  const { h, icon, money, when, day, thumb, nameOf, face } = Store;
  const STEPS = [["open", "Placed"], ["paid", "Paid"], ["delivered", "Delivered"]];

  function timeline(o) {
    if (o.status === "cancelled") return h("p", { class: "pill cancelled" }, "Cancelled");
    const at = STEPS.findIndex(([k]) => k === o.status);
    const times = [o.created, o.paidAt, o.deliveredAt];
    return h("div", { class: "timeline" }, STEPS.map(([, label], i) => h("div", { class: i < at ? "done" : i === at ? (i === 2 ? "done" : "now") : "" },
      h("b", {}, label), times[i] ? day(times[i]) : i === at + 1 ? (i === 1 ? "Waiting for payment" : "Next") : "")));
  }

  async function items(o) {
    if (o.kind === "support") return h("div", { class: "items-table" }, h("div", { class: "line-item" }, h("img", { src: "/logo.svg", alt: "" }),
      h("div", {}, h("b", {}, "Support for a community goal"), h("small", {}, o.goal || "")), h("b", {}, money(o.total))));
    const rows = await Promise.all(o.items.map(async (it) => h("div", { class: "line-item" }, h("img", { src: thumb(it.slot, it.id), alt: "" }),
      h("div", {}, h("b", {}, await nameOf(it.slot, it.id)), h("small", {}, Store.SLOT_NAME[it.slot])), h("b", {}, money(it.price)))));
    return h("div", { class: "items-table" }, rows, h("div", { class: "total", style: { padding: "6px 4px 0" } }, h("span", {}, "Total"), h("b", {}, money(o.total))));
  }

  /** The chat: `mine` says which side is "me" (the buyer's page: not staff; the staff page: staff). */
  function chat(o, { staffSide, send }) {
    const box = h("div", { class: "msgs", "aria-live": "polite" });
    const buyerFace = face(o.minecraft);
    for (const m of o.messages) {
      const me = m.staff === staffSide;
      const av = h("span", { class: "av" });
      if (m.staff) av.append(h("img", { src: "/logo.svg", alt: "", style: { imageRendering: "auto", padding: "5px" } }));
      else buyerFace.then((u) => u && av.append(h("img", { src: u, alt: "" })));
      box.append(h("div", { class: me ? "msg me" : "msg" }, av,
        h("div", {}, h("div", { class: "bubble" }, m.body), h("div", { class: "meta" }, `${m.staff ? "Anti-Horizon" : m.author} · ${when(m.created)}`))));
    }
    const text = h("textarea", { placeholder: "Write a message", maxlength: "2000", "aria-label": "Message", rows: "1" });
    const go = h("button", { class: "btn btn-gold", type: "submit", "aria-label": "Send" }, icon("send"));
    const err = h("p", { class: "err", role: "alert", style: { padding: "0 12px 10px" } });
    text.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    const form = h("form", { class: "compose", onsubmit: async (e) => {
      e.preventDefault();
      const body = text.value.trim();
      if (!body) return;
      go.disabled = true;
      err.textContent = "";
      try { await send(body); } catch (ex) { err.textContent = ex.message; go.disabled = false; }
    } }, text, go);
    const wrap = h("div", { class: "chat" }, box, h("div", {}, form, err));
    requestAnimationFrame(() => (box.scrollTop = box.scrollHeight));
    return wrap;
  }

  return { timeline, items, chat };
})();
