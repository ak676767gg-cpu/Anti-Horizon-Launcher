// The storefront: a 3D try-on stage beside the catalog, community goals, and the contact form.
"use strict";

(async () => {
  const { h, $, icon, money, toast, ABOUT, GLOW, thumb, api, shop, account, cart, header, signIn, modal, skin, ASSETS } = Store;
  header();
  for (const el of document.querySelectorAll("[data-i]")) el.prepend(icon(el.dataset.i));
  $("#stage-spin").append(icon("turn"));

  const state = { tab: "wings", look: { cape: "clip-galactic-core", wings: "horizon", head: "halo" }, catalog: null, shop: null, me: null, who: null };

  // ---------------------------------------------------------------- the stage
  const canvas = $("#stage");
  let viewer = null;
  const fit = () => {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(r.width * dpr);
    canvas.height = Math.round(r.height * dpr);
  };
  function wear() {
    viewer?.set(state.skin || Preview3D.mannequin(), state.slim, state.look);
    paintOutfit();
    // Wings made to fly can be seen flying.
    $("#stage-fly").hidden = !(viewer && state.look.wings && viewer.rigged.has(state.look.wings));
  }

  const [catalog, s, me] = await Promise.all([Store.catalog(), shop().catch(() => null), account().catch(() => null)]);
  state.catalog = catalog;
  state.shop = s;
  state.me = me;
  try {
    fit();
    viewer = new Preview3D.Viewer(canvas, { catalog, base: ASSETS, video: (id) => Promise.resolve(`/launcher/clips/${id}.mp4`), yaw: 200, pitch: 10, zoom: 0.9, target: 5 });
    addEventListener("resize", fit);
    wear();
    viewer.run();
  } catch {
    canvas.replaceWith(h("p", { class: "empty" }, "The 3D preview needs WebGL, which this browser has turned off."));
  }
  $("#stage-spin").addEventListener("click", () => { if (viewer) viewer.spin = !viewer.spin; });
  $("#stage-fly").addEventListener("click", (e) => {
    if (!viewer) return;
    viewer.flying = !viewer.flying;
    e.currentTarget.setAttribute("aria-pressed", String(viewer.flying));
    e.currentTarget.lastChild.textContent = viewer.flying ? "Flying" : "Fly";
  });
  $("#stage-fly").prepend(icon("spark"));
  if (me?.minecraft) tryOn(me.minecraft.name, true);

  async function tryOn(name, quiet) {
    const err = $("#tryon-err");
    err.textContent = "";
    try {
      const p = await skin(name);
      state.skin = p.skin;
      state.slim = p.slim;
      state.who = p.name;
      $("#stage-who").textContent = p.name;
      $("#stage-sub").textContent = "Drag to turn";
      wear();
    } catch (e) {
      if (!quiet) err.textContent = e.message;
    }
  }
  $("#tryon").addEventListener("submit", (e) => {
    e.preventDefault();
    const n = $("#tryon-name").value.trim();
    if (n) tryOn(n);
  });

  function paintOutfit() {
    const list = $("#outfit");
    const on = ["cape", "wings", "head"].filter((k) => state.look[k]);
    list.replaceChildren(...on.map((k) => {
      const item = (catalog[k] || []).find((c) => c.id === state.look[k]);
      return h("button", { class: "chip", type: "button", "aria-pressed": "true", title: "Take it off", onclick: () => { state.look[k] = null; wear(); paintGrid(); } },
        item?.name || state.look[k], icon("close"));
    }));
    if (!on.length) list.append(h("span", { class: "muted" }, "Nothing on. Pick something to try it."));
  }

  // ---------------------------------------------------------------- the catalog
  const owned = (slot, id) => !!state.me?.owned?.some((o) => o.slot === slot && o.id === id);
  const statusOf = (slot, id) => (slot === "cape" ? { status: "free" } : state.shop?.items[slot]?.find((x) => x.id === id) || { status: "paid" });
  // Collection names come with the catalog; a collection can be picked to see only its pieces.
  const SETS = catalog.sets || {};
  const pickSet = {};
  const tintGlow = (c) => (c.tint ? `rgba(${c.tint.join(",")},.3)` : "rgba(216,188,141,.22)");
  const goalName = (gid) => state.shop?.goals.find((g) => g.id === gid)?.title || "a community goal";
  const NOTES = {
    wings: "Wings that rest on your back and sway as you move, then beat hard when you glide. Wearing an elytra? The wings take its place.",
    head: "Something above or around your head. A helmet doesn't hide halos and rings.",
    cape: "Free, every one of them: Mojang's rules don't allow selling capes. The live ones are the black holes from Anti-Horizon's title screen. Wear them from the launcher's Cosmetics tab.",
  };

  function badge(slot, id) {
    if (owned(slot, id)) return h("span", { class: "badge owned" }, icon("check"), "Owned");
    const st = statusOf(slot, id);
    if (st.status === "free") return h("span", { class: "badge free" }, "Free");
    if (st.status === "goal") return st.reached ? h("span", { class: "badge free" }, "Free · unlocked") : h("span", { class: "badge goal" }, "Goal");
    if (st.status === "paid") return st.price ? h("span", { class: "badge price" }, money(st.price)) : null;
    return null;
  }

  function action(slot, id) {
    const st = statusOf(slot, id);
    if (owned(slot, id)) return h("p", { class: "muted", style: { fontSize: ".82rem" } }, "Yours: wear it from the launcher");
    if (st.status === "free" || (st.status === "goal" && st.reached)) return h("p", { class: "muted", style: { fontSize: ".82rem" } }, "Wear it free from the launcher");
    if (st.status === "goal") return h("a", { class: "btn btn-line btn-sm add", href: "#goals", onclick: (e) => e.stopPropagation() }, `Unlocks with ${goalName(st.goal)}`);
    if (st.status !== "paid") return null;
    const inCart = cart.has(slot, id);
    return h("button", { class: `btn btn-sm add ${inCart ? "in" : "btn-gold"}`, type: "button", onclick: (e) => {
      e.stopPropagation();
      if (cart.has(slot, id)) { cart.remove(slot, id); toast("Taken out of your cart"); }
      else { cart.add(slot, id); toast(`Added to your cart: ${(catalog[slot] || []).find((c) => c.id === id)?.name}`); }
      paintGrid();
    } }, inCart ? [icon("check"), "In your cart"] : [icon("plus"), "Add to cart"]);
  }

  function paintGrid() {
    const slot = state.tab;
    for (const b of document.querySelectorAll(".tabs [data-tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === slot));
    $("#cat-note").textContent = NOTES[slot];
    const shown = (catalog[slot] || []).filter((c) => statusOf(slot, c.id).status !== "hidden" || owned(slot, c.id));
    const sets = [...new Set(shown.map((c) => c.set).filter(Boolean))];
    if (pickSet[slot] && !sets.includes(pickSet[slot])) pickSet[slot] = null;
    const items = shown.filter((c) => !pickSet[slot] || c.set === pickSet[slot]);
    const cards = items.map((c) => {
      const on = state.look[slot] === c.id;
      return h("article", { class: on ? "card on" : "card", style: { "--glow": GLOW[c.id] || tintGlow(c) }, tabindex: "0", role: "button", "aria-pressed": String(on),
        "aria-label": `${c.name}: try it on`, id: `${slot}-${c.id}`,
        onclick: () => pick(slot, c.id), onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(slot, c.id); } } },
        h("div", { class: `pic ${slot}` }, h("img", { src: thumb(slot, c.id), alt: "", loading: "lazy" }), c.clip ? h("span", { class: "badge live" }, "Live") : null),
        h("div", { class: "info" },
          h("div", { class: "row" }, h("h3", {}, c.name), badge(slot, c.id)),
          ABOUT[c.id] || c.about ? h("p", {}, ABOUT[c.id] || c.about) : null,
          h("div", { class: "act" }, action(slot, c.id))));
    });
    // Wings and hats come in collections: each starts with its name, and chips at the top pick one.
    const nodes = [];
    if (slot !== "cape" && sets.length > 1) {
      const chip = (id, label, n) => h("button", { class: "chip", type: "button", "aria-pressed": String((pickSet[slot] || null) === id),
        onclick: () => { pickSet[slot] = id; paintGrid(); } }, label, h("span", { class: "n" }, String(n)));
      nodes.push(h("div", { class: "filters set-filter", role: "group", "aria-label": "Collections" },
        chip(null, "All", shown.length), sets.map((id) => chip(id, SETS[id] || id, shown.filter((c) => c.set === id).length))));
    }
    items.forEach((c, i) => {
      if (slot !== "cape" && c.set && c.set !== items[i - 1]?.set) {
        const n = items.filter((x) => x.set === c.set).length;
        nodes.push(h("div", { class: "set-head" }, h("h3", {}, SETS[c.set] || c.set), h("span", {}, `${n} ${slot === "head" ? "hats" : "wings"}`)));
      }
      nodes.push(cards[i]);
    });
    $("#grid").replaceChildren(...nodes);
  }

  function pick(slot, id) {
    state.look[slot] = state.look[slot] === id ? null : id;
    wear();
    paintGrid();
    if (matchMedia("(max-width:900px)").matches) $(".stage").scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function showTab(tab) {
    state.tab = tab;
    paintGrid();
  }
  for (const el of document.querySelectorAll("[data-tab]")) el.addEventListener("click", () => showTab(el.dataset.tab));
  document.addEventListener("cart", paintGrid);

  // A link like /store/#wings-phoenix opens its tab with it on.
  const deep = location.hash.match(/^#(wings|head|cape)-(.+)$/);
  if (deep && (catalog[deep[1]] || []).some((c) => c.id === deep[2])) {
    state.tab = deep[1];
    state.look[deep[1]] = deep[2];
    wear();
    requestAnimationFrame(() => $("#shop").scrollIntoView());
  }
  paintGrid();
  if (location.hash === "#cart") Store.openCart();
  addEventListener("hashchange", () => { if (location.hash === "#cart") Store.openCart(); });

  // ---------------------------------------------------------------- goals
  function paintGoals() {
    const list = $("#goal-list");
    const goals = state.shop?.goals || [];
    if (!goals.length) return list.replaceChildren(h("p", { class: "muted" }, state.shop ? "No goals right now. Check back soon." : "Couldn't load the goals. Try again in a moment."));
    list.replaceChildren(...goals.map((g) => {
      const pct = Math.min(100, Math.round((g.raised / g.target) * 100));
      const bar = h("i", { style: { width: "0%" } });
      requestAnimationFrame(() => setTimeout(() => (bar.style.width = `${pct}%`), 60));
      return h("article", { class: g.reached ? "goal-card done" : "goal-card" },
        h("div", { style: { display: "grid", gap: "6px" } }, h("h3", {}, g.title), g.about ? h("p", { class: "about" }, g.about) : null),
        h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(g.target), "aria-valuenow": String(g.raised), "aria-label": g.title }, bar),
        h("div", { class: "nums" }, h("span", {}, h("b", {}, money(g.raised)), ` of ${money(g.target)}`), h("span", {}, g.reached ? "Reached. Thank you!" : `${pct}%`)),
        g.unlocks.length ? h("div", { class: "unlocks" }, g.unlocks.map((u) => h("img", { src: thumb(u.slot, u.id), alt: (catalog[u.slot] || []).find((c) => c.id === u.id)?.name || u.id, title: (catalog[u.slot] || []).find((c) => c.id === u.id)?.name || "" }))) : null,
        g.reached ? h("p", { class: "ok" }, "Unlocked for everyone: wear them from the launcher.") : h("button", { class: "btn btn-line", type: "button", onclick: () => support(g) }, "Support this goal"));
    }));
  }
  paintGoals();

  function support(g) {
    let amount = 500;
    const err = h("p", { class: "err", role: "alert" });
    const custom = h("input", { type: "number", min: "1", max: "500", step: "1", id: "amt", placeholder: "Another amount (A$)" });
    const chips = [200, 500, 1000, 2500].map((a) => h("button", { class: "chip", type: "button", "aria-pressed": String(a === amount), onclick: (e) => {
      amount = a;
      custom.value = "";
      for (const c of chips) c.setAttribute("aria-pressed", String(c === e.currentTarget));
    } }, money(a)));
    custom.addEventListener("input", () => { if (custom.value) for (const c of chips) c.setAttribute("aria-pressed", "false"); });
    const go = h("button", { class: "btn btn-gold btn-lg", type: "submit" }, "Continue");
    const d = modal("Support the goal", h("form", { class: "stack", onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = "";
      const cents = custom.value ? Math.round(Number(custom.value) * 100) : amount;
      const place = async () => {
        go.disabled = true;
        try {
          const o = await api("POST", "/v1/store/orders", { support: { goal: g.id, amount: cents } });
          location.href = `/store/account/#order-${o.id}`;
        } catch (ex) {
          err.textContent = ex.message;
          go.disabled = false;
        }
      };
      if (!(await account())) { d.close(); return signIn("to support the goal", place); }
      place();
    } },
      h("p", { class: "muted" }, `${g.title}: ${g.about || ""}`),
      h("div", { class: "amounts" }, chips),
      h("div", { class: "field" }, h("label", { for: "amt" }, "Or your own amount"), custom),
      h("p", { class: "muted", style: { fontSize: ".86rem" } }, "Nothing is charged here: we'll message you in your order's chat about how to pay."),
      err, go));
  }

  // ---------------------------------------------------------------- contact
  $("#contact-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#c-err"), btn = e.target.querySelector("button");
    err.textContent = "";
    btn.disabled = true;
    try {
      await api("POST", "/v1/store/contact", { email: $("#c-email").value, subject: $("#c-subject").value, body: $("#c-body").value });
      e.target.replaceWith(h("p", { class: "ok", style: { fontSize: "1.05rem" } }, "Thanks! We've got your message and will reply by email."));
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  });
})();
