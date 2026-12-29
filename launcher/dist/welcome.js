// The first time the launcher opens. The falling star leaves the name in the middle of the sky and it stays there for a
// moment: hello, then your account, then either the setup you had before or your first version. Each step moves the sky
// the way the pages do. After an uninstall that left everything in place it only says welcome back.
"use strict";

const wl = { on: false, mouse: false, mode: "", saved: null, step: "", again: false, rows: new Map() };

const wlSteps = () => (wl.mode === "back" ? ["hello"] : ["hello", "account", wl.mode === "restore" ? "bring" : "pick"]);

/** Asked before anything else, so the opening can hold the name in place when there's something to say. */
async function startWelcome() {
  const s = await invoke("welcome_state").catch(() => null);
  if (!s || s.mode === "none") return;
  wlOpen(s);
  const wait = document.body.classList.contains("booting") ? Math.max(0, 1250 - performance.now()) : 0;
  setTimeout(() => {
    if (!holdName()) $("#welcome").classList.add("is-still");
    wlStep("hello");
  }, wait);
}

addEventListener("pointerdown", () => (wl.mouse = true), true);
addEventListener("keydown", () => (wl.mouse = false), true);

function wlOpen(s) {
  Object.assign(wl, { on: true, mode: s.mode, saved: s.saved, step: "" });
  document.body.classList.add("welcoming");
  $("main").inert = true;
  const box = $("#welcome");
  box.classList.remove("is-gone", "is-still");
  box.replaceChildren();
  box.hidden = false;
}

// ---------------------------------------------------------------- the name

const nameMove = () => $(".brand").getAnimations().find((a) => a.animationName === "op-name");

/** Keeps the name in the middle. False when the opening was skipped or is switched off: then it's in its corner already. */
function holdName() {
  const a = nameMove();
  if (!a) return false;
  a.pause();
  a.currentTime = 1350;
  return true;
}

/** Sends it to its corner. */
function letNameGo() {
  const a = nameMove();
  if (!a || a.playState !== "paused") return;
  a.currentTime = 1600;
  a.play();
  a.finished.then(() => document.body.classList.remove("booting"), () => {});
}

// ---------------------------------------------------------------- steps

function wlStep(name) {
  const box = $("#welcome");
  for (const old of box.children) {
    old.inert = true;
    old.classList.add("is-gone");
    setTimeout(() => old.remove(), 420);
  }
  wl.step = name;
  if (name !== "hello") letNameGo();
  goTo(Math.max(0, wlSteps().indexOf(name)));
  const el = h("div", { class: `wl-step wl-${name}${nameMove()?.playState === "running" && name !== "hello" ? " after-name" : ""}` }, ...WL[name]());
  box.append(el);
  // Enter goes on for keyboards. After a click the heading has it instead, so no button sits there with a ring around it.
  const next = el.querySelector(".btn-gold:enabled"), head = el.querySelector("h1");
  head.tabIndex = -1;
  (wl.mouse || !next ? head : next).focus({ preventScroll: true });
}

function wlNext() {
  const list = wlSteps();
  let i = list.indexOf(wl.step) + 1;
  if (list[i] === "account" && signedInAs()) i++;
  if (list[i]) wlStep(list[i]);
  else wlEnd();
}

function wlEnd(view = "play") {
  if (!wl.on) return;
  wl.on = false;
  letNameGo();
  const box = $("#welcome"), body = document.body.classList;
  box.classList.add("is-gone");
  setTimeout(() => {
    if (wl.on) return;
    box.hidden = true;
    box.replaceChildren();
  }, 420);
  $("main").inert = false;
  body.remove("welcoming");
  body.add("arriving");
  setTimeout(() => body.remove("arriving", "booting"), 1500);
  show(view);
  invoke("welcome_done").catch(fail).finally(refresh);
}

const btn = (label, run, gold) => h("button", { class: `btn${gold ? " btn-gold" : ""}`, type: "button", onclick: run }, label);
const onDay = (sec) => new Date(sec * 1000).toLocaleDateString(undefined, { day: "numeric", month: "long" });

const WL = {
  hello() {
    const n = state.instances.filter((i) => !i.dev).length || wl.saved?.instances.length || 0;
    const who = wl.saved?.account ? `${wl.saved.account}, the` : "The";
    const line = wl.mode === "back" ? `Your ${plural(n, "version")} ${n === 1 ? "is" : "are"} still here, just how you left ${n === 1 ? "it" : "them"}.`
      : wl.mode === "restore" ? `${who} setup you had on ${onDay(wl.saved.saved)} is still saved on this PC.`
      : "Every Minecraft version, your mods, your friends and your look, in one place.";
    return [
      h("h1", { class: "wl-title", id: "wl-title" }, h("span", { class: "wl-over" }, wl.mode === "new" ? "Welcome to" : "Welcome back to"), h("span", { class: "wl-name" }, "Anti Horizon")),
      h("div", { class: "wl-under" },
        h("p", { class: "wl-line" }, line),
        h("div", { class: "wl-acts" }, ...(wl.mode === "back" ? [btn("Let's play", () => wlEnd(), true)] : [btn("Set it up", wlNext, true), btn("Skip", () => wlEnd())]))),
    ];
  },

  account() {
    const sign = btn("Sign in with Microsoft", async () => {
      sign.disabled = true;
      await addAccount();
      sign.disabled = false;
      const who = state.accounts?.find((a) => a.selected);
      if (!who || wl.step !== "account") return;
      const step = sign.closest(".wl-step");
      step.replaceChildren(h("h1", { class: "wl-title", id: "wl-title", role: "status" }, `Hi, ${who.name}`));
      setTimeout(() => { if (wl.on && wl.step === "account") wlNext(); }, 1300);
    }, true);
    return [
      h("h1", { class: "wl-title", id: "wl-title" }, "Who's playing?"),
      h("p", { class: "wl-line" }, "Sign in with the Microsoft account that owns Minecraft. It happens on Microsoft's own page, so the launcher never sees your password."),
      h("div", { class: "wl-acts" }, sign, btn("Later", wlNext)),
    ];
  },

  bring: () => wlBring(),

  pick() {
    const box = h("div", { class: "wl-cards" });
    const fill = async () => {
      box.replaceChildren(waitLine("Getting Minecraft's versions"));
      try {
        state.versions ||= await invoke("get_versions");
      } catch (err) {
        return box.replaceChildren(empty(String(err), "Try again", fill));
      }
      const cards = releaseLines().map((l) => l.list.find((v) => v.id === artOf(v.id)) || l.list[0]).filter((v) => artOf(v.id)).slice(0, 5);
      box.replaceChildren(...cards.map((v) => h("button", { class: "tile tile-new", type: "button", onclick: () => { versionsSide("all"); wlEnd("versions"); openMake(v.id); } },
        h("span", { class: "tile-cover" }, h("img", { src: `img/mc/${artOf(v.id)}-card.webp`, width: "640", height: "360", alt: "", draggable: "false" })),
        h("span", { class: "tile-main" }, h("b", {}, v.id), h("span", {}, v.id === state.versions.latest_release ? "Newest" : month(v.releaseTime))))));
    };
    fill();
    return [
      h("h1", { class: "wl-title", id: "wl-title" }, "Pick your first version"),
      h("p", { class: "wl-line" }, "You choose its mods next. You can have as many versions as you like."),
      box,
      h("div", { class: "wl-acts" },
        btn("See every version", () => { versionsSide("all"); wlEnd("versions"); }),
        btn("Copy from another launcher", () => { wlEnd("versions"); openImport(); })),
    ];
  },
};

// ---------------------------------------------------------------- your old setup

function wlBring() {
  const s = wl.saved, all = [...s.instances].sort((a, b) => b.last_played - a.last_played);
  const want = { ids: new Set(all.map((i) => i.id)), settings: s.settings, presets: s.presets > 0 };
  const title = h("h1", { class: "wl-title", id: "wl-title" }, "Bring your setup back?");
  const line = h("p", { class: "wl-line" }, `Saved on ${onDay(s.saved)}. Mods download again from Modrinth. Worlds aren't in the copy.`);
  const error = h("p", { class: "form-error", role: "alert" });
  const tick = (on, change) => h("input", { class: "tick", type: "checkbox", checked: on, onchange: (ev) => { change(ev.target.checked); label(); } });
  const go = btn("", run, true), no = btn(wl.again ? "Not now" : "Start fresh", () => (wl.again ? wlEnd("settings") : wlStep("pick")));
  wl.rows = new Map();
  const row = (id, pic, name, note, input) => {
    const now = h("span", { class: "wl-now" }), fill = h("span", { class: "wl-fill", "aria-hidden": "true" });
    wl.rows.set(id, { now, fill });
    return h("label", { class: "wl-row" }, fill, input, pic, h("span", { class: "wl-what" }, h("strong", {}, name), h("small", {}, note)), now);
  };
  const extra = (pic) => h("span", { class: "wl-pic wl-icon" }, icon(pic));
  const list = h("div", { class: "wl-list" },
    ...all.map((i) => row(i.id, h("span", { class: "wl-pic" }, cover({ id: "", version: i.version })), i.name,
      [typeLine(i), i.mods ? plural(i.mods, "mod") : ""].filter(Boolean).join(" · "),
      tick(true, (on) => (on ? want.ids.add(i.id) : want.ids.delete(i.id))))),
    s.settings ? row("settings", extra("gear"), "Settings", "Memory, Java and the rest", tick(true, (on) => (want.settings = on))) : null,
    s.presets ? row("presets", extra("hanger"), "Wardrobe presets", plural(s.presets, "look"), tick(true, (on) => (want.presets = on))) : null);

  function label() {
    const n = want.ids.size;
    go.textContent = n > 1 && n === all.length ? `Bring back all ${n}` : n ? `Bring back ${plural(n, "version")}` : "Bring these back";
    go.disabled = !n && !want.settings && !want.presets;
  }
  label();

  async function run() {
    error.textContent = "";
    title.textContent = "Bringing it back";
    go.disabled = no.disabled = true;
    for (const x of list.querySelectorAll("input")) x.disabled = true;
    for (const id of want.ids) wl.rows.get(id).now.textContent = "Waiting";
    let res;
    try {
      res = await invoke("keep_restore", { ids: [...want.ids], settings: want.settings, presets: want.presets });
    } catch (err) {
      title.textContent = "Bring your setup back?";
      error.textContent = String(err);
      for (const r of wl.rows.values()) r.now.textContent = "";
      for (const x of list.querySelectorAll("input")) x.disabled = false;
      no.disabled = false;
      return label();
    }
    for (const r of res.versions) wlRow(r);
    for (const id of ["settings", "presets"]) if (want[id]) wlSay(id, "Back", "good");
    if (want.settings) {
      state.settings = await invoke("get_settings").catch(() => state.settings);
      themeCameBack();
    }
    const bad = res.versions.filter((r) => r.error), gone = res.versions.flatMap((r) => (r.missing || []).map((f) => `${f} (${r.name})`));
    title.textContent = bad.length ? "Some of it's back" : gone.length ? "Almost everything's back" : "Everything's back";
    const say = [
      bad.length ? `${bad.map((r) => r.name || "One version").join(", ")} didn't come back. ${bad.length === 1 ? "It's" : "They're"} still in the copy, and you can try again from Settings.` : "",
      gone.length ? `Modrinth doesn't have ${plural(gone.length, "file")}, so add ${gone.length === 1 ? "it" : "them"} again yourself: ${gone.slice(0, 4).join(", ")}${gone.length > 4 ? ` and ${gone.length - 4} more` : ""}.` : "",
    ].filter(Boolean);
    line.textContent = say.join(" ") || "Press Play and each version downloads its game files.";
    const done = btn("Let's play", () => wlEnd(), true);
    go.parentElement.replaceChildren(done);
    if (!wl.mouse) done.focus();
    await refresh();
    loadWardrobe();
  }
  return [title, line, list, error, h("div", { class: "wl-acts" }, go, no)];
}

function wlSay(id, text, kind) {
  const r = wl.rows.get(id);
  if (!r) return;
  r.now.textContent = text;
  r.now.className = `wl-now ${kind ? `is-${kind}` : ""}`;
  if (kind) r.fill.style.transform = "";
}

function wlRow(r) {
  wlSay(r.id, r.error ? "Didn't work" : "Back", r.error ? "bad" : "good");
  const row = wl.rows.get(r.id);
  if (r.error && row) row.now.title = r.error;
}

/** How far each version is, from the Rust side. */
function wlProgress({ id, done, total, row }) {
  if (row) return wlRow(row);
  wlSay(id, total ? `${done} of ${total}` : "");
  const r = wl.rows.get(id);
  if (r) r.fill.style.transform = `scaleX(${total ? done / total : 0})`;
}

// ---------------------------------------------------------------- keeping the copy up to date

let keepTimer = 0;

/** A little after something changed: the copy in its own folder is brought up to date. */
function keepSoon() {
  if (wl.on) return;
  clearTimeout(keepTimer);
  keepTimer = setTimeout(keepNow, 8000);
}

/** The same without the wait, when the launcher closes before then. */
async function keepNow() {
  if (!keepTimer) return;
  clearTimeout(keepTimer);
  keepTimer = 0;
  await invoke("keep_save").catch(() => {});
}

/** The Saved setup part of Settings. */
async function renderKeep() {
  $("#s-keep").checked = state.settings.keep_setup !== false;
  const s = await invoke("welcome_state").catch(() => null);
  const kept = s?.saved;
  $("#s-keep-text").textContent = kept ? `${plural(kept.instances.length, "version")}, saved on ${onDay(kept.saved)}.` : state.settings.keep_setup === false ? "Off, so nothing is saved." : "Nothing saved yet. It's written a few seconds after something changes.";
  const older = $("#s-keep-back");
  older.hidden = !s?.before;
  older.onclick = () => {
    wl.again = true;
    wlOpen({ mode: "restore", saved: kept });
    $("#welcome").classList.add("is-still");
    wlStep("bring");
  };
}
