// The staff dashboard. Overview: what needs doing, sales over the last 30 days and the best sellers. Orders: search,
// chats with quick replies, mark paid, delivered or cancelled. Players: anyone by Minecraft name or email, what they
// own and their orders, giving or taking items with a click. Items & prices: every wing and hat by collection, saved
// together. Goals, and the contact inbox. Only accounts whose email is a staff email get in; a staff account is made
// once with the setup link (…/store/staff/?setup=<code>), which nobody else has.
"use strict";

(async () => {
  const { h, $, icon, money, when, day, thumb, api, account, signOut, header, catalog, nameOf, toast, face, modal } = Store;
  header();
  const app = $("#app");
  const cat = await catalog();
  const NAME = /^[A-Za-z0-9_]{1,16}$/;
  const SETS = cat.sets || {};
  const st = { tab: "overview", filter: "active", q: "", order: null, player: null, playerQ: "", inbox: "open", poll: 0, dirty: 0 };
  const itemName = (slot, id) => (cat[slot] || []).find((c) => c.id === id)?.name || id;
  const debounce = (fn, ms) => { let t = 0; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  // Wings by collection, then hats: how items are grouped everywhere here.
  const GROUPS = ["wings", "head"].flatMap((slot) => {
    const kind = slot === "head" ? "Hats" : "Wings";
    return [...Object.entries(SETS).map(([set, title]) => [`${kind} · ${title}`, slot, cat[slot].filter((c) => c.set === set)]),
      [kind, slot, cat[slot].filter((c) => !SETS[c.set])]];
  }).filter(([, , list]) => list.length);

  async function render() {
    clearInterval(st.poll);
    const setup = new URLSearchParams(location.search).get("setup");
    const me = await account(true).catch(() => null);
    if (!me) return setup ? renderSetup(setup) : renderSignIn();
    if (!me.staff) return app.replaceChildren(h("div", { class: "auth" }, h("h1", {}, "Staff only"), h("p", { class: "muted" }, "This account isn't on the Anti-Horizon team."), h("button", { class: "btn btn-line", onclick: async () => { await signOut(); render(); } }, "Sign out")));
    if (setup) history.replaceState(null, "", location.pathname);
    st.me = me;
    await renderDash();
    st.poll = setInterval(() => { if (!document.hidden) refresh(); }, 15000);
  }

  // ---------------------------------------------------------------- getting in
  function renderSignIn() {
    app.replaceChildren(h("div", { class: "auth" },
      h("div", { style: { display: "grid", gap: "8px" } }, h("span", { class: "eyebrow" }, "Anti-Horizon staff"), h("h1", { style: { margin: 0 } }, "Sign in")),
      Store.authPanel({ staff: true, then: () => render() })));
  }

  function renderSetup(code) {
    app.replaceChildren(h("div", { class: "auth" },
      h("div", { style: { display: "grid", gap: "8px" } }, h("span", { class: "eyebrow" }, "Anti-Horizon staff"), h("h1", { style: { margin: 0 } }, "Set up your staff account")),
      h("p", { class: "muted" }, "Continue with Google using your staff email, or choose a password for it. This link only works for staff emails."),
      Store.authPanel({ staff: true, setup: code, then: () => { history.replaceState(null, "", location.pathname); render(); } })));
  }

  // ---------------------------------------------------------------- the frame
  let ov = null;
  const TABS = [["overview", "Overview"], ["orders", "Orders"], ["players", "Players"], ["items", "Items & prices"], ["goals", "Goals"], ["inbox", "Inbox"]];
  const PANES = () => ({ overview: paneOverview, orders: paneOrders, players: panePlayers, items: paneItems, goals: paneGoals, inbox: paneInbox });

  function badge(k) {
    const n = k === "orders" ? ov.waiting + ov.orders.paid : k === "inbox" ? ov.contact : 0;
    return n ? h("span", { class: "n", "aria-label": `${n} to do` }, String(n)) : null;
  }

  function tabBar() {
    return h("div", { class: "tabs staff-tabs", role: "tablist", id: "tabs" }, TABS.map(([k, t]) => h("button", { type: "button", role: "tab", "aria-selected": String(st.tab === k), onclick: () => go(k) }, t, badge(k))));
  }

  function paintTitle() {
    const n = ov.waiting + ov.contact;
    document.title = `${n ? `(${n}) ` : ""}Staff · Anti-Horizon store`;
  }

  /** Opens a tab (with something picked in it); asks first if prices were changed and not saved. */
  function go(tab, pick = {}) {
    if (st.dirty && st.tab === "items" && !confirm("Leave without saving your price changes?")) return;
    st.dirty = 0;
    st.tab = tab;
    Object.assign(st, pick);
    renderDash();
  }

  async function renderDash() {
    ov = await api("GET", "/v1/staff/overview");
    paintTitle();
    app.replaceChildren(
      h("div", { class: "staff-top" },
        h("h1", {}, "Dashboard"),
        h("div", { class: "who" }, h("span", {}, st.me.email), h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: async () => { await signOut(); render(); } }, "Sign out"))),
      tabBar(),
      h("div", { id: "pane" }));
    await PANES()[st.tab]();
  }

  async function refresh() {
    try {
      ov = await api("GET", "/v1/staff/overview");
      paintTitle();
      $("#tabs")?.replaceWith(tabBar());
      if (st.tab === "overview") await paneOverview();
      if (st.tab === "orders") await paneOrders(true);
    } catch {}
  }

  // ---------------------------------------------------------------- overview
  function tile(label, value, hot, open) {
    const kids = [h("b", {}, value), h("span", {}, label)];
    return open ? h("button", { class: hot ? "stat hot" : "stat", type: "button", onclick: open }, kids) : h("div", { class: "stat" }, kids);
  }

  async function paneOverview() {
    const month = ov.sales.reduce((n, [, t]) => n + t, 0);
    const list = await api("GET", "/v1/staff/orders?status=all");
    const todo = list.filter((o) => (o.waiting && o.status !== "cancelled") || o.status === "paid").slice(0, 8);
    const todoRows = todo.map((o) => h("button", { class: "todo-row", type: "button", onclick: () => go("orders", { filter: "all", q: "", order: o.id }) },
      h("span", { class: `pill ${o.status}` }, o.status),
      h("span", {}, h("b", {}, `#${o.id} · ${o.minecraft || o.email}`), h("small", {}, o.waiting ? `Wrote ${when(o.updated)}: waiting on your reply` : `Paid ${when(o.paidAt || o.updated)}: deliver it`)),
      h("b", {}, money(o.total))));
    if (ov.contact) todoRows.push(h("button", { class: "todo-row", type: "button", onclick: () => go("inbox", { inbox: "open" }) },
      h("span", { class: "pill open" }, "inbox"), h("span", {}, h("b", {}, `${plural(ov.contact, "message")} from the contact form`), h("small", {}, "Reply by email, then mark done")), h("span", {})));

    $("#pane").replaceChildren(
      h("div", { class: "stats" },
        tile("Waiting on you", String(ov.waiting), ov.waiting > 0, () => go("orders", { filter: "waiting", q: "", order: null })),
        tile("Paid, to deliver", String(ov.orders.paid), ov.orders.paid > 0, () => go("orders", { filter: "paid", q: "", order: null })),
        tile("Inbox", String(ov.contact), ov.contact > 0, () => go("inbox", { inbox: "open" })),
        tile("Last 30 days", money(month), false),
        tile("All time", money(ov.revenue), false),
        tile("Accounts", String(ov.accounts), false, () => go("players"))),
      h("div", { class: "ov" },
        h("div", { class: "ov-col" },
          h("div", { class: "box" }, h("h3", {}, "Needs you"),
            todoRows.length ? h("div", { class: "todo" }, todoRows) : h("p", { class: "muted" }, "Nothing needs you right now.")),
          h("div", { class: "box" }, h("h3", {}, "Best sellers"), sellers())),
        h("div", { class: "box" }, h("h3", {}, "Sales, last 30 days"), salesChart(ov.sales))));
  }

  const svg = (tag, attrs = {}) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  /** A round number at or above n, for the top of the chart (1, 2 or 5 times a power of ten). */
  const niceTop = (n) => { if (n <= 0) return 1; const p = 10 ** Math.floor(Math.log10(n)); return [1, 2, 5, 10].map((m) => m * p).find((v) => v >= n); };

  /** Money taken each day for the last 30 days (by this browser's days), one column a day, with a tooltip on each. */
  function salesChart(sales) {
    const days = [];
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    for (let i = 29; i >= 0; i--) {
      const d = new Date(start);
      d.setDate(d.getDate() - i);
      days.push({ at: d, total: 0, orders: 0 });
    }
    for (const [at, total] of sales) {
      const d = new Date(at);
      d.setHours(0, 0, 0, 0);
      const slot = days.find((x) => x.at.getTime() === d.getTime());
      if (slot) { slot.total += total; slot.orders += 1; }
    }
    const sum = days.reduce((n, d) => n + d.total, 0), count = days.reduce((n, d) => n + d.orders, 0);
    const W = 600, H = 210, L = 52, R = 8, T = 10, B = 26, band = (W - L - R) / days.length, bw = Math.min(24, band - 4);
    const top = niceTop(Math.max(...days.map((d) => d.total)) / 100) * 100;
    const y = (v) => T + (H - T - B) * (1 - v / top);
    const label = (d) => d.at.toLocaleDateString(undefined, { day: "numeric", month: "short" });
    const chart = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `Sales per day for the last 30 days: ${money(sum)} in total` });
    for (const v of [0, top / 2, top]) {
      chart.append(svg("line", { class: "grid", x1: L, x2: W - R, y1: y(v), y2: y(v) }));
      const t = svg("text", { class: "axis", x: L - 8, y: y(v) + 4, "text-anchor": "end" });
      t.textContent = money(v).replace(/\.00$/, "");
      chart.append(t);
    }
    for (const i of [0, 14, 29]) {
      const t = svg("text", { class: "axis", x: i === 0 ? L : i === 29 ? W - R : L + band * i + band / 2, y: H - 6, "text-anchor": i === 0 ? "start" : i === 29 ? "end" : "middle" });
      t.textContent = i === 29 ? "Today" : label(days[i]);
      chart.append(t);
    }
    const wrap = h("div", { class: "chart" });
    const tip = h("div", { class: "tip", hidden: true });
    days.forEach((d, i) => {
      const x = L + band * i + (band - bw) / 2, base = y(0);
      const g = svg("g", { class: "col" });
      if (d.total > 0) {
        // Rounded at the top, square on the baseline.
        const yt = y(d.total), r = Math.min(4, base - yt);
        g.append(svg("path", { class: "bar-mark", d: `M${x},${base}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + bw - r}Q${x + bw},${yt} ${x + bw},${yt + r}V${base}Z` }));
      }
      // The whole column is the hover and focus target, not only the bar.
      const hit = svg("rect", { class: "hit", x: L + band * i, y: T, width: band, height: H - T - B, ...(d.total ? { tabindex: "0" } : {}) });
      hit.setAttribute("aria-label", `${label(d)}: ${money(d.total)}, ${plural(d.orders, "order")}`);
      const show = () => {
        g.classList.add("on");
        tip.replaceChildren(h("b", {}, money(d.total)), `${label(d)} · ${plural(d.orders, "order")}`);
        const box = chart.getBoundingClientRect(), k = box.width / W;
        tip.style.left = `${Math.min(Math.max((L + band * i + band / 2) * k, 70), box.width - 70)}px`;
        tip.style.top = `${Math.max(y(d.total) * k - 8, 40)}px`;
        tip.hidden = false;
      };
      const hide = () => { g.classList.remove("on"); tip.hidden = true; };
      hit.addEventListener("pointerenter", show);
      hit.addEventListener("pointerleave", hide);
      hit.addEventListener("focus", show);
      hit.addEventListener("blur", hide);
      g.append(hit);
      chart.append(g);
    });
    wrap.append(chart, tip);
    // The same numbers as a table, for anyone who'd rather read them.
    const table = h("table", { class: "table", hidden: true }, h("thead", {}, h("tr", {}, h("th", {}, "Day"), h("th", {}, "Orders"), h("th", {}, "Taken"))),
      h("tbody", {}, days.filter((d) => d.orders).reverse().map((d) => h("tr", {}, h("td", {}, label(d)), h("td", {}, String(d.orders)), h("td", {}, money(d.total))))));
    const flip = h("button", { class: "btn-text", type: "button", onclick: () => { const t = table.hidden; table.hidden = !t; wrap.hidden = t; flip.textContent = t ? "Show the chart" : "Show as a table"; } }, "Show as a table");
    return h("div", { style: { display: "grid", gap: "12px" } },
      h("div", { class: "headline" }, h("b", {}, money(sum)), h("span", { class: "muted" }, plural(count, "paid order")), count ? h("span", { style: { marginLeft: "auto" } }, flip) : null),
      count ? [wrap, table] : h("p", { class: "muted" }, "No paid orders in the last 30 days yet."));
  }

  function sellers() {
    const rows = ov.sold.slice(0, 6);
    if (!rows.length) return h("p", { class: "muted" }, "Nothing sold yet.");
    return h("div", { class: "sellers" }, rows.map((r, i) => h("div", { class: "seller-row" },
      h("img", { src: thumb(r.slot, r.id), alt: "" }),
      h("span", {}, h("b", {}, `${i + 1}. ${itemName(r.slot, r.id)}`), h("small", {}, `${r.n} sold · ${ov.owners[`${r.slot}/${r.id}`] || 0} own it`)),
      h("b", {}, money(r.revenue)))));
  }

  // ---------------------------------------------------------------- orders
  const searchBox = (value, placeholder, onInput) => {
    const input = h("input", { type: "search", value, placeholder, "aria-label": placeholder, autocomplete: "off", spellcheck: "false" });
    input.addEventListener("input", debounce(() => onInput(input.value.trim()), 250));
    return h("div", { class: "searchbar" }, icon("search"), input);
  };

  async function paneOrders(quiet) {
    const pane = $("#pane");
    const list = await api("GET", `/v1/staff/orders?status=${st.filter}&q=${encodeURIComponent(st.q)}`);
    const filters = [["waiting", "Waiting on you"], ["active", "Open & paid"], ["open", "Open"], ["paid", "Paid"], ["delivered", "Delivered"], ["cancelled", "Cancelled"], ["all", "All"]];
    const rows = h("div", { class: "orders", id: "order-list" }, list.length ? list.map((o) => h("button", { class: "order-row", type: "button", style: st.order === o.id ? { borderColor: "var(--gold)" } : {}, onclick: () => { st.order = o.id; paneOrders(); } },
      h("span", { class: "thumbs" }, o.kind === "support" ? h("img", { src: "/logo.svg", alt: "" }) : o.items.slice(0, 3).map((it) => h("img", { src: thumb(it.slot, it.id), alt: "" }))),
      h("span", {}, h("b", {}, `#${o.id} · ${o.minecraft || o.email}`, o.unread ? [" ", h("i", { class: "unread", title: "New message" })] : null),
        h("small", {}, `${when(o.updated)}${o.waiting && o.status !== "cancelled" ? " · waiting on you" : ""}`)),
      h("span", { style: { display: "grid", justifyItems: "end", gap: "6px" } }, h("span", { class: `pill ${o.status}` }, o.status), h("b", {}, money(o.total)))))
      : h("p", { class: "empty" }, st.q ? `No orders match "${st.q}".` : "Nothing here."));
    const typing = document.activeElement?.closest?.(".compose, .searchbar, .quick");
    if (quiet && typing) {
      // Someone's typing: only the list is refreshed.
      $("#order-list")?.replaceWith(rows);
      return;
    }
    const left = h("div", {},
      searchBox(st.q, "Order number, Minecraft name or email", (q) => { st.q = q; st.order = null; paneOrders(); }),
      h("div", { class: "filters" }, filters.map(([k, t]) => h("button", { class: "chip", type: "button", "aria-pressed": String(st.filter === k), onclick: () => { st.filter = k; st.order = null; paneOrders(); } }, t))),
      rows);
    const right = h("div", {});
    pane.replaceChildren(h("div", { class: "dash" }, left, right));
    if (typing?.classList.contains("searchbar")) { const i = left.querySelector("input"); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
    if (st.order) await orderDetail(right, st.order);
    else right.append(h("p", { class: "empty" }, "Pick an order to see it and chat with the buyer."));
  }

  async function orderDetail(box, id) {
    const o = await api("GET", `/v1/staff/orders/${id}`);
    const act = (status, label, cls) => h("button", { class: `btn btn-sm ${cls}`, type: "button", onclick: async () => {
      if (status === "cancelled" && !confirm(`Cancel order #${o.id}?`)) return;
      try { await api("POST", `/v1/staff/orders/${o.id}/status`, { status }); toast(`Order #${o.id}: ${label.toLowerCase()}`); await refresh(); await paneOrders(); } catch (ex) { toast(ex.message); }
    } }, label);
    const actions = {
      open: [act("paid", "Mark paid", "btn-gold"), act("delivered", o.kind === "support" ? "Mark paid & done" : "Paid & deliver", "btn-line"), act("cancelled", "Cancel", "btn-bad")],
      paid: [act("delivered", o.kind === "support" ? "Done" : "Deliver", "btn-gold"), act("open", "Back to unpaid", "btn-ghost"), act("cancelled", "Cancel", "btn-bad")],
      delivered: [act("paid", "Undo delivery", "btn-ghost")],
      cancelled: [act("open", "Reopen", "btn-line")],
    }[o.status];
    const chat = OrderView.chat(o, { staffSide: true, send: async (body) => { await api("POST", `/v1/staff/orders/${o.id}/messages`, { body }); await orderDetail(box, id); } });
    const items = o.kind === "support" ? "goal support" : (await Promise.all(o.items.map((it) => nameOf(it.slot, it.id)))).join(", ");
    box.replaceChildren(h("div", { class: "order" },
      h("div", { class: "order-top" }, h("h2", { style: { fontSize: "1.3rem" } }, `Order #${o.id}`), h("span", { class: `pill ${o.status}` }, o.status)),
      h("div", { class: "box" }, h("h3", {}, "Buyer"),
        h("p", {}, h("b", {}, o.buyer.minecraft || "No Minecraft name"), o.buyer.uuid ? h("small", { class: "muted" }, ` · ${o.buyer.uuid}`) : null),
        h("p", { class: "muted" }, o.buyer.email || "", ` · placed ${day(o.created)}`),
        o.buyer.account ? h("div", {}, h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => go("players", { player: { account: o.buyer.account } }) }, "See this player")) : null),
      OrderView.timeline(o),
      await OrderView.items(o),
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px" } }, actions),
      quickReplies(chat, { name: o.buyer.minecraft || "there", total: money(o.total), items, order: `#${o.id}` }),
      chat));
  }

  // ---------------------------------------------------------------- quick replies (kept in this browser)
  const REPLIES = "ah-staff-replies";
  const STARTER = [
    { label: "Say hi", text: "Hi {name}! Thanks for your order of {items} ({total}). I'll send how to pay in a moment." },
    { label: "How to pay", text: "You can pay {total} by … Send a message here once it's done and I'll deliver straight away." },
    { label: "Checking payment", text: "Thanks! I'm checking the payment now and will deliver as soon as it shows up." },
  ];
  const replies = () => { try { const r = JSON.parse(localStorage.getItem(REPLIES)); return Array.isArray(r) ? r : STARTER; } catch { return STARTER; } };
  const keepReplies = (list) => { try { localStorage.setItem(REPLIES, JSON.stringify(list)); } catch {} };

  function quickReplies(chat, fill) {
    const put = (text) => {
      const t = chat.querySelector(".compose textarea");
      t.value = text.replace(/\{(name|total|items|order)\}/g, (_, k) => fill[k]);
      t.focus();
      // A … is a gap to fill in: it's selected, ready to type over.
      const gap = t.value.indexOf("…");
      if (gap >= 0) t.setSelectionRange(gap, gap + 1);
    };
    const row = h("div", { class: "quick" }, h("span", { class: "muted" }, "Quick replies"),
      replies().map((r) => h("button", { class: "chip", type: "button", title: r.text, onclick: () => put(r.text) }, r.label)),
      h("button", { class: "btn-text", type: "button", onclick: () => editReplies(() => row.replaceWith(quickReplies(chat, fill))) }, "Edit"));
    return row;
  }

  function editReplies(done) {
    const list = replies().map((r) => ({ ...r }));
    const body = h("div", { style: { display: "grid", gap: "14px" } });
    let d = null;
    const draw = () => body.replaceChildren(
      h("p", { class: "muted", style: { fontSize: ".88rem" } }, "{name}, {total}, {items} and {order} fill themselves in. A … is selected so you can type over it. These are kept in this browser."),
      ...list.map((r, i) => h("div", { class: "box", style: { padding: "12px", gap: "8px" } },
        h("input", { type: "text", value: r.label, maxlength: "30", "aria-label": "Button name", oninput: (e) => (r.label = e.target.value) }),
        h("textarea", { rows: "3", maxlength: "2000", "aria-label": "Reply", oninput: (e) => (r.text = e.target.value) }, r.text),
        h("button", { class: "btn-text", type: "button", style: { justifySelf: "start", color: "var(--bad)" }, onclick: () => { list.splice(i, 1); draw(); } }, "Remove"))),
      h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
        h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => { list.push({ label: "New reply", text: "" }); draw(); } }, icon("plus"), "Add a reply"),
        h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: () => { keepReplies(list.filter((r) => r.label.trim() && r.text.trim())); d.close(); done(); } }, "Save")));
    draw();
    d = modal("Quick replies", body);
  }

  // ---------------------------------------------------------------- players
  async function panePlayers() {
    const results = h("div", { class: "orders", id: "player-list" });
    const left = h("div", {},
      searchBox(st.playerQ, "Minecraft name or email", (q) => { st.playerQ = q; findPlayers(results); }),
      results);
    const right = h("div", { id: "player" });
    $("#pane").replaceChildren(h("div", { class: "dash" }, left, right));
    await findPlayers(results);
    if (st.player) await playerDetail(right);
    else right.append(h("p", { class: "empty" }, "Search for a player, or pick one of the newest accounts."));
  }

  async function findPlayers(box) {
    const q = st.playerQ;
    const list = await api("GET", `/v1/staff/accounts?q=${encodeURIComponent(q)}`);
    const rows = list.map((a) => {
      const av = h("span", { class: "face big" });
      face(a.mc_name).then((u) => u && av.append(h("img", { src: u, alt: "" })));
      const on = st.player?.account === a.id;
      return h("button", { class: "order-row", type: "button", style: on ? { borderColor: "var(--gold)" } : {}, onclick: () => { st.player = { account: a.id }; findPlayers(box); playerDetail($("#player")); } },
        av, h("span", {}, h("b", {}, a.mc_name || "No Minecraft name"), h("small", {}, a.email)),
        h("small", { class: "muted" }, plural(a.orders, "order")));
    });
    // Someone given things by hand may have no account: look the name up on Minecraft.
    const exact = list.some((a) => (a.mc_name || "").toLowerCase() === q.toLowerCase());
    if (NAME.test(q) && !exact) {
      rows.push(h("button", { class: "order-row", type: "button", onclick: () => { st.player = { name: q }; playerDetail($("#player")); } },
        h("span", { class: "face big" }), h("span", {}, h("b", {}, `Look up "${q}" on Minecraft`), h("small", {}, "For a player with no store account")), h("span", {})));
    }
    box.replaceChildren(...(rows.length ? rows : [h("p", { class: "empty" }, "No accounts match.")]));
    if (!q) box.prepend(h("p", { class: "muted", style: { fontSize: ".85rem" } }, "Newest accounts"));
  }

  async function playerDetail(box) {
    box.replaceChildren(h("p", { class: "muted" }, "Loading…"));
    const p = st.player;
    let d;
    try {
      d = await api("GET", `/v1/staff/player?${p.account ? `account=${p.account}` : `name=${encodeURIComponent(p.name)}`}`);
    } catch (ex) {
      return box.replaceChildren(h("p", { class: "err" }, ex.message));
    }
    const av = h("span", { class: "face" });
    if (d.minecraft) face(d.minecraft.name).then((u) => u && av.append(h("img", { src: u, alt: "" })));
    const owns = new Set(d.owned.map((o) => `${o.slot}/${o.id}`));
    const change = async (give, slot, id) => {
      const name = itemName(slot, id);
      if (!confirm(give ? `Give ${name} to ${d.minecraft.name}?` : `Take ${name} away from ${d.minecraft.name}?`)) return;
      try {
        await api(give ? "POST" : "DELETE", "/v1/staff/grant", { minecraft: d.minecraft.name, slot, id });
        toast(give ? `Gave ${name} to ${d.minecraft.name}` : `Took ${name} from ${d.minecraft.name}`);
        playerDetail(box);
      } catch (ex) { toast(ex.message); }
    };
    const ownedTiles = d.owned.map((o) => h("div", { class: "tile" },
      h("img", { src: thumb(o.slot, o.id), alt: "" }), h("b", {}, itemName(o.slot, o.id)),
      h("small", {}, o.order ? `Order #${o.order}` : `Given ${day(o.granted)}`),
      h("button", { class: "btn-text", type: "button", style: { color: "var(--bad)" }, onclick: () => change(false, o.slot, o.id) }, "Take away")));
    box.replaceChildren(h("div", { class: "order" },
      h("div", { class: "box" },
        h("div", { class: "player-head" }, av, h("div", { style: { display: "grid", gap: "4px" } },
          h("h2", { style: { fontSize: "1.3rem" } }, d.minecraft?.name || "No Minecraft name yet"),
          d.minecraft ? h("button", { class: "btn-text uuid", type: "button", title: "Copy the player ID", onclick: () => navigator.clipboard?.writeText(d.minecraft.uuid).then(() => toast("Player ID copied")) }, d.minecraft.uuid) : null)),
        d.account
          ? h("p", { class: "muted" }, `${d.account.email} · ${d.account.google ? "signs in with Google" : "signs in with a password"} · joined ${day(d.account.created)}`)
          : h("p", { class: "muted" }, "No store account: a Minecraft player only.")),
      h("div", { class: "box" }, h("h3", {}, `Owns (${d.owned.length})`),
        d.owned.length ? h("div", { class: "tiles" }, ownedTiles) : h("p", { class: "muted" }, "Nothing paid yet. Free items don't show here.")),
      h("div", { class: "box" }, h("h3", {}, `Orders (${d.orders.length})`),
        d.orders.length ? h("div", { class: "todo" }, d.orders.map((o) => h("button", { class: "todo-row", type: "button", onclick: () => go("orders", { filter: "all", q: "", order: o.id }) },
          h("span", { class: `pill ${o.status}` }, o.status),
          h("span", {}, h("b", {}, `#${o.id}`), h("small", {}, `${day(o.created)} · ${o.kind === "support" ? "goal support" : plural(o.items.length, "item")}`)),
          h("b", {}, money(o.total))))) : h("p", { class: "muted" }, "No orders.")),
      d.minecraft ? h("div", { class: "box" }, h("h3", {}, "Give an item"),
        h("p", { class: "muted", style: { fontSize: ".88rem" } }, "For gifts, giveaways or fixing a mistake. No order needed."),
        GROUPS.map(([title, slot, list]) => {
          const left = list.filter((c) => !owns.has(`${slot}/${c.id}`));
          return left.length ? h("div", { style: { display: "grid", gap: "8px" } }, h("small", { class: "muted" }, title),
            h("div", { class: "tiles" }, left.map((c) => h("button", { class: "tile", type: "button", onclick: () => change(true, slot, c.id) },
              h("img", { src: thumb(slot, c.id), alt: "" }), h("span", {}, c.name))))) : null;
        })) : null));
  }

  // ---------------------------------------------------------------- items and prices
  async function paneItems() {
    const shop = ov.shop;
    const goals = shop.goals;
    const sold = Object.fromEntries(ov.sold.map((r) => [`${r.slot}/${r.id}`, r.n]));
    const rows = [];
    const bar = h("div", { class: "savebar", hidden: true });

    const paintBar = () => {
      const changed = rows.filter((r) => r.changed());
      st.dirty = changed.length;
      bar.hidden = !changed.length;
      bar.replaceChildren(h("span", {}, h("b", {}, String(changed.length)), ` unsaved change${changed.length === 1 ? "" : "s"}`),
        h("div", { style: { display: "flex", gap: "8px" } },
          h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: () => { rows.forEach((r) => r.reset()); paintBar(); } }, "Discard"),
          h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: saveAll }, "Save changes")));
    };

    async function saveAll() {
      const changed = rows.filter((r) => r.changed());
      for (const r of changed) {
        const problem = r.problem();
        if (problem) { toast(`${r.name}: ${problem}`); r.el.scrollIntoView({ block: "center" }); return; }
      }
      for (const r of changed) {
        try {
          ov.shop = await api("PUT", "/v1/staff/items", r.value());
          r.saved();
        } catch (ex) {
          toast(`${r.name}: ${ex.message}`);
          paintBar();
          return;
        }
      }
      toast(`Saved ${plural(changed.length, "item")}`);
      paintBar();
    }

    function row(slot, c) {
      const it = shop.items[slot].find((x) => x.id === c.id) || { status: "paid" };
      let was = { status: it.status, price: it.price ? (it.price / 100).toFixed(2) : "", goal: it.goal || "" };
      const status = h("select", { "aria-label": `${c.name}: status` }, [["free", "Free"], ["paid", "Paid"], ["goal", "Goal"], ["hidden", "Hidden"]].map(([v, t]) => h("option", { value: v }, t)));
      const price = h("input", { type: "number", class: "price", min: "0.5", step: "0.01", "aria-label": `${c.name}: price in A$` });
      const goal = h("select", { "aria-label": `${c.name}: goal` }, h("option", { value: "" }, "Pick a goal"), goals.map((g) => h("option", { value: g.id }, g.title)));
      const key = `${slot}/${c.id}`;
      const el = h("tr", {}, h("td", {}, h("img", { src: thumb(slot, c.id), alt: "" })),
        h("td", {}, h("b", {}, c.name), h("br"), h("small", {}, `${sold[key] || 0} sold · ${ov.owners[key] || 0} own it`)),
        h("td", {}, status), h("td", {}, price), h("td", {}, goal));
      const now = () => ({ status: status.value, price: price.value, goal: goal.value });
      const r = {
        el, name: c.name,
        changed: () => {
          const n = now();
          return n.status !== was.status || (n.status === "paid" && Number(n.price) !== Number(was.price)) || (n.status === "goal" && n.goal !== was.goal);
        },
        problem: () => {
          const n = now();
          if (n.status === "paid" && !(Number(n.price) >= 0.5 && Number(n.price) <= 1000)) return "set a price from A$0.50 to A$1000";
          if (n.status === "goal" && !n.goal) return "pick a goal";
          return "";
        },
        value: () => ({ slot, id: c.id, status: status.value, price: Math.round(Number(price.value) * 100), goal: goal.value }),
        set: (s, p) => { status.value = s; if (s === "paid" && p !== "") price.value = p; sync(); },
        reset: () => { status.value = was.status; price.value = was.price; goal.value = was.goal; sync(); },
        saved: () => { was = now(); sync(); },
      };
      function sync() {
        price.disabled = status.value !== "paid";
        goal.disabled = status.value !== "goal";
        el.classList.toggle("changed", r.changed());
      }
      for (const f of [status, price, goal]) f.addEventListener("input", () => { sync(); paintBar(); });
      r.reset();
      rows.push(r);
      return el;
    }

    const sections = GROUPS.map(([title, slot, list]) => {
      const body = h("tbody", {}, list.map((c) => row(slot, c)));
      const mine = rows.slice(-list.length);
      // Change a whole collection at once (saved with the rest).
      const bs = h("select", { "aria-label": `${title}: status for all` }, [["paid", "Paid"], ["free", "Free"], ["hidden", "Hidden"]].map(([v, t]) => h("option", { value: v }, t)));
      const bp = h("input", { type: "number", min: "0.5", step: "0.01", placeholder: "A$", "aria-label": `${title}: price for all` });
      const sync = () => (bp.disabled = bs.value !== "paid");
      bs.addEventListener("input", sync);
      const apply = h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => {
        if (bs.value === "paid" && !(Number(bp.value) >= 0.5)) { toast("Type a price first"); bp.focus(); return; }
        mine.forEach((r) => r.set(bs.value, bs.value === "paid" ? Number(bp.value).toFixed(2) : ""));
        paintBar();
      } }, "Set all");
      return h("section", {},
        h("div", { class: "group-head" }, h("h3", {}, title, h("span", {}, ` ${list.length}`)),
          h("div", { class: "bulk" }, h("span", {}, "All of them:"), bs, bp, apply)),
        h("div", { style: { overflowX: "auto" } }, h("table", { class: "table prices" },
          h("thead", {}, h("tr", {}, ["", "Item", "Status", "Price (A$)", "Goal"].map((t) => h("th", {}, t)))), body)));
    });
    $("#pane").replaceChildren(
      h("p", { class: "muted", style: { margin: "18px 0 0" } }, "Free: anyone can wear it. Paid: sold at its price. Goal: free for everyone once its goal is reached. Hidden: not shown (owners keep it). Capes are always free: Mojang's rules don't allow selling them."),
      ...sections, bar);
  }

  // ---------------------------------------------------------------- goals
  async function paneGoals() {
    const row = (g) => {
      const f = {
        title: h("input", { type: "text", value: g?.title || "", placeholder: "Title", "aria-label": "Title" }),
        about: h("input", { type: "text", value: g?.about || "", placeholder: "What it unlocks", "aria-label": "About" }),
        target: h("input", { type: "number", min: "1", step: "1", value: g ? g.target / 100 : "", placeholder: "Target A$", "aria-label": "Target in A$" }),
        raised: h("input", { type: "number", min: "0", step: "0.01", value: g ? (g.raised / 100).toFixed(2) : "0", "aria-label": "Raised in A$" }),
      };
      const save = h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: async () => {
        try {
          ov.shop = await api("PUT", "/v1/staff/goals", { id: g?.id || f.title.value, title: f.title.value, about: f.about.value, target: Math.round(Number(f.target.value) * 100), raised: Math.round(Number(f.raised.value) * 100) });
          toast("Goal saved");
          paneGoals();
        } catch (ex) { toast(ex.message); }
      } }, g ? "Save" : "Add goal");
      const drop = g ? h("button", { class: "btn btn-bad btn-sm", type: "button", onclick: async () => {
        if (!confirm(`Delete the goal "${g.title}"?`)) return;
        try { ov.shop = await api("DELETE", `/v1/staff/goals/${g.id}`); paneGoals(); } catch (ex) { toast(ex.message); }
      } }, "Delete") : null;
      const pct = g ? Math.min(100, Math.round((g.raised / g.target) * 100)) : 0;
      return h("div", { class: "box" },
        h("h3", {}, g ? `${g.title}${g.reached ? " · reached" : ""}` : "New goal"),
        g ? [h("div", { class: "bar" }, h("i", { style: { width: `${pct}%` } })),
          h("p", { class: "muted", style: { fontSize: ".88rem" } }, h("b", { style: { color: "var(--bone)" } }, money(g.raised)), ` raised of ${money(g.target)} · ${pct}%`)] : null,
        h("div", { class: "split" }, h("div", { class: "field" }, h("label", {}, "Title"), f.title), h("div", { class: "field" }, h("label", {}, "What it unlocks"), f.about)),
        h("div", { class: "split" }, h("div", { class: "field" }, h("label", {}, "Target (A$)"), f.target), h("div", { class: "field" }, h("label", {}, "Raised so far (A$)"), f.raised)),
        g?.unlocks?.length ? h("p", { class: "muted" }, "Unlocks: ", g.unlocks.map((u) => itemName(u.slot, u.id)).join(", ")) : g ? h("p", { class: "muted" }, "No items on it yet: set some to Goal in Items & prices.") : null,
        h("div", { style: { display: "flex", gap: "8px" } }, save, drop));
    };
    $("#pane").replaceChildren(h("p", { class: "muted", style: { margin: "18px 0" } }, "Paid support orders count toward their goal automatically. When a goal is reached, everything on it is free for everyone."),
      h("div", { class: "goal-list" }, ov.shop.goals.map(row), row(null)));
  }

  // ---------------------------------------------------------------- the inbox
  async function paneInbox() {
    const all = await api("GET", "/v1/staff/contact");
    const open = all.filter((m) => !m.done), done = all.filter((m) => m.done);
    const list = st.inbox === "open" ? open : done;
    $("#pane").replaceChildren(
      h("div", { class: "filters", style: { marginTop: "18px" } },
        [["open", `Open (${open.length})`], ["done", `Done (${done.length})`]].map(([k, t]) => h("button", { class: "chip", type: "button", "aria-pressed": String(st.inbox === k), onclick: () => { st.inbox = k; paneInbox(); } }, t))),
      h("div", { class: "inbox" }, list.length ? list.map((m) => h("div", { class: m.done ? "box done" : "box" },
        h("div", { class: "order-top" }, h("b", {}, m.subject), h("small", { class: "muted" }, when(m.created))),
        h("p", { style: { whiteSpace: "pre-wrap" } }, m.body),
        h("div", { class: "order-top" }, h("a", { href: `mailto:${m.email}?subject=${encodeURIComponent(`Re: ${m.subject}`)}`, class: "btn btn-line btn-sm" }, `Reply to ${m.email}`),
          m.done ? h("span", { class: "muted" }, "Done") : h("button", { class: "btn btn-ghost btn-sm", type: "button", onclick: async () => {
            await api("POST", `/v1/staff/contact/${m.id}/done`);
            ov.contact = Math.max(0, ov.contact - 1);
            paintTitle();
            $("#tabs")?.replaceWith(tabBar());
            paneInbox();
          } }, "Mark done"))))
        : h("p", { class: "empty" }, st.inbox === "open" ? "All caught up." : "Nothing marked done yet.")));
  }

  addEventListener("beforeunload", (e) => { if (st.dirty && st.tab === "items") e.preventDefault(); });
  render();
})();
