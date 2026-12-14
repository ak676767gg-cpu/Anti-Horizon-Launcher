// Anti-Horizon Launcher: the window. Rust does the heavy work (downloads, Java, launching, sign-in); this draws and asks.
"use strict";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

// The system this copy runs on, for its own words (Recycle Bin or Trash) and its own window buttons on a Mac.
const OS = /Mac/.test(navigator.userAgent) ? "mac" : /Linux|X11/.test(navigator.userAgent) ? "linux" : "windows";
const BIN = OS === "windows" ? "Recycle Bin" : "Trash";
const FILES = OS === "mac" ? "Finder" : OS === "windows" ? "Explorer" : "the file manager";
document.documentElement.classList.add(`os-${OS}`);

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Elements are built from text nodes, never innerHTML, so names and descriptions from mod sites can't inject
// markup into a window that can call the launcher's commands.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat()) {
    if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

function icon(name, extra) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", extra ? `i ${extra}` : "i");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

const LOADER = { vanilla: "Vanilla", fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge" };
const KIND = { mod: "mods", resourcepack: "resource packs", shader: "shader packs", modpack: "modpacks" };
const FOLDER = { mod: "mods", resourcepack: "resourcepacks", shader: "shaderpacks", modpack: "" };
const SOURCE = { modrinth: "Modrinth", curseforge: "CurseForge" };
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

const state = {
  // Instances getting their game files in the background, and a Play pressed meanwhile ({id, quick}).
  prefetching: new Set(),
  playAfter: null,
  // What this build of the launcher can do (CurseForge needs the launcher's own key, built in at release).
  features: { curseforge: false },
  view: "play",
  instances: [],
  // The account menu's picture of the selected skin's face (a data: URL), once loaded.
  face: "",
  selected: remember("selected") || "",
  versions: null,
  accounts: [],
  settings: null,
  ram: 0,
  version: "",
  busy: new Map(),
  mods: {
    instance: "", source: "modrinth", kind: "mod", tab: "browse", query: "", hits: [], total: 0, loading: false, error: "", installed: [], installing: new Set(),
    // Installed: which files have a newer version (file -> version), for which instance, and what is being updated.
    filter: "all", updates: new Map(), updatesFor: "", checking: false, checkError: "", updating: new Set(),
    // Browse: how results are ordered and which Modrinth category they're from.
    sort: "", category: "",
  },
};

function remember(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(`ah.${key}`);
    localStorage.setItem(`ah.${key}`, value);
  } catch {
    // Storage can be unavailable; it only remembers which instance was selected.
  }
  return null;
}

// ---------------------------------------------------------------- helpers

function ago(seconds) {
  if (!seconds) return "Never played";
  let d = Math.round(seconds - Date.now() / 1000);
  if (Math.abs(d) < 60) return "Played just now";
  d = Math.round(d / 60);
  for (const [n, unit] of [[60, "minute"], [24, "hour"], [7, "day"], [4.35, "week"], [12, "month"]]) {
    if (Math.abs(d) < n) return `Played ${relative.format(d, unit)}`;
    d = Math.round(d / n);
  }
  return `Played ${relative.format(d, "year")}`;
}

function playtime(seconds) {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min played`;
  const hours = seconds / 3600;
  return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h played`;
}

const versionLine = (inst) =>
  inst.loader === "vanilla" ? `Minecraft ${inst.version}` : `Minecraft ${inst.version} · ${LOADER[inst.loader]} ${inst.loader_version}`;
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function pressed(group, button) {
  for (const b of $$(`${group} button`)) b.setAttribute("aria-pressed", String(b === button));
}

function toast(message, tone, action) {
  const el = h("div", { class: tone ? `toast ${tone}` : "toast", role: tone === "bad" ? "alert" : "status" }, h("span", {}, message));
  if (action) el.append(h("button", { class: "btn-text", onclick: () => { el.remove(); action.run(); } }, action.label));
  homeToasts().append(el);
  const life = tone === "bad" ? 7000 : 4200;
  setTimeout(() => el.classList.add("out"), life);
  setTimeout(() => el.remove(), life + 400);
}

// Everything outside an open modal dialog is inert, so a toast left in the page body
// sits under the dim backdrop and its button can't be pressed. The toast box is a
// popover kept inside the newest open dialog: in the top layer, above it, and live.
const toastBox = $("#toasts");
const modals = [];
const showModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function () {
  showModal.call(this);
  const at = modals.indexOf(this);
  if (at >= 0) modals.splice(at, 1);
  modals.push(this);
  homeToasts();
};
document.addEventListener("close", (e) => {
  const at = modals.indexOf(e.target);
  if (at < 0) return;
  modals.splice(at, 1);
  homeToasts();
}, true);

function homeToasts() {
  if (!toastBox.showPopover) return toastBox;
  const host = modals.findLast((d) => d.open) || document.body;
  if (toastBox.parentElement === host && toastBox.matches(":popover-open")) return toastBox;
  if (toastBox.matches(":popover-open")) toastBox.hidePopover();
  host.append(toastBox);
  toastBox.showPopover();
  return toastBox;
}

function fail(err) {
  const message = String(err);
  if (/Settings/.test(message)) toast(message, "bad", { label: "Settings", run: () => show("settings") });
  else if (/account/i.test(message)) toast(message, "bad", { label: "Accounts", run: () => openAcctMenu() });
  else toast(message, "bad");
}

function ask(title, body, yes) {
  const dialog = $("#dlg-confirm");
  $("#confirm-title").textContent = title;
  $("#confirm-body").textContent = body;
  $("#confirm-yes").textContent = yes;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true }));
}

function empty(text, label, run) {
  return h("div", { class: "empty" }, h("p", {}, text), label ? h("button", { class: "btn btn-line", onclick: run }, label) : null);
}

function thumb(src, name, size) {
  const cls = size ? `thumb ${size}` : "thumb";
  const letter = h("div", { class: `${cls} thumb-empty`, "aria-hidden": "true" }, (name || "?").trim().charAt(0).toUpperCase() || "?");
  if (!src || !(src.startsWith("https://") || src.startsWith("data:image/png;base64,"))) return letter;
  return h("img", { class: cls, src, alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer", onerror: (ev) => ev.target.replaceWith(letter) });
}

const openFolder = (id, sub) => invoke("open_instance_folder", { id, sub }).catch(fail);

// The game's black holes. By default each section has its own; Settings can put one everywhere or shuffle them
// each time the launcher opens. Two layers take turns, so a change is a crossfade.
const BGS = [
  // Live: the Anti-Horizon game's title-screen sights (downloaded the first time they're used; a still until then).
  { id: "clip-galactic-core", name: "Galactic-core black hole", clip: "galactic-core" },
  { id: "clip-emission-nebula", name: "Emission nebula", clip: "emission-nebula" },
  { id: "clip-stellar-black-hole", name: "Stellar-origin black hole", clip: "stellar-black-hole" },
  { id: "clip-interstallar", name: "The Interstallar", clip: "interstallar" },
  { id: "clip-molecular-cloud", name: "Molecular cloud", clip: "molecular-cloud" },
  { id: "clip-massive-black-hole", name: "Massive black hole", clip: "massive-black-hole" },
  { id: "clip-singularity", name: "Singularity", clip: "singularity" },
  { id: "clip-galactic-nebula", name: "Galactic nebula", clip: "galactic-nebula" },
  { id: "clip-intermediate-black-hole", name: "Intermediate-mass black hole", clip: "intermediate-black-hole" },
  { id: "clip-ultramassive-black-hole", name: "Ultramassive black hole", clip: "ultramassive-black-hole" },
  { id: "home", name: "Event horizon" },
  { id: "mods", name: "Edge-on" },
  { id: "accounts", name: "Frost" },
  { id: "settings", name: "Interstellar" },
  { id: "torus", name: "Golden torus" },
  { id: "quasar", name: "Quasar crown" },
  { id: "core", name: "Galactic core" },
  { id: "ember", name: "Ember" },
  { id: "crimson", name: "Crimson" },
  { id: "emerald", name: "Emerald" },
  { id: "violet", name: "Violet" },
];
const PAGES = { play: "Play", mods: "Mods", skins: "Skins", cosmetics: "Cosmetics", settings: "Settings" };
const PER_PAGE = {
  play: "clip-interstallar", mods: "clip-galactic-core", skins: "clip-stellar-black-hole",
  cosmetics: "clip-ultramassive-black-hole", settings: "clip-massive-black-hole",
};
let shuffled = null;
let backdropLayer = 0;

function backdrops() {
  const mode = remember("bg-mode") || "pages";
  if (mode === "one") {
    const id = BGS.some((b) => b.id === remember("bg-pick")) ? remember("bg-pick") : "home";
    return { play: id, mods: id, skins: id, cosmetics: id, settings: id };
  }
  if (mode === "shuffle") {
    if (!shuffled) {
      const ids = BGS.map((b) => b.id);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      shuffled = { play: ids[0], mods: ids[1], skins: ids[2], cosmetics: ids[3], settings: ids[4] };
    }
    return shuffled;
  }
  return PER_PAGE;
}

function renderBgPicker() {
  const mode = remember("bg-mode") || "pages";
  const used = backdrops();
  for (const b of $$("#bg-mode button")) b.setAttribute("aria-pressed", String(b.dataset.m === mode));
  $("#bg-note").textContent = {
    pages: "Each page has its own. Pick one to use it everywhere.",
    one: "The one you picked is on every page.",
    shuffle: "A different one on each page, mixed up each time the launcher opens.",
  }[mode];
  $("#bg-grid").replaceChildren(...BGS.map((b) => {
    const where = Object.keys(PAGES).filter((v) => used[v] === b.id);
    return h("button", {
      class: "bg-pick", type: "button", title: b.name, "aria-pressed": String(mode === "one" && where.length > 0),
      onclick: () => {
        remember("bg-mode", "one");
        remember("bg-pick", b.id);
        setBackground(state.view);
        renderBgPicker();
      },
    },
      h("img", { src: `img/thumb-${b.id}.jpg`, alt: "", loading: "lazy", decoding: "async" }),
      b.clip ? h("span", { class: "live-tag" }, "Live") : null,
      mode !== "one" && where.length ? h("span", { class: "where" }, ...where.map((v) => h("span", {}, PAGES[v]))) : null,
      b.name);
  }));
}

// A live clip's video, from the launcher (cached after the first download), as a URL a <video> can play.
const clipUrls = new Map();
function clipUrl(clip) {
  if (!clipUrls.has(clip)) {
    clipUrls.set(clip, invoke("clip", { id: clip })
      .then((bytes) => URL.createObjectURL(new Blob([bytes], { type: "video/mp4" })))
      .catch((err) => { clipUrls.delete(clip); throw err; }));
  }
  return clipUrls.get(clip);
}
const stillMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const bgStill = (id) => (BGS.find((b) => b.id === id)?.clip ? `img/${id}.jpg` : `img/bg-${id}.jpg`);

function setBackground(view) {
  const bg = $("#bg");
  const id = backdrops()[view === "new" ? "play" : view] || "home";
  const live = BGS.find((b) => b.id === id)?.clip;
  bg.classList.toggle("home", view === "play");
  bg.classList.toggle("dim", view !== "play");
  const layers = $$(".bg-img", bg);
  if (layers[backdropLayer].dataset.bg === id) return;
  backdropLayer ^= 1;
  const layer = layers[backdropLayer], old = layers[backdropLayer ^ 1];
  layer.dataset.bg = id;
  layer.classList.toggle("live", !!live);
  layer.style.backgroundImage = `url("${bgStill(id)}")`;
  layer.querySelector("video")?.remove();
  if (live && !stillMotion()) {
    // The still shows at once; the clip fades in over it once it's ready.
    const video = document.createElement("video");
    Object.assign(video, { muted: true, loop: true, playsInline: true, autoplay: true });
    video.setAttribute("aria-hidden", "true");
    video.addEventListener("playing", () => video.classList.add("on"), { once: true });
    layer.append(video);
    clipUrl(live).then((src) => {
      if (layer.dataset.bg !== id || !video.isConnected) return;
      video.src = src;
      syncBackground();
    }).catch(() => {});
  }
  layer.classList.add("on");
  old.classList.remove("on");
  // The old one stops once it has faded out.
  setTimeout(() => { if (!old.classList.contains("on")) old.querySelector("video")?.pause(); }, 1000);
}

// Nothing plays while the launcher can't be seen (hidden, minimised) or while Minecraft is running: the game gets
// the whole machine. WebView2 keeps a minimised window "visible", so minimising is watched on the window itself.
let bgMinimised = false;
function syncBackground() {
  const rest = document.hidden || bgMinimised || state.instances?.some((i) => i.running);
  for (const v of $$("#bg video")) {
    if (rest) v.pause();
    else if (v.closest(".bg-img.on") && v.src) v.play().catch(() => {});
  }
}
document.addEventListener("visibilitychange", syncBackground);
{
  const win = window.__TAURI__.window.getCurrentWindow();
  const check = () => win.isMinimized().then((m) => { if (m !== bgMinimised) { bgMinimised = m; syncBackground(); } }).catch(() => {});
  win.onResized(check).catch(() => {});
  win.onFocusChanged(check).catch(() => {});
}

// ---------------------------------------------------------------- pages

// The glass lens under the current section, measured from its button so it fits any label. Moving it squashes it
// like liquid and sends a sheen across the bar; placing it without a change (start-up, resizing) does neither.
function moveLens(animate) {
  const nav = $(".tabs-nav");
  const lens = $(".tab-lens", nav);
  const active = $('.nav-item[aria-current="page"]', nav);
  if (!active) return;
  if (!animate) lens.style.transition = "none";
  lens.style.setProperty("--x", `${active.offsetLeft}px`);
  lens.style.setProperty("--w", `${active.offsetWidth}px`);
  if (!animate) {
    void lens.offsetWidth;
    lens.style.transition = "";
    return;
  }
  for (const [el, cls] of [[lens, "moving"], [nav, "sheen"]]) {
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
  }
}

function show(view) {
  const changed = state.view !== view;
  state.view = view;
  setBackground(view);
  for (const b of $$(".nav-item")) {
    if (b.dataset.view === (view === "new" ? "play" : view)) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (changed) moveLens(true);
  for (const v of $$(".view")) v.hidden = v.id !== `view-${view}`;
  $("main").scrollTop = 0;
  if (view === "play") renderPlay();
  else if (view === "mods") enterMods();
  else if (view === "skins") enterSkins();
  else if (view === "cosmetics") enterCosmetics();
  else if (view === "settings") renderSettings();
  else if (view === "shots") renderShots();
}

// ---------------------------------------------------------------- play

const current = () => state.instances.find((i) => i.id === state.selected) || state.instances[0];

async function refresh() {
  try {
    state.instances = await invoke("list_instances");
  } catch (err) {
    fail(err);
  }
  if (state.view === "play") renderPlay();
  status();
}

function select(id) {
  state.selected = id;
  remember("selected", id);
  renderPlay();
}

function renderPlay() {
  const inst = current();
  const hero = $("#hero");
  if (!inst) {
    hero.replaceChildren(
      h("p", { class: "eyebrow" }, "Minecraft: Java Edition"),
      h("h1", { class: "title" }, "No instances yet"),
      h("p", { class: "lede" }, "An instance is one Minecraft setup: a version, a mod loader if you want one, and its own worlds and mods."),
      h("div", { class: "hero-actions" }, h("button", { class: "btn btn-gold btn-xl", onclick: openNew }, icon("plus"), "New instance")),
    );
  } else {
    const busy = state.busy.get(inst.id);
    const main = inst.running
      ? [h("button", { class: "btn btn-xl btn-running", disabled: true }, h("span", { class: "dot" }), "Playing"),
         h("button", { class: "btn btn-line", onclick: () => forceClose(inst) }, icon("close"), "Force close")]
      : state.prefetching.has(inst.id)
        ? h("button", { class: "btn btn-gold btn-xl", onclick: () => play(inst.id) }, icon("play"), state.playAfter?.id === inst.id ? "Starting soon" : "Play")
        : h("button", { class: "btn btn-gold btn-xl", disabled: !!busy, onclick: () => play(inst.id) }, icon("play"), busy ? "Getting ready" : "Play");
    hero.replaceChildren(
      h("p", { class: "eyebrow" }, versionLine(inst)),
      h("h1", { class: "title" }, inst.name),
      h("p", { class: "lede" }, inst.dev ? "Test mode until Microsoft sign-in is approved. Your mods and settings carry over."
        : inst.play_seconds ? `${ago(inst.last_played)} · ${playtime(inst.play_seconds)}` : ago(inst.last_played)),
      h("div", { class: "hero-actions" },
        main,
        h("button", { class: "btn btn-line", onclick: () => openInstance(inst.id) }, icon("cube"), "Content"),
        h("button", { class: "btn btn-line", onclick: () => openConsole(inst.id) }, icon("terminal"), "Console"),
        h("button", { class: "btn btn-line btn-icon", title: "Open folder", "aria-label": `Open ${inst.name}'s folder`, onclick: () => openFolder(inst.id, "") }, icon("folder"))),
    );
  }
  renderGrid();
  loadJump(false);
  renderFriends();
}

function renderGrid() {
  const selected = current();
  const stop = (fn) => (ev) => {
    ev.stopPropagation();
    fn();
  };
  const cards = state.instances.map((inst) => {
    const busy = state.busy.get(inst.id);
    return h("article", {
        class: inst === selected ? "card is-selected" : "card",
        onclick: () => { select(inst.id); openInstance(inst.id); },
      },
      h("div", { class: "card-art", style: `background-image:url("img/${inst.loader}-sm.jpg")`, "aria-hidden": "true" }),
      inst.running || busy ? null : h("button", { class: "card-play", title: "Play", "aria-label": `Play ${inst.name}`, onclick: stop(() => play(inst.id)) }, icon("play")),
      h("div", { class: "card-top" },
        inst.dev ? h("span", { class: "tag tag-dev" }, "Test mode")
          : h("span", { class: inst.loader === "vanilla" ? "tag tag-mint" : "tag" }, LOADER[inst.loader] || inst.loader),
        inst.running ? h("span", { class: "live" }, h("span", { class: "dot" }), "Playing")
          : busy ? h("span", { class: "live live-gold" }, h("span", { class: "dot" }), "Getting ready") : null),
      h("div", { class: "card-body" },
        h("h3", { class: "card-name" }, h("button", { class: "linkish", onclick: stop(() => { select(inst.id); openInstance(inst.id); }) }, inst.name)),
        h("p", { class: "card-meta" }, inst.loader === "vanilla" ? inst.version : `${inst.version} · ${inst.loader_version}`),
        h("p", { class: "card-foot" }, inst.play_seconds ? `${ago(inst.last_played)} · ${playtime(inst.play_seconds)}` : ago(inst.last_played))),
      h("div", { class: "card-tools" },
        h("button", { class: "tool", title: "Console", "aria-label": `${inst.name}'s console`, onclick: stop(() => openConsole(inst.id)) }, icon("terminal")),
        h("button", { class: "tool", title: "Open folder", "aria-label": `Open ${inst.name}'s folder`, onclick: stop(() => openFolder(inst.id, "")) }, icon("folder")),
        h("button", { class: "tool tool-bad", title: "Delete", "aria-label": `Delete ${inst.name}`, onclick: stop(() => removeInstance(inst)) }, icon("trash"))),
    );
  });
  $("#instances").replaceChildren(...cards, h("button", { class: "card card-new", onclick: openNew }, icon("plus"), "New instance"));
  $("#count").textContent = state.instances.length ? String(state.instances.length) : "";
}

async function play(id, quick) {
  const inst = state.instances.find((i) => i.id === id);
  if (!inst || inst.running) return;
  if (state.busy.has(id)) {
    // Its files are still coming in the background: start as soon as they're in.
    if (state.prefetching.has(id)) {
      state.playAfter = { id, quick };
      toast("Starting as soon as the game files are in.");
      renderPlay();
    }
    return;
  }
  // The mods are read the way the loader will read them: what would stop the game comes up here, with a fix.
  if (!inst.dev && state.settings?.preflight !== false) {
    state.busy.set(id, { id, stage: "Checking the mods", done: 0, total: 0 });
    renderPlay();
    status();
    let report = { problems: [] };
    try {
      report = await invoke("preflight", { instance: id });
    } catch {
      // A check that can't run never stands in the way of Play.
    }
    let mods = [];
    if (report.problems.length) mods = await invoke("list_mods", { instance: id }).catch(() => []);
    state.busy.delete(id);
    renderPlay();
    status();
    if (report.problems.length && !(await checkBeforePlay(inst, report, mods))) return;
    if (state.instances.find((i) => i.id === id)?.running || state.busy.has(id)) return;
  }
  state.busy.set(id, { id, stage: "Getting ready", done: 0, total: 0 });
  renderPlay();
  status();
  if (remember("console") !== "off") openConsole(id, true);
  try {
    await invoke("launch_instance", { id, quick: quick || null });
  } catch (err) {
    state.busy.delete(id);
    fail(err);
  }
  await refresh();
}

async function removeInstance(inst) {
  const yes = await ask(`Delete ${inst.name}?`, `Its worlds, mods and settings go to the ${BIN}. Game files shared with your other instances stay.`, "Delete");
  if (!yes) return;
  try {
    await invoke("delete_instance", { id: inst.id });
    toast(`${inst.name} is in the ${BIN}.`);
  } catch (err) {
    fail(err);
  }
  await refresh();
}

async function forceClose(inst) {
  const yes = await ask(`Force close ${inst.name}?`, "Minecraft stops straight away, so anything since its last autosave is lost. Quitting from the game's own menu is safer.", "Force close");
  if (!yes) return;
  try {
    await invoke("stop_instance", { id: inst.id });
  } catch (err) {
    fail(err);
  }
}

function status() {
  const el = $("#status");
  const bar = $("#bar");
  const jobs = [...state.busy.values()];
  const p = jobs[jobs.length - 1];
  const playing = state.instances.filter((i) => i.running);
  const right = $("#status-right");
  right.textContent = playing.length ? `Playing ${playing.map((i) => i.name).join(", ")}` : state.version ? `v${state.version}` : "";
  right.classList.toggle("is-playing", playing.length > 0);
  if (!p) {
    el.classList.remove("is-busy", "is-indeterminate");
    bar.style.transform = "scaleX(0)";
    $("#status-text").textContent = "Ready";
    return;
  }
  const inst = state.instances.find((i) => i.id === p.id);
  const count = p.total ? `   ${p.done.toLocaleString()} / ${p.total.toLocaleString()}` : "";
  $("#status-text").textContent = `${inst ? `${inst.name}: ` : ""}${p.stage}${count}`;
  el.classList.add("is-busy");
  el.classList.toggle("is-indeterminate", !p.total);
  bar.style.transform = `scaleX(${p.total ? p.done / p.total : 0})`;
}

// ---------------------------------------------------------------- new instance

// The new-instance screen: Minecraft's release lines as big cards (1.21, 1.20, ...), and on the right the one you
// picked, its exact version, the mod loader and a name. Snapshots and the old betas and alphas list as rows.

// What Mojang called each update, and for the bigger ones a line of what it brought. Drops inside a line (1.21.2,
// 1.21.4, ...) have their own names; a line this doesn't know shows its release date instead.
const UPDATES = {
  "1.21": ["Tricky Trials", "Trial chambers, the breeze, the mace and the crafter. The drops after it added the pale garden, happy ghasts, copper golems and spears."],
  "1.21.2": ["Bundles of Bravery"], "1.21.4": ["The Garden Awakens"], "1.21.5": ["Spring to Life"],
  "1.21.6": ["Chase the Skies"], "1.21.9": ["The Copper Age"], "1.21.11": ["Mounts of Mayhem"],
  "1.20": ["Trails & Tales", "Cherry groves, camels, sniffers, archaeology and armour trims."],
  "1.19": ["The Wild Update", "The deep dark and the warden, mangrove swamps, frogs and the allay."],
  "1.18": ["Caves & Cliffs: Part II", "Taller mountains, far deeper caves and new world generation down to Y -64."],
  "1.17": ["Caves & Cliffs: Part I", "Copper, amethyst, axolotls, goats and glow squid."],
  "1.16": ["Nether Update", "New Nether biomes, piglins, netherite and the respawn anchor."],
  "1.15": ["Buzzy Bees", "Bees, hives and honey, and a long list of fixes."],
  "1.14": ["Village & Pillage", "Rebuilt villages and villager jobs, pillager raids and a pile of new blocks."],
  "1.13": ["Update Aquatic", "Living oceans: dolphins, turtles, shipwrecks and the trident."],
  "1.12": ["World of Color", "Concrete, glazed terracotta and the recipe book."],
  "1.11": ["Exploration Update", "Woodland mansions, explorer maps, llamas and the totem of undying."],
  "1.10": ["Frostburn Update", "Polar bears, strays, husks and magma blocks."],
  "1.9": ["Combat Update", "The attack cooldown, shields, dual wielding and End cities."],
  "1.8": ["Bountiful Update", "Ocean monuments, slime blocks and banners. 1.8.9 is still the classic PvP version."],
};
const LOADER_ABOUT = {
  vanilla: "The game exactly as Mojang ships it, no mods.",
  fabric: "Light and quick to start. Most performance mods are made for it.",
  quilt: "A Fabric offshoot that runs most Fabric mods too.",
  forge: "The loader behind many of the big older mod packs.",
  neoforge: "Forge's successor, home to most big modern mod packs.",
};
// The launcher's own black holes, one per line, so the cards read as a set; lines without one share the spares.
const LINE_ART = {
  "1.21": "clip-stellar-black-hole", "1.20": "clip-massive-black-hole", "1.19": "torus", "1.18": "clip-emission-nebula",
  "1.17": "settings", "1.16": "crimson", "1.15": "emerald", "1.14": "violet", "1.13": "accounts", "1.12": "core", "1.8": "ember",
};
const SPARE_ART = ["clip-interstallar", "quasar", "clip-ultramassive-black-hole", "clip-intermediate-black-hole", "clip-singularity", "home", "mods", "clip-galactic-core", "clip-galactic-nebula", "clip-molecular-cloud"];

const draft = { filter: "release", loader: "vanilla", version: "", query: "", visible: [] };
let loaderTimer;
let loaderTicket = 0;

const month = (iso) => new Date(iso).toLocaleDateString(undefined, { month: "short", year: "numeric" });
const lineOf = (id) => id.split(".").slice(0, 2).join(".");
const parts = (id) => id.split(".").map((n) => parseInt(n, 10) || 0);
const older = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };

/** Release lines, newest first, each with its releases newest first (the manifest's own order). */
function releaseLines() {
  if (state.versionLines) return state.versionLines;
  const map = new Map();
  for (const v of state.versions.versions) {
    if (v.type !== "release") continue;
    const key = lineOf(v.id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(v);
  }
  let spare = 0;
  state.versionLines = [...map].map(([key, list]) => ({ key, list, art: bgStill(LINE_ART[key] || SPARE_ART[spare++ % SPARE_ART.length]) }));
  return state.versionLines;
}

/** The drop a release belongs to: 1.21.3 is Bundles of Bravery (1.21.2's hotfix), 1.21.1 is Tricky Trials. */
function dropOf(id) {
  let best = null;
  for (const key of Object.keys(UPDATES)) {
    if (lineOf(key) !== lineOf(id) || older(id, key)) continue;
    if (!best || older(best, key)) best = key;
  }
  return best;
}

async function openNew() {
  $("#new-name").value = "";
  $("#new-search").value = "";
  $("#new-error").textContent = "";
  draft.query = "";
  setLoader("vanilla");
  show("new");
  if (!state.versions) {
    $("#new-versions").replaceChildren(h("p", { class: "empty" }, "Loading Mojang's version list"));
    try {
      state.versions = await invoke("get_versions");
    } catch (err) {
      $("#new-versions").replaceChildren(h("p", { class: "empty" }, String(err)));
      return;
    }
  }
  if (!draft.version) draft.version = state.versions.latest_release;
  renderVersions();
  renderPick();
}

function renderVersions() {
  if (!state.versions) return;
  const q = draft.query.trim().toLowerCase();
  const { latest_release: release, latest_snapshot: snapshot } = state.versions;
  const box = $("#new-versions");
  if (draft.filter === "release") {
    const lines = releaseLines().filter((l) => !q || l.list.some((v) => v.id.includes(q))
      || l.list.some((v) => (UPDATES[dropOf(v.id)]?.[0] || "").toLowerCase().includes(q)));
    draft.visible = lines.map((l) => l.list[0].id);
    box.className = "nv-grid";
    box.replaceChildren(...lines.map((l) => {
      const mine = l.list.some((v) => v.id === draft.version);
      return h("button", {
        type: "button", class: "nv-card", role: "option", tabindex: "-1", "aria-selected": String(mine), "data-line": l.key,
        "aria-label": `Minecraft ${l.key}${UPDATES[l.key] ? `, ${UPDATES[l.key][0]}` : ""}`,
        onclick: () => { if (!l.list.some((v) => v.id === draft.version)) pickVersion(l.list[0].id); },
      },
      h("span", { class: "nv-card-art", style: `background-image:url("${l.art}")` }),
      h("span", { class: "nv-card-top" },
        l.list[0].id === release ? h("span", { class: "tag" }, "Latest") : null,
        h("span", { class: "nv-count" }, l.list.length === 1 ? month(l.list[0].releaseTime) : `${l.list.length} versions`)),
      h("span", { class: "nv-card-foot" },
        h("b", {}, l.key),
        h("span", {}, UPDATES[l.key]?.[0] || `Released ${month(l.list[l.list.length - 1].releaseTime)}`)));
    }));
    if (!lines.length) box.append(h("p", { class: "empty" }, "No versions match."));
  } else {
    const list = state.versions.versions.filter(
      (v) => (draft.filter === "old" ? v.type.startsWith("old_") : v.type === draft.filter) && (!q || v.id.toLowerCase().includes(q)),
    );
    draft.visible = list.map((v) => v.id);
    box.className = "vlist nv-list";
    box.replaceChildren(...list.map((v) => h("div", { class: "vrow", role: "option", "aria-selected": String(v.id === draft.version), "data-id": v.id, onclick: () => pickVersion(v.id) },
      h("span", { class: "vid" }, v.id),
      v.id === release || v.id === snapshot ? h("span", { class: "tag" }, "Latest") : null,
      h("span", { class: "vdate" }, day(v.releaseTime)))));
    if (!list.length) box.append(h("p", { class: "empty" }, "No versions match."));
  }
  box.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

/** The right-hand panel: the picked version's art, name, what it brought, and its exact versions. */
function renderPick() {
  const v = state.versions?.versions.find((x) => x.id === draft.version);
  if (!v) return;
  const { latest_release: release, latest_snapshot: snapshot } = state.versions;
  const isRelease = v.type === "release";
  const line = isRelease ? releaseLines().find((l) => l.key === lineOf(v.id)) : null;
  const drop = isRelease ? dropOf(v.id) : null;
  const kind = { release: "Release", snapshot: "Snapshot", old_beta: "Beta", old_alpha: "Alpha" }[v.type] || v.type;
  $("#nv-art").style.backgroundImage = `url("${line ? line.art : bgStill(v.type === "snapshot" ? "violet" : "accounts")}")`;
  $("#nv-kicker").textContent = `Minecraft ${v.id}`;
  $("#nv-name").textContent = isRelease ? (UPDATES[drop]?.[0] || `Java Edition ${line.key}`) : kind === "Snapshot" ? "A snapshot" : `The ${kind.toLowerCase()} days`;
  $("#nv-chips").replaceChildren(...[kind, month(v.releaseTime), v.id === release || v.id === snapshot ? "Latest" : null]
    .filter(Boolean).map((t) => h("span", {}, t)));
  $("#nv-desc").textContent = isRelease
    ? (UPDATES[line.key]?.[1] || `Released ${day(line.list[line.list.length - 1].releaseTime)}${line.list.length > 1 ? `; ${line.list[0].id} is its newest version` : ""}.`)
    : v.type === "snapshot"
      ? "An early look at the next update. A world opened in a snapshot may not open in a release again, so play on a copy."
      : "From Minecraft's early years. No mod loaders, and servers for it are rare.";
  const pick = $("#new-version");
  $("#new-version-field").hidden = !isRelease || line.list.length < 2;
  if (isRelease) {
    pick.replaceChildren(...line.list.map((x) => {
      const name = UPDATES[x.id]?.[0];
      return h("option", { value: x.id, selected: x.id === v.id }, name ? `${x.id} · ${name}` : x.id);
    }));
  }
}

function pickVersion(id, scroll) {
  draft.version = id;
  if (draft.filter === "release") {
    for (const card of $$("#new-versions .nv-card")) card.setAttribute("aria-selected", String(card.dataset.line === lineOf(id)));
  } else {
    for (const row of $$("#new-versions .vrow")) row.setAttribute("aria-selected", String(row.dataset.id === id));
  }
  if (scroll) $('#new-versions [aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  renderPick();
  clearTimeout(loaderTimer);
  loaderTimer = setTimeout(loadLoaderVersions, 250);
}

function setLoader(loader) {
  draft.loader = loader;
  for (const b of $$("#new-loader button")) b.setAttribute("aria-pressed", String(b.dataset.l === loader));
  $("#nv-loader-about").textContent = LOADER_ABOUT[loader];
  $("#new-lv-field").hidden = loader === "vanilla";
  loadLoaderVersions();
}

async function loadLoaderVersions() {
  if (draft.loader === "vanilla" || !draft.version) return;
  const select = $("#new-lv");
  const ticket = ++loaderTicket;
  select.disabled = true;
  select.replaceChildren(h("option", { value: "" }, `Finding ${LOADER[draft.loader]} builds`));
  try {
    const list = await invoke("get_loader_versions", { loader: draft.loader, mcVersion: draft.version });
    if (ticket !== loaderTicket) return;
    select.replaceChildren(...(list.length
      ? list.map((v, i) => h("option", { value: v }, i ? v : `${v} (newest)`))
      : [h("option", { value: "" }, `No ${LOADER[draft.loader]} for ${draft.version} yet`)]));
    select.disabled = !list.length;
  } catch (err) {
    if (ticket === loaderTicket) select.replaceChildren(h("option", { value: "" }, String(err)));
  }
}

async function createInstance(andPlay) {
  const error = $("#new-error");
  error.textContent = "";
  if (!draft.version) return (error.textContent = "Pick a Minecraft version first.");
  const loaderVersion = draft.loader === "vanilla" ? "" : $("#new-lv").value;
  if (draft.loader !== "vanilla" && !loaderVersion) return (error.textContent = `Pick a ${LOADER[draft.loader]} version first.`);
  for (const b of [$("#new-play"), $("#new-create")]) b.disabled = true;
  try {
    const inst = await invoke("create_instance", { name: $("#new-name").value, version: draft.version, loader: draft.loader, loaderVersion });
    state.selected = inst.id;
    remember("selected", inst.id);
    await refresh();
    show("play");
    if (andPlay === true) play(inst.id);
    else if (state.settings?.prefetch) {
      toast(`${inst.name} is made. Its game files are downloading now, so Play starts sooner.`, "good");
      prefetch(inst.id);
    } else toast(`${inst.name} is ready. Press Play and it downloads what it needs.`, "good");
  } catch (err) {
    error.textContent = String(err);
  } finally {
    for (const b of [$("#new-play"), $("#new-create")]) b.disabled = false;
  }
}

// ---------------------------------------------------------------- mods

const modsInstance = () => state.instances.find((i) => i.id === state.mods.instance);
let searchTicket = 0;

async function enterMods() {
  const m = state.mods;
  if (!modsInstance()) m.instance = current()?.id || "";
  const label = (i) => (i.name.includes(i.version) ? i.name : `${i.name} (${LOADER[i.loader]} ${i.version})`);
  $("#mods-instance").replaceChildren(...state.instances.map((i) => h("option", { value: i.id, selected: i.id === m.instance }, label(i))));
  $("#mods-instance").disabled = !state.instances.length;
  await loadInstalled();
  drawMods(true);
}

// Modrinth's own category slugs, the useful ones for each kind of content.
const CATEGORIES = {
  mod: ["optimization", "utility", "adventure", "technology", "magic", "decoration", "storage", "equipment", "mobs", "worldgen", "food", "game-mechanics", "transportation", "social", "library"],
  resourcepack: ["vanilla-like", "realistic", "simplistic", "themed", "combat", "gui", "tweaks", "audio", "fonts", "models"],
  shader: ["vanilla-like", "semi-realistic", "realistic", "fantasy", "cartoon", "potato", "screenshot"],
  modpack: ["optimization", "adventure", "technology", "magic", "multiplayer", "quests", "lightweight", "kitchen-sink", "challenging", "combat"],
};
const LABELS = { gui: "GUI", pbr: "PBR", "vanilla-like": "Vanilla-like", "semi-realistic": "Semi-realistic", "colored-lighting": "Coloured lighting" };
const label = (slug) => LABELS[slug] || slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll("-", " ");

function since(iso) {
  const t = Date.parse(iso);
  if (!t) return "";
  let d = Math.round((t - Date.now()) / 1000 / 60);
  if (Math.abs(d) < 60) return "Updated just now";
  for (const [n, unit] of [[60, "minute"], [24, "hour"], [7, "day"], [4.35, "week"], [12, "month"]]) {
    if (Math.abs(d) < n) return `Updated ${relative.format(d, unit)}`;
    d = Math.round(d / n);
  }
  return `Updated ${relative.format(d, "year")}`;
}

function renderCats() {
  const m = state.mods;
  const box = $("#mods-cats");
  const show = m.tab === "browse" && m.source === "modrinth";
  box.hidden = !show;
  if (!show) return;
  const chip = (slug, text) => h("button", { class: "chip", "aria-pressed": String(m.category === slug), onclick: () => {
    m.category = slug;
    renderCats();
    search(true);
  } }, text);
  box.replaceChildren(chip("", "All"), ...(CATEGORIES[m.kind] || []).map((c) => chip(c, label(c))));
}

function drawMods(fresh) {
  const m = state.mods;
  $("#mods-folder").disabled = m.kind === "modpack";
  $("#view-mods .inline").hidden = m.kind === "modpack";
  $("#mods-q").placeholder = m.tab === "installed" ? `Search what's installed` : `Search ${SOURCE[m.source]}`;
  $("#mods-source").hidden = m.tab === "installed" || !state.features.curseforge;
  $("#browse-bar").hidden = m.tab === "installed";
  renderCats();
  if (m.tab === "installed") {
    renderInstalled();
    if (m.updatesFor !== m.instance && m.kind !== "modpack") checkModUpdates(false);
  } else {
    $("#inst-bar").hidden = true;
    if (fresh) search(true);
    else renderResults();
  }
}

function blocked() {
  const m = state.mods;
  const inst = modsInstance();
  if (m.source === "curseforge" && !state.features.curseforge) {
    return empty("CurseForge isn't available in this version yet. Modrinth has most of the same mods.", "Use Modrinth", () => document.querySelector("[data-s=modrinth]").click());
  }
  // A modpack brings its own version and loader, so it needs no instance first.
  if (m.kind === "modpack") return null;
  if (!inst) return empty("Make an instance first, then add mods to it.", "New instance", openNew);
  if (m.kind === "mod" && inst.loader === "vanilla") {
    return empty(`${inst.name} has no mod loader. Mods need a Fabric, Quilt, Forge or NeoForge instance.`, "New instance", openNew);
  }
  return null;
}

async function search(reset) {
  const m = state.mods;
  if (m.tab !== "browse") return;
  if (reset) {
    m.hits = [];
    m.total = 0;
    m.error = "";
  }
  if (blocked()) return renderResults();
  const inst = modsInstance();
  const pack = m.kind === "modpack";
  const ticket = ++searchTicket;
  m.loading = true;
  renderResults();
  try {
    const page = await invoke("search_mods", {
      source: m.source, query: m.query, kind: m.kind,
      mcVersion: pack ? "" : inst.version, loader: pack ? "" : inst.loader, offset: m.hits.length,
      sort: m.sort, category: m.source === "modrinth" ? m.category : "",
    });
    if (ticket !== searchTicket) return;
    m.hits = m.hits.concat(page.hits);
    m.total = page.total;
    m.error = "";
  } catch (err) {
    if (ticket !== searchTicket) return;
    m.error = String(err);
  }
  m.loading = false;
  renderResults();
}

function renderResults() {
  const m = state.mods;
  const box = $("#mods-results");
  const more = $("#mods-more");
  more.hidden = true;
  const stop = blocked();
  if (stop) return box.replaceChildren(stop);
  if (m.error) return box.replaceChildren(empty(m.error));
  if (!m.hits.length) {
    return box.replaceChildren(...(m.loading ? Array.from({ length: 6 }, () => h("div", { class: "skeleton" })) : [empty("Nothing found. Try another search.")]));
  }
  box.replaceChildren(...m.hits.map(hitRow));
  more.hidden = m.hits.length >= m.total;
  more.disabled = m.loading;
  more.textContent = m.loading ? "Loading" : "Load more";
}

function hitRow(hit) {
  const m = state.mods;
  const key = `${hit.source}:${hit.id}`;
  const have = m.kind !== "modpack" && m.installed.some((x) => x.source === hit.source && x.project === hit.id);
  const busy = m.installing.has(key);
  const shot = (m.kind === "resourcepack" || m.kind === "shader") && hit.preview;
  return h("article", { class: shot ? "hit is-link has-shot" : "hit is-link", onclick: (ev) => { if (!ev.target.closest("button")) openProject(hit); } },
    shot ? h("img", { class: "hit-shot", src: hit.preview, alt: "", loading: "lazy", onerror: (ev) => ev.target.replaceWith(thumb(hit.icon, hit.title)) }) : thumb(hit.icon, hit.title),
    h("div", { class: "hit-body" },
      h("h3", {},
        h("button", { class: "linkish", title: "More about it", onclick: () => openProject(hit) }, hit.title),
        hit.author ? h("span", { class: "by" }, `  by ${hit.author}`) : null),
      h("p", {}, hit.description),
      (hit.categories?.length || hit.updated)
        ? h("div", { class: "hit-meta" },
            hit.categories?.length ? h("span", { class: "cat" }, hit.categories.map(label).join("  ·  ")) : null,
            hit.updated ? h("span", {}, since(hit.updated)) : null)
        : null),
    h("div", { class: "hit-side" },
      h("span", { class: "dl", title: `${hit.downloads.toLocaleString()} downloads` }, icon("download", "i-sm"), compact.format(hit.downloads)),
      have ? h("span", { class: "ok" }, icon("check", "i-sm"), "Installed")
        : h("button", { class: "btn btn-line btn-sm", disabled: busy, onclick: () => (m.kind === "modpack" ? installPack(hit) : installHit(hit)) }, busy ? "Installing" : "Install")));
}

// ---------------------------------------------------------------- a project's page

// A mod's description is Markdown with HTML mixed in (Modrinth) or HTML (CurseForge). It is turned into HTML text,
// parsed into an inert document, and copied into the page one element at a time, keeping only harmless tags,
// https links (opened in the browser) and https images. Nothing from a description can run.
const KEEP_TAGS = new Set(["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "strong", "b", "em", "i", "u", "s",
  "del", "code", "pre", "blockquote", "a", "img", "table", "thead", "tbody", "tr", "th", "td", "details", "summary", "div", "span",
  "center", "sup", "sub", "kbd", "mark", "figure", "figcaption"]);
const DROP_TAGS = new Set(["script", "style", "iframe", "object", "embed", "form", "input", "button", "textarea", "select", "link",
  "meta", "svg", "math", "template", "noscript", "frame", "frameset", "audio", "video", "source", "canvas", "base"]);

function safeHtml(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const out = document.createDocumentFragment();
  const copy = (from, into) => {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE) {
        into.append(n.textContent);
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = n.tagName.toLowerCase();
      if (DROP_TAGS.has(tag)) continue;
      if (!KEEP_TAGS.has(tag)) {
        copy(n, into); // an unknown wrapper: keep what's inside it
        continue;
      }
      const el = document.createElement(tag === "center" ? "div" : tag);
      if (tag === "center" || (n.getAttribute("align") || "").toLowerCase() === "center") el.className = "md-center";
      if (tag === "a") {
        const href = (n.getAttribute("href") || "").trim();
        if (/^https:\/\//i.test(href)) {
          el.dataset.url = href;
          el.title = href;
          el.tabIndex = 0;
        }
      }
      if (tag === "img") {
        const src = (n.getAttribute("src") || "").trim();
        if (!/^https:\/\//i.test(src)) continue;
        el.src = src;
        el.alt = n.getAttribute("alt") || "";
        el.loading = "lazy";
        el.decoding = "async";
        el.referrerPolicy = "no-referrer";
        const w = n.getAttribute("width");
        if (w && /^\d{1,4}$/.test(w)) el.style.width = `${w}px`;
      }
      if ((tag === "td" || tag === "th") && /^\d{1,2}$/.test(n.getAttribute("colspan") || "")) el.colSpan = Number(n.getAttribute("colspan"));
      if (tag === "details" && n.hasAttribute("open")) el.open = true;
      into.append(el);
      copy(n, el);
    }
  };
  copy(doc.body, out);
  return out;
}

// Enough Markdown for mod pages: headings, lists, quotes, code, tables, rules, links, images, emphasis. HTML in the
// text is left for safeHtml() to clean.
function markdown(src) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) => {
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(esc(c)) - 1}\u0000`);
    s = s
      .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, alt, url) => `<img alt="${esc(alt)}" src="${url}">`)
      .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, "$1<em>$2</em>")
      .replace(/(^|[\s(>])_([^_\n]+)_(?=$|[\s).,;:!?<])/g, "$1<em>$2</em>")
      .replace(/~~([^~]+)~~/g, "<del>$1</del>")
      .replace(/(^|[\s(])(https:\/\/[^\s<)"]*[^\s<)".,;:!?'])/g, '$1<a href="$2">$2</a>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
  };
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const listItem = /^\s*([-*+]|\d+[.)])\s+/;
  const blockStart = (l) => /^\s*(#{1,6}\s|```|>|<|\|)/.test(l) || listItem.test(l);
  let html = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^\s*```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      html += `<pre><code>${esc(code.join("\n"))}</code></pre>`;
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) { html += `<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`; i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { html += "<hr>"; i++; continue; }
    if (/^\s*>/.test(line)) {
      const inner = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) inner.push(lines[i].replace(/^\s*>\s?/, ""));
      html += `<blockquote>${markdown(inner.join("\n"))}</blockquote>`;
      continue;
    }
    if (listItem.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      for (; i < lines.length && (listItem.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length)); i++) {
        if (listItem.test(lines[i])) items.push(lines[i].replace(listItem, ""));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
      }
      html += `<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`;
      continue;
    }
    if (/^\s*\|/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || "")) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      html += `<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
      continue;
    }
    if (/^\s*</.test(line)) {
      const block = [];
      for (; i < lines.length && lines[i].trim(); i++) block.push(lines[i]);
      html += inline(block.join("\n"));
      continue;
    }
    const para = [];
    for (; i < lines.length && lines[i].trim() && (!para.length || !blockStart(lines[i])); i++) para.push(lines[i]);
    html += `<p>${para.map((l, n) => inline(l.trim()) + (n < para.length - 1 ? (/\s{2,}$/.test(l) ? "<br>" : " ") : "")).join("")}</p>`;
  }
  return html;
}

const SIDE = { required: "Needed", optional: "Optional", unsupported: "Not needed" };

async function openProject(hit) {
  const dialog = $("#dlg-mod");
  const page = $("#mod-page");
  $("#mod-lightbox").hidden = true;
  page.replaceChildren(h("div", { class: "mod-loading" }, h("span", { class: "spinner", "aria-hidden": "true" }), " Loading"));
  if (!dialog.open) dialog.showModal();
  let d;
  try {
    d = await invoke("project_details", { source: hit.source, id: hit.id });
  } catch (err) {
    page.replaceChildren(h("div", { class: "mod-loading" }, empty(String(err), "Close", () => dialog.close())));
    return;
  }
  const m = state.mods;
  const key = `${hit.source}:${hit.id}`;
  const pack = m.kind === "modpack";
  const have = !pack && m.installed.some((x) => x.source === hit.source && x.project === hit.id);
  const busy = m.installing.has(key);
  const install = have ? h("span", { class: "ok" }, icon("check", "i-sm"), "Installed")
    : h("button", { class: "btn btn-gold", disabled: busy || !!blocked(), onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        ev.currentTarget.textContent = "Installing";
        await (pack ? installPack(hit) : installHit(hit));
        if ($("#dlg-mod").open) openProject(hit);
      } }, icon("download"), busy ? "Installing" : pack ? "Install as instance" : `Install to ${modsInstance()?.name || "instance"}`);
  const stats = [
    h("span", { title: `${d.downloads.toLocaleString()} downloads` }, icon("download"), `${compact.format(d.downloads)} downloads`),
    d.follows ? h("span", {}, `${compact.format(d.follows)} ${d.source === "curseforge" ? "likes" : "followers"}`) : null,
    d.updated ? h("span", {}, since(d.updated)) : null,
    d.license ? h("span", {}, d.license) : null,
  ];
  const body = h("div", { class: "md" });
  body.append(safeHtml(d.markdown ? markdown(d.body) : d.body));
  const tags = [
    ...d.categories.map((c) => h("span", {}, label(c))),
    d.client && d.client !== "unknown" ? h("span", { class: "side" }, `Client: ${SIDE[d.client] || d.client}`) : null,
    d.server && d.server !== "unknown" ? h("span", { class: "side" }, `Server: ${SIDE[d.server] || d.server}`) : null,
  ].filter(Boolean);
  page.replaceChildren(
    h("header", { class: "mod-head" },
      thumb(d.icon || hit.icon, d.title),
      h("div", {},
        h("h2", { id: "mod-title" }, d.title),
        d.authors ? h("span", { class: "by" }, `by ${d.authors}`) : null,
        h("div", { class: "mod-stats" }, ...stats)),
      h("div", { class: "mod-actions" },
        install,
        !pack && modsInstance() ? h("button", { class: "btn btn-line", type: "button", title: "Every version, with the one that suits this instance marked", onclick: () => {
          const mine = m.installed.find((x) => x.source === hit.source && x.project === hit.id);
          $("#dlg-mod").close();
          openVersions(modsInstance(), { source: hit.source, project: hit.id, kind: m.kind, title: d.title, icon: d.icon || hit.icon, version: mine?.version || "" }, false);
        } }, icon("history"), "Versions") : null,
        d.url ? h("button", { class: "btn btn-line", "data-url": d.url, title: d.url }, SOURCE[d.source]) : null,
        h("button", { class: "tool", type: "button", "data-close": "", "aria-label": "Close" }, icon("close")))),
    h("div", { class: "mod-scroll" },
      h("p", { class: "mod-summary" }, d.summary),
      tags.length ? h("div", { class: "mod-tags" }, ...tags) : null,
      d.gallery.length ? h("div", { class: "gallery" }, ...d.gallery.map((g) =>
        h("button", { type: "button", title: g.title || "Screenshot", onclick: () => {
          const box = $("#mod-lightbox");
          $("img", box).src = g.full || g.url;
          box.hidden = false;
        } }, h("img", { src: g.url, alt: g.title || "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" })))) : null,
      d.links.length ? h("div", { class: "mod-links" }, ...d.links.map((l) => h("button", { class: "btn btn-line btn-sm", "data-url": l.url, title: l.url }, l.label))) : null,
      body));
}

async function installHit(hit) {
  const m = state.mods;
  const inst = modsInstance();
  const key = `${hit.source}:${hit.id}`;
  if (!inst) return;
  m.installing.add(key);
  renderResults();
  try {
    const files = await invoke("install_mod", { instance: inst.id, source: hit.source, project: hit.id, kind: m.kind, title: hit.title, icon: hit.icon });
    // What the mod itself says it needs, beyond what Modrinth lists.
    const more = await invoke("fix_dependencies", { instance: inst.id }).catch(() => null);
    if (more?.added?.length) files.push(...more.added);
    const extra = files.length - 1;
    toast(extra > 0 ? `Installed ${hit.title} and ${extra} mod${extra === 1 ? "" : "s"} it needs.` : `Installed ${hit.title}.`, "good");
    await loadInstalled();
  } catch (err) {
    fail(err);
  }
  m.installing.delete(key);
  if (m.tab === "browse") renderResults();
}

async function installPack(hit) {
  const m = state.mods;
  const key = `${hit.source}:${hit.id}`;
  m.installing.add(key);
  renderResults();
  try {
    const result = await invoke("install_modpack", { source: hit.source, project: hit.id, title: hit.title });
    state.selected = result.instance.id;
    remember("selected", result.instance.id);
    await refresh();
    toast(`${hit.title} is ready as its own instance.`, "good", { label: "Go to Play", run: () => show("play") });
    const n = result.skipped.length;
    if (n) {
      const some = result.skipped.slice(0, 3).join(", ");
      toast(`${n} file${n === 1 ? "" : "s"} can only be downloaded from CurseForge's website: ${some}${n > 3 ? " and more" : ""}.`, "bad");
    }
  } catch (err) {
    fail(err);
  }
  m.installing.delete(key);
  if (m.tab === "browse") renderResults();
}

async function loadInstalled() {
  const inst = modsInstance();
  state.mods.installed = inst ? await invoke("list_mods", { instance: inst.id }).catch(() => []) : [];
  const n = state.mods.installed.length;
  $("#installed-count").textContent = n ? String(n) : "";
}

function instBar() {
  const m = state.mods;
  const inst = modsInstance();
  const show = m.tab === "installed" && m.kind !== "modpack" && !!inst;
  $("#inst-bar").hidden = !show;
  if (!show) return;
  const mine = m.installed.filter((x) => x.kind === m.kind);
  const ups = mine.filter((x) => m.updates.has(x.file));
  const count = (n) => (n ? String(n) : "");
  $("#n-all").textContent = count(mine.length);
  $("#n-on").textContent = count(mine.filter((x) => x.enabled).length);
  $("#n-off").textContent = count(mine.filter((x) => !x.enabled).length);
  $("#n-updates").textContent = count(ups.length);
  const checked = m.updatesFor === inst.id;
  $("#inst-status").textContent = m.checking ? "Checking Modrinth for newer versions"
    : m.checkError && checked ? "Couldn't check for updates just now."
    : !checked ? ""
    : ups.length ? `${ups.length} ${ups.length === 1 ? "update" : "updates"} for ${inst.version}`
    : mine.length ? "Everything is up to date." : "";
  const button = $("#inst-check");
  const busy = m.updating.size > 0;
  if (ups.length) {
    button.className = "btn btn-gold";
    button.replaceChildren(icon("download"), busy ? "Updating" : `Update all ${ups.length}`);
    button.disabled = busy || inst.running;
    button.title = inst.running ? "Close Minecraft to update" : "";
    button.onclick = () => reviewUpdates(ups);
  } else {
    button.className = "btn btn-line";
    button.replaceChildren(m.checking ? "Checking" : "Check for updates");
    button.disabled = m.checking || !mine.length;
    button.title = "";
    button.onclick = () => checkModUpdates(true);
  }
}

function renderInstalled() {
  const m = state.mods;
  const box = $("#mods-results");
  $("#mods-more").hidden = true;
  instBar();
  if (m.kind === "modpack") {
    return box.replaceChildren(empty("A modpack installs as its own instance, so you'll find it on the Play page.", "Go to Play", () => show("play")));
  }
  if (!modsInstance()) return box.replaceChildren(empty("Make an instance first, then add mods to it.", "New instance", openNew));
  const q = m.query.trim().toLowerCase();
  const mine = m.installed.filter((x) => x.kind === m.kind);
  const list = mine.filter((x) =>
    (!q || `${x.title} ${x.description} ${x.authors} ${x.file}`.toLowerCase().includes(q)) &&
    (m.filter === "all" || (m.filter === "on" && x.enabled) || (m.filter === "off" && !x.enabled) || (m.filter === "updates" && m.updates.has(x.file))));
  if (!list.length) {
    const why = !mine.length ? `No ${KIND[m.kind]} in this instance yet.`
      : q ? "Nothing installed matches."
      : m.filter === "updates" ? (m.checking ? "Checking for updates." : "No updates. Everything is on its newest version.")
      : m.filter === "off" ? "Nothing is switched off." : "Nothing is switched on.";
    return box.replaceChildren(empty(why, !mine.length ? "Browse" : null, () => document.querySelector("[data-tab=browse]").click()));
  }
  box.replaceChildren(h("div", { class: "ilist" }, ...list.map(installedRow)));
}

function installedRow(x) {
  const m = state.mods;
  const inst = modsInstance();
  const next = m.updates.get(x.file);
  const busy = m.updating.has(x.file);
  const known = (x.source === "modrinth" || x.source === "curseforge") && x.project;
  const sub = [x.description, x.authors ? `by ${x.authors}` : ""].filter(Boolean).join("  ·  ");
  return h("div", { class: x.enabled ? "irow" : "irow is-off", title: x.file },
    thumb(x.icon, x.title, "thumb-sm"),
    h("div", { class: "irow-main" },
      h("div", { class: "irow-title" },
        known
          ? h("button", { class: "linkish", title: "More about it", onclick: () => openProject({ source: x.source, id: x.project, title: x.title, icon: x.icon }) }, x.title)
          : h("span", {}, x.title),
        x.version ? h("span", { class: "ver" }, x.version) : null,
        next?.big ? h("span", { class: "tag" }, "Big update") : null),
      sub ? h("div", { class: "irow-sub" }, sub) : null,
      next ? notes(`What's new in ${next.version}`, next.changelog) : null),
    h("div", { class: "irow-side" },
      next ? h("button", {
        class: "btn btn-sm btn-update", disabled: busy || inst?.running,
        title: inst?.running ? "Close Minecraft to update" : `Update to ${next.version}`, onclick: () => updateMods([x.file]),
      }, icon("download", "i-sm"), busy ? "Updating" : "Update") : null,
      known && inst ? h("button", { class: "tool", type: "button", title: "Pick a version", "aria-label": `Pick a version of ${x.title}`, onclick: () => openVersions(inst, x, false) }, icon("history")) : null,
      x.kind === "mod"
        ? h("label", { class: "switch", title: x.enabled ? "On" : "Off" },
            h("input", { type: "checkbox", checked: x.enabled, "aria-label": `${x.title} on`, onchange: () => toggleMod(x) }), h("span"))
        : null,
      h("button", { class: "tool tool-bad", title: "Remove", "aria-label": `Remove ${x.title}`, onclick: () => removeMod(x) }, icon("trash"))));
}

// Asks Modrinth about every installed file by its fingerprint: files it knows get their proper name and page, and
// files with a newer version for this instance's Minecraft and loader are marked. Runs on its own when Installed
// opens, once per instance.
async function checkModUpdates(manual) {
  const m = state.mods;
  const inst = modsInstance();
  if (!inst || m.checking) return;
  m.checking = true;
  m.checkError = "";
  instBar();
  try {
    const list = await invoke("check_updates", { instance: inst.id });
    if (m.instance === inst.id) {
      m.updates = new Map(list.map((u) => [u.file, u]));
      await loadInstalled();
      if (manual && !list.length) toast("Everything is up to date.");
    }
  } catch (err) {
    m.checkError = String(err);
    if (manual) fail(err);
  } finally {
    m.checking = false;
    if (m.instance === inst.id) m.updatesFor = inst.id;
  }
  if (m.tab === "installed" && state.view === "mods") renderInstalled();
}

async function updateMods(files) {
  const m = state.mods;
  const inst = modsInstance();
  if (!inst || !files.length) return;
  if (inst.running) return toast("Close Minecraft first: its mods are in use while it runs.", "bad");
  for (const f of files) m.updating.add(f);
  renderInstalled();
  try {
    const n = await invoke("update_mods", { instance: inst.id, files });
    toast(n === 1 ? "Updated 1 file to its newest version." : `Updated ${n} files to their newest versions.`, "good");
  } catch (err) {
    fail(err);
  }
  m.updating.clear();
  m.updatesFor = "";
  await loadInstalled();
  await checkModUpdates(false);
}

async function toggleMod(x) {
  try {
    await invoke("toggle_mod", { instance: state.mods.instance, kind: x.kind, file: x.file });
  } catch (err) {
    fail(err);
  }
  await loadInstalled();
  renderInstalled();
}

async function removeMod(x) {
  if (!(await ask(`Remove ${x.title}?`, "The file is deleted from this instance. You can install it again any time.", "Remove"))) return;
  try {
    await invoke("remove_mod", { instance: state.mods.instance, kind: x.kind, file: x.file });
    toast(`Removed ${x.title}.`);
  } catch (err) {
    fail(err);
  }
  await loadInstalled();
  renderInstalled();
}

// ---------------------------------------------------------------- accounts (the menu on the account button)

async function loadAccounts() {
  try {
    state.accounts = await invoke("list_accounts");
  } catch (err) {
    fail(err);
  }
  renderWho();
  renderAcctMenu();
}

function openAcctMenu() {
  renderAcctMenu();
  $("#acct-menu").hidden = false;
  $("#who").setAttribute("aria-expanded", "true");
}

function closeAcctMenu() {
  $("#acct-menu").hidden = true;
  $("#who").setAttribute("aria-expanded", "false");
}

function renderAcctMenu() {
  const rows = state.accounts.map((a) => h("div", { class: a.selected ? "acct-row is-selected" : "acct-row", role: "menuitem" },
    h("button", { class: "acct-pick", type: "button", onclick: () => (a.selected ? null : useAccount(a.uuid)) },
      a.selected && state.face ? h("img", { class: "face", src: state.face, alt: "" }) : h("span", { class: "ring ring-sm", "aria-hidden": "true" }, a.name.charAt(0).toUpperCase()),
      h("span", { class: "acct-name" }, h("strong", {}, a.name), h("small", {}, a.selected ? "Plays when you press Play" : "Switch to this account"))),
    a.selected ? h("span", { class: "ok" }, icon("check", "i-sm")) : null,
    h("button", { class: "tool tool-bad", type: "button", title: "Sign out", "aria-label": `Sign out ${a.name}`, onclick: () => signOut(a) }, icon("close"))));
  const signedIn = state.accounts.some((a) => a.selected);
  $("#acct-menu").replaceChildren(...[
    ...(rows.length ? rows : [h("p", { class: "acct-none" }, "No account yet. Minecraft needs the Microsoft account that owns Java Edition.")]),
    h("div", { class: "menu-line" }),
    signedIn ? h("button", { class: "menu-item", type: "button", role: "menuitem", onclick: openSkin }, icon("user"), "Change skin") : null,
    h("button", { class: "menu-item", type: "button", role: "menuitem", onclick: () => { closeAcctMenu(); addAccount(); } }, icon("plus"), "Add account"),
  ].filter(Boolean));
}

async function useAccount(uuid) {
  try {
    state.accounts = await invoke("select_account", { uuid });
  } catch (err) {
    fail(err);
  }
  state.face = "";
  renderWho();
  renderAcctMenu();
  loadFace();
  if (state.view === "skins") enterSkins();
}

async function signOut(a) {
  closeAcctMenu();
  if (!(await ask(`Sign out ${a.name}?`, "The launcher forgets this account. You can add it again any time.", "Sign out"))) return;
  try {
    state.accounts = await invoke("remove_account", { uuid: a.uuid });
  } catch (err) {
    fail(err);
  }
  state.face = "";
  renderWho();
  loadFace();
  if (state.view === "skins") enterSkins();
}

/** The selected account's face, cut from its skin, for the account button. Quietly skipped when offline. */
async function loadFace() {
  if (!state.accounts.some((a) => a.selected)) return;
  try {
    const p = await invoke("get_profile");
    state.face = p.skin ? await faceOf(p.skin) : "";
    renderWho();
  } catch {
    // no face: the initial stays
  }
}

async function addAccount() {
  let code;
  try {
    code = await invoke("login_start");
  } catch (err) {
    return fail(err);
  }
  const dialog = $("#dlg-login");
  dialog.classList.remove("is-error");
  $("#login-code").textContent = code.user_code;
  $("#login-state").textContent = "Waiting for you to sign in";
  $("#login-open").onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.user_code);
    } catch {
      // The code is on screen to type in by hand.
    }
    invoke("open_url", { url: code.verification_uri }).catch(fail);
  };
  dialog.showModal();
  try {
    state.accounts = await invoke("login_poll", { deviceCode: code.device_code, interval: code.interval, expiresIn: code.expires_in });
    dialog.close();
    const who = state.accounts.find((a) => a.selected);
    toast(who ? `Signed in as ${who.name}.` : "Signed in.", "good");
    renderWho();
    renderAcctMenu();
    loadFace();
    if (state.view === "skins") enterSkins();
  } catch (err) {
    if (String(err) === "cancelled") return;
    dialog.classList.add("is-error");
    $("#login-state").textContent = String(err);
  }
}

function renderWho() {
  const a = state.accounts.find((x) => x.selected);
  $("#who").replaceChildren(
    a && state.face ? h("img", { class: "face", src: state.face, alt: "" }) : h("div", { class: "ring ring-sm", "aria-hidden": "true" }, a ? a.name.charAt(0).toUpperCase() : "?"),
    h("div", { class: "who-text" }, h("strong", {}, a ? a.name : "Not signed in"), h("span", {}, a ? "Microsoft account" : "Add an account")),
  );
}

// ---------------------------------------------------------------- settings

let saveTimer;

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  // The slider stops 2 GB short of this computer's memory, so the system always keeps some.
  if (state.ram) {
    $("#s-mem").max = String(Math.min(32768, Math.max(2048, Math.floor((state.ram - 2048) / 512) * 512)));
    $("#s-mem-ram").textContent = ` This PC has ${Math.round(state.ram / 1024)} GB.`;
  }
  $("#s-mem").value = s.memory_mb;
  $("#s-gc").checked = s.tuned_gc;
  $("#s-min").checked = s.minimize_on_launch;
  $("#s-tray").checked = s.tray;
  $("#s-check").checked = s.preflight;
  $("#s-gpu").checked = s.fast_gpu;
  $("#s-jei").checked = s.quiet_jei;
  $("#s-client").checked = s.client_everywhere;
  $("#s-prefetch").checked = s.prefetch;
  $("#s-discord").checked = s.discord_status;
  $("#s-friends").checked = s.friends_presence;
  renderBgPicker();
  $("#s-console").checked = remember("console") !== "off";
  $("#s-intro").checked = remember("intro") !== "off";
  $("#s-java").value = s.java_path;
  $("#s-jvm").value = s.jvm_args;
  memLabel();
  renderStorage();
}

function memLabel() {
  const mb = Number($("#s-mem").value);
  $("#s-mem-out").textContent = `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
}

function saveSettings() {
  const s = state.settings;
  if (!s) return;
  Object.assign(s, {
    memory_mb: Number($("#s-mem").value),
    tuned_gc: $("#s-gc").checked,
    minimize_on_launch: $("#s-min").checked,
    tray: $("#s-tray").checked,
    preflight: $("#s-check").checked,
    fast_gpu: $("#s-gpu").checked,
    quiet_jei: $("#s-jei").checked,
    client_everywhere: $("#s-client").checked,
    prefetch: $("#s-prefetch").checked,
    discord_status: $("#s-discord").checked,
    friends_presence: $("#s-friends").checked,
    java_path: $("#s-java").value.trim(),
    jvm_args: $("#s-jvm").value.trim(),
  });
  memLabel();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await invoke("save_settings", { settings: s });
      const saved = $("#saved");
      saved.textContent = "Saved";
      clearTimeout(saved.timer);
      saved.timer = setTimeout(() => (saved.textContent = ""), 1600);
    } catch (err) {
      fail(err);
    }
  }, 400);
}

// ---------------------------------------------------------------- jump back in

// The selected instance's newest worlds and its servers (with live player counts), one click from playing them.
const jump = { id: "", data: null, pings: new Map() };

/** Straight into a world needs Minecraft 1.20 or newer (Quick Play); servers work on any version. */
function quickWorlds(version) {
  if (/^[a-z]/i.test(version)) return false;
  const m = /^1\.(\d+)/.exec(version);
  return !m || Number(m[1]) >= 20;
}

function loadJump(force) {
  const inst = current();
  if (!inst || inst.dev) {
    jump.id = "";
    jump.data = null;
    return renderJump();
  }
  if (!force && jump.id === inst.id) return renderJump();
  const id = (jump.id = inst.id);
  if (!force) jump.data = null;
  renderJump();
  invoke("recents", { instance: id }).then((data) => {
    if (jump.id !== id) return;
    jump.data = data;
    renderJump();
    for (const s of data.servers.slice(0, 4)) {
      invoke("ping_server", { address: s.address })
        .then((st) => jump.pings.set(s.address, st))
        .catch((err) => jump.pings.set(s.address, { error: String(err) }))
        .finally(() => { if (jump.id === id) renderJump(); });
    }
  }).catch(() => {});
}

function renderJump() {
  const box = $("#jump");
  const inst = current();
  const d = jump.data;
  const worlds = d && inst && quickWorlds(inst.version) ? d.worlds.slice(0, 4) : [];
  const servers = d ? d.servers.slice(0, 4) : [];
  if (!inst || (!worlds.length && !servers.length)) {
    box.hidden = true;
    return box.replaceChildren();
  }
  box.hidden = false;
  const off = inst.running || (state.busy.has(inst.id) && !state.prefetching.has(inst.id));
  const pic = (src) => (src ? h("img", { class: "jt-pic", src, alt: "" }) : h("span", { class: "jt-pic jt-blank" }, icon("globe")));
  const tile = (picture, title, line, label, go, live) => h("button", { class: "jump-tile", type: "button", disabled: off, title: label, "aria-label": label, onclick: go },
    picture,
    h("span", { class: "jt-text" }, h("strong", {}, title), h("small", {}, live ? h("span", { class: "jt-live", "aria-hidden": "true" }) : null, line)),
    h("span", { class: "jt-go", "aria-hidden": "true" }, icon("play")));
  box.replaceChildren(
    h("div", { class: "shelf-head" }, h("h2", { class: "h3" }, "Jump back in")),
    h("div", { class: "jump-row" },
      ...worlds.map((w) => tile(pic(w.icon), w.id, w.modified ? `Played ${whenAgo(w.modified)}` : "World", `Play ${w.id}`, () => play(inst.id, { world: w.id }))),
      ...servers.map((s) => {
        const p = jump.pings.get(s.address);
        const line = !p ? "Checking" : p.error ? "Offline right now" : `${p.online.toLocaleString()} online · ${p.ms} ms`;
        return tile(pic(s.icon), s.name, line, `Join ${s.name}`, () => play(inst.id, { server: s.address }), p && !p.error);
      })));
}

// ---------------------------------------------------------------- friends

const fr = { data: null, error: "", at: 0, busy: false, who: "" };
const signedInAs = () => state.accounts?.find((a) => a.selected)?.uuid || "";

async function loadFriends(force) {
  const who = signedInAs();
  if (!who) {
    Object.assign(fr, { data: null, error: "", who: "" });
    return renderFriends();
  }
  if (fr.who !== who) Object.assign(fr, { data: null, error: "", at: 0, who });
  if (fr.busy || (!force && Date.now() - fr.at < 30_000)) return renderFriends();
  fr.busy = true;
  renderFriends();
  try {
    const data = await invoke("friends_get");
    if (fr.who === who) Object.assign(fr, { data, error: "" });
  } catch (err) {
    if (fr.who === who) fr.error = String(err);
  }
  fr.busy = false;
  fr.at = Date.now();
  renderFriends();
  if ($("#dlg-friends").open) renderFriendsDialog();
}

/** "Fabric 1.21.11", the way friends' versions are written. */
const versionLabel = (i) => `${i.loader === "vanilla" ? "Minecraft" : LOADER[i.loader]} ${i.version}`;

function joinFriend(f) {
  const inst = state.instances.find((i) => !i.dev && versionLabel(i) === f.version && !i.running) || current();
  if (!inst) return openNew();
  if (inst.running) return toast(`${inst.name} is already running.`);
  play(inst.id, { server: f.server });
}

const initial = (name) => h("span", { class: "fr-dot", "aria-hidden": "true" }, (name || "?").slice(0, 1).toUpperCase());

function renderFriends() {
  const box = $("#friends");
  // Signed out, or the service can't be reached: no box on Home (the Friends dialog still says why).
  if (!signedInAs() || (!fr.data && fr.error)) {
    box.hidden = true;
    return box.replaceChildren();
  }
  box.hidden = false;
  const d = fr.data;
  const online = d ? d.friends.filter((f) => f.online) : [];
  const asks = d ? d.incoming.length : 0;
  let body;
  if (!d) body = h("p", { class: "fr-note" }, fr.error || "Looking for your friends");
  else if (!d.friends.length) body = h("p", { class: "fr-note" }, "Add friends who play with Anti Horizon to see when they're on, and where.");
  else if (!online.length) body = h("p", { class: "fr-note" }, d.friends.length === 1 ? "Your friend isn't playing right now." : `None of your ${d.friends.length} friends are playing right now.`);
  else {
    body = h("div", { class: "fr-row" }, ...online.slice(0, 6).map((f) => h("div", { class: "fr-card" },
      initial(f.name),
      h("span", { class: "fr-text" }, h("strong", {}, f.name || "A friend"), h("small", {}, [f.version, f.server ? `on ${f.server}` : "in a world or a menu"].filter(Boolean).join(" · "))),
      f.server ? h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => joinFriend(f) }, "Join") : null)));
  }
  // A party in progress, or invites to one, sit above the friends who are playing.
  const pd = party.data;
  const together = pd?.party ? h("div", { class: "fr-card party-card" },
    h("span", { class: "fr-text" }, h("strong", {}, pd.party.label || "Your party"),
      h("small", {}, `${pd.party.members.filter((x) => x.joined).length} in it${pd.party.server ? ` · ${pd.party.server}` : ""}`)),
    h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: openParty }, "Open"))
    : pd?.invites?.length ? h("div", { class: "fr-card party-card" },
      h("span", { class: "fr-text" }, h("strong", {}, `${pd.invites[0].leaderName || "A friend"} invited you to a party`),
        h("small", {}, [pd.invites[0].label, pd.invites[0].server].filter(Boolean).join(" · ") || "Play together")),
      h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: openParty }, "See it")) : null;
  box.replaceChildren(
    h("div", { class: "shelf-head" }, h("h2", { class: "h3" }, "Friends"),
      d && d.friends.length ? h("span", { class: "count" }, `${online.length} playing`) : null,
      h("span", { class: "shelf-acts" },
        d && d.friends.length ? h("button", { class: "btn-text", type: "button", onclick: openParty }, "Party") : null,
        h("button", { class: "btn-text", type: "button", onclick: openFriends }, asks ? `Requests (${asks})` : "Add friends"))),
    together,
    body);
}

function openFriends() {
  $("#fr-error").textContent = "";
  renderFriendsDialog();
  $("#dlg-friends").showModal();
  loadFriends(true);
}

function renderFriendsDialog() {
  const d = fr.data || { friends: [], incoming: [], outgoing: [] };
  const act = (label, run, gold) => h("button", { class: `btn btn-sm ${gold ? "btn-gold" : "btn-line"}`, type: "button", onclick: run }, label);
  const row = (p, note, ...actions) => h("div", { class: "fr-line" }, initial(p.name),
    h("span", { class: "fr-text" }, h("strong", {}, p.name || "A player"), note ? h("small", {}, note) : null), ...actions);
  const part = (title, rows) => (rows.length ? [h("p", { class: "fr-sec" }, title), ...rows] : []);
  const removing = (p) => async () => {
    if (await ask(`Remove ${p.name || "this friend"}?`, "You stop seeing each other's games. Either of you can add the other again.", "Remove")) {
      friendDo("friend_remove", { uuid: p.uuid });
    }
  };
  $("#fr-lists").replaceChildren(
    ...part("Want to be friends", d.incoming.map((p) => row(p, "", act("Accept", () => friendDo("friend_add", { name: p.uuid }), true), act("Decline", () => friendDo("friend_remove", { uuid: p.uuid }))))),
    ...part("Friends", d.friends.map((p) => row(p, p.online ? [p.version, p.server && `on ${p.server}`].filter(Boolean).join(" · ") || "Playing" : "Offline", act("Remove", removing(p))))),
    ...part("Asked", d.outgoing.map((p) => row(p, "Waiting for them to add you back", act("Cancel", () => friendDo("friend_remove", { uuid: p.uuid }))))),
    d.incoming.length || d.friends.length || d.outgoing.length ? null : h("p", { class: "fr-note" }, fr.busy ? "Loading" : fr.error || "No friends yet."));
}

async function friendDo(cmd, args) {
  $("#fr-error").textContent = "";
  try {
    fr.data = await invoke(cmd, args);
    fr.at = Date.now();
    return true;
  } catch (err) {
    $("#fr-error").textContent = String(err);
    return false;
  } finally {
    renderFriendsDialog();
    renderFriends();
  }
}

// ---------------------------------------------------------------- panels

/** Fills one of the panel dialogs: a small gold line, a title, the body, and the buttons along the bottom. */
function panel(id, eyebrow, title, body, foot, owner) {
  const dlg = $(`#${id}`);
  dlg.dataset.owner = owner || "";
  $(".panel-eyebrow", dlg).textContent = eyebrow || "";
  $(".panel-title", dlg).textContent = title;
  $(".panel-body", dlg).replaceChildren(...[body].flat().filter(Boolean));
  const buttons = [foot].flat().filter(Boolean);
  $(".panel-foot", dlg).replaceChildren(...buttons);
  $(".panel-foot", dlg).hidden = !buttons.length;
  if (!dlg.open) dlg.showModal();
  return dlg;
}

const gbOf = (mb) => `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const waitLine = (text) => h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { role: "status" }, text));

const pickable = (x) => !!x && (x.source === "modrinth" || x.source === "curseforge") && !!x.project;

// ---------------------------------------------------------------- check before Play

// Before a game starts, the launcher reads the mods the way the loader will. What would stop the game, or make it
// run badly, comes up here with a fix for each; the player can also play anyway.
function checkBeforePlay(inst, first, mods) {
  return new Promise((resolve) => {
    const dlg = $("#dlg-panel");
    let answered = false;
    const done = (go) => {
      if (answered) return;
      answered = true;
      if (dlg.open) dlg.close();
      resolve(go);
    };
    dlg.addEventListener("close", () => done(false), { once: true });
    const known = new Map(mods.map((x) => [x.file.replace(/\.disabled$/, ""), x]));
    const draw = (report) => {
      if (answered) return;
      const problems = report.problems;
      const stops = problems.filter((p) => p.level === "stop").length;
      const fix = async (run) => {
        try {
          await run();
        } catch (err) {
          return fail(err);
        }
        let next = { problems: [] };
        try {
          next = await invoke("preflight", { instance: inst.id });
        } catch {
          // couldn't read the mods again: what was fixed is fixed
        }
        draw(next);
      };
      const act = (label, run) => h("button", { class: "btn btn-sm btn-line", type: "button", onclick: run }, label);
      const rows = problems.map((p) => {
        const acts = p.off.map((m) => act(`Switch off ${m.name}`, () => fix(() => invoke("toggle_mod", { instance: inst.id, kind: "mod", file: m.file }))));
        const mod = p.pick ? known.get(p.pick.file) : null;
        if (pickable(mod)) acts.unshift(act("Pick a version that fits", () => { done(false); openVersions(inst, mod, false); }));
        if (p.memory_mb) acts.unshift(act(`Give it ${gbOf(p.memory_mb)}`, () => fix(() => invoke("set_instance_memory", { instance: inst.id, memoryMb: p.memory_mb }))));
        if (p.settings) acts.push(act("Open Settings", () => { done(false); show("settings"); }));
        return h("div", { class: "check" },
          h("div", { class: "check-head" },
            h("span", { class: p.level === "stop" ? "tag tag-coral" : "tag" }, p.level === "stop" ? "Stops the game" : "Worth a look"),
            h("strong", {}, p.title)),
          h("p", { class: "check-detail" }, p.detail),
          acts.length ? h("div", { class: "check-acts" }, ...acts) : null);
      });
      panel("dlg-panel", `Before ${inst.name} starts`,
        !problems.length ? "All fixed" : stops ? "This won't start yet" : "One thing to look at",
        [h("p", { class: "lede" }, !problems.length ? "Nothing left that would stop the game."
          : stops ? "Minecraft would stop while loading. Each one has a fix; you can also play anyway."
          : "Minecraft starts, but this may cause trouble."),
         problems.length ? h("div", { class: "checks" }, ...rows) : null,
         h("p", { class: "opt-note" }, "This check can be switched off in Settings.")],
        [h("button", { class: "btn btn-line", type: "button", onclick: () => done(false) }, "Not now"),
         h("button", { class: stops ? "btn btn-line" : "btn btn-gold", type: "button", onclick: () => done(true) }, icon("play"), stops ? "Play anyway" : "Play")]);
    };
    draw(first);
  });
}

// ---------------------------------------------------------------- picking a version

// Every version of a mod, with the one the launcher suggests and why: the newest full release that fits, or after a
// crash this mod was named in, the release before the installed one.
async function openVersions(inst, mod, crashed) {
  const id = "dlg-versions";
  const v = { all: false, res: null, error: "", busy: "" };
  const draw = () => {
    const res = v.res;
    if (!res) {
      return panel(id, mod.title, "Pick a version", v.error ? h("p", { class: "form-error", role: "alert" }, v.error) : waitLine(`Looking up every version of ${mod.title}`), []);
    }
    const fits = res.versions.filter((r) => r.fits);
    const others = res.versions.length - fits.length;
    const shown = v.all || !fits.length ? res.versions : fits;
    const row = (r) => {
      const picked = r.id === res.suggested;
      return h("div", { class: "irow ver-row" },
        h("div", { class: "irow-main" },
          h("div", { class: "irow-title" }, h("span", {}, r.number),
            r.channel !== "release" ? h("span", { class: "kind" }, r.channel) : null,
            picked ? h("span", { class: "tag" }, "Suggested") : null,
            r.installed ? h("span", { class: "tag tag-mint" }, "Installed") : null),
          h("div", { class: "irow-sub" }, [r.date ? day(r.date) : "", r.games ? `for ${r.games}` : "", r.fits ? "" : "won't load here"].filter(Boolean).join("  ·  "))),
        h("div", { class: "irow-side" },
          r.installed ? null : h("button", {
            class: picked ? "btn btn-sm btn-gold" : "btn btn-sm btn-line", type: "button",
            disabled: !!v.busy || inst.running, title: inst.running ? "Close Minecraft to change mods" : `Install ${r.number}`,
            onclick: () => install(r),
          }, v.busy === r.id ? "Installing" : "Install")));
    };
    panel(id, mod.title, "Pick a version", [
      h("p", { class: "lede" }, res.reason),
      shown.length ? h("div", { class: "ilist ver-list" }, ...shown.map(row)) : h("p", { class: "fr-note" }, "No versions listed."),
      fits.length && others ? h("button", { class: "btn-text", type: "button", onclick: () => { v.all = !v.all; draw(); } },
        v.all ? "Only show versions that fit" : `Show ${plural(others, "version")} for other Minecraft versions`) : null,
      v.error ? h("p", { class: "form-error", role: "alert" }, v.error) : null,
    ], []);
  };
  const install = async (r) => {
    if (!r.fits && !(await ask(`Install ${r.number}?`, `It's made for ${r.games || "another Minecraft version"}, and this instance is ${inst.version}. Minecraft will probably stop while loading.`, "Install anyway"))) return;
    v.busy = r.id;
    v.error = "";
    draw();
    try {
      await invoke("install_mod", { instance: inst.id, source: mod.source, project: mod.project, kind: mod.kind || "mod", title: mod.title, icon: mod.icon || "", version: r.id });
      toast(`${mod.title} ${r.number} is installed.`, "good");
      $(`#${id}`).close();
      await afterModChange(inst.id);
    } catch (err) {
      v.error = String(err);
    }
    v.busy = "";
    if ($(`#${id}`).open) draw();
  };
  draw();
  try {
    v.res = await invoke("mod_versions", { instance: inst.id, source: mod.source, project: mod.project, kind: mod.kind || "mod", current: mod.version || "", crashed: !!crashed });
  } catch (err) {
    v.error = String(err);
  }
  // Closed while it looked: stays closed.
  if ($(`#${id}`).open) draw();
}

/** Lists that show an instance's mods catch up after one changed. */
async function afterModChange(id) {
  const m = state.mods;
  if (m.instance === id) {
    m.updatesFor = "";
    await loadInstalled();
    if (state.view === "mods") {
      if (m.tab === "installed") renderInstalled();
      else renderResults();
    }
  }
  if (ins.id === id && $("#dlg-inst").open) {
    await loadInstContent();
    renderInst();
  }
}

// ---------------------------------------------------------------- updates, with what they change

/** The author's notes for a version, as a fold-out under its row. */
function notes(summary, text) {
  if (!text?.trim()) return null;
  const body = h("div", { class: "md notes-md" });
  body.append(safeHtml(markdown(text)));
  return h("details", { class: "notes" }, h("summary", {}, summary), body);
}

/** Update all: each update with its notes first, ticked; untick any to keep as it is. */
function reviewUpdates(rows) {
  const inst = modsInstance();
  if (!inst || !rows.length) return;
  const keep = new Set();
  const go = h("button", { class: "btn btn-gold", type: "button", onclick: () => {
    $("#dlg-panel").close();
    updateMods(rows.map((x) => x.file).filter((f) => !keep.has(f)));
  } });
  // Ticking a box only changes the button, so focus stays where it was.
  const sync = () => {
    const n = rows.length - keep.size;
    go.disabled = !n;
    go.replaceChildren(icon("download"), n ? `Update ${n}` : "Nothing ticked");
  };
  sync();
  panel("dlg-panel", inst.name, plural(rows.length, "update"), [
    h("p", { class: "lede" }, "What each new version changes, in its author's words. Untick any you'd rather keep as it is."),
    h("div", { class: "ilist upd-list" }, ...rows.map((x, i) => {
      const u = state.mods.updates.get(x.file);
      return h("div", { class: "irow upd" },
        h("input", { type: "checkbox", id: `upd-${i}`, checked: true, onchange: (ev) => { if (ev.target.checked) keep.delete(x.file); else keep.add(x.file); sync(); } }),
        h("div", { class: "irow-main" },
          h("div", { class: "irow-title" }, h("label", { for: `upd-${i}` }, x.title), u.big ? h("span", { class: "tag" }, "Big update") : null),
          h("div", { class: "irow-sub" }, u.from ? `${u.from} to ${u.version}` : `To ${u.version}`),
          notes("What's new", u.changelog)));
    })),
    rows.some((x) => state.mods.updates.get(x.file).big) ? h("p", { class: "opt-note" }, "A big update is a new main version of a mod (2.x to 3.x): its settings, or worlds made with it, may need a look afterwards.") : null,
  ], [
    h("button", { class: "btn btn-line", type: "button", "data-close": "" }, "Cancel"),
    go,
  ]);
}

// ---------------------------------------------------------------- import from other launchers

const imp = { list: null, error: "", busy: "", lookError: "", choice: new Map() };

async function openImport() {
  Object.assign(imp, { list: null, error: "", busy: "", lookError: "" });
  drawImport();
  try {
    imp.list = await invoke("import_scan");
  } catch (err) {
    imp.error = String(err);
    imp.list = [];
  }
  drawImport();
}

function drawImport() {
  // Once the list is in, only an import panel that's still open is redrawn; a closed one stays closed.
  const dlg = $("#dlg-panel");
  if (imp.list !== null && !(dlg.open && dlg.dataset.owner === "import")) return;
  const field = h("input", { id: "imp-path", placeholder: OS === "windows" ? "C:\\Users\\you\\AppData\\Roaming\\.minecraft" : "~/.minecraft", spellcheck: "false", autocomplete: "off" });
  const look = async (ev) => {
    ev.preventDefault();
    const path = field.value.trim();
    if (!path) return;
    imp.lookError = "";
    try {
      const f = await invoke("import_inspect", { path });
      imp.list = [f, ...(imp.list || []).filter((x) => x.path.toLowerCase() !== f.path.toLowerCase())];
    } catch (err) {
      imp.lookError = String(err);
    }
    drawImport();
  };
  panel("dlg-panel", "Import", "From other launchers", [
    h("p", { class: "lede" }, "Copies instances from the other launchers on this PC: mods, worlds, settings and all. The originals stay exactly as they are."),
    imp.list === null ? waitLine("Looking in the Modrinth App, Prism Launcher, CurseForge and the Minecraft Launcher")
      : imp.list.length ? h("div", { class: "ilist imp-list" }, ...imp.list.map(importRow))
      : h("p", { class: "fr-note" }, imp.error || "No other launcher's instances turned up on this PC. If yours keeps them somewhere else, paste the folder below."),
    h("form", { class: "imp-look", onsubmit: look },
      h("label", { for: "imp-path" }, "Somewhere else? Paste the game folder (the one with mods and saves in it)"),
      h("div", { class: "opt-form" }, field, h("button", { class: "btn btn-line", type: "submit" }, "Look"))),
    imp.lookError ? h("p", { class: "form-error", role: "alert" }, imp.lookError) : null,
    h("p", { class: "opt-note" }, "Close the other launcher's game first, so its worlds are copied whole."),
  ], [], "import");
}

function importRow(f) {
  const pick = imp.choice.get(f.path) || { version: f.version, loader: f.loader || (f.mods ? "fabric" : "vanilla") };
  imp.choice.set(f.path, pick);
  const known = !!(f.version && f.loader);
  const what = known ? `${f.loader === "vanilla" ? "Minecraft" : LOADER[f.loader] || f.loader} ${f.version}` : "Version not known";
  const sub = [f.from, what, plural(f.mods, "mod"), f.worlds ? plural(f.worlds, "world") : ""].filter(Boolean).join("  ·  ");
  const busy = imp.busy === f.path;
  const ask = known ? null : h("div", { class: "imp-ask" },
    h("label", {}, "Minecraft ", h("input", { value: pick.version, placeholder: "1.21.11", spellcheck: "false", oninput: (ev) => { pick.version = ev.target.value.trim(); } })),
    h("label", {}, "Loader ", h("select", { onchange: (ev) => { pick.loader = ev.target.value; } },
      ...Object.entries(LOADER).map(([k, label]) => h("option", { value: k, selected: k === pick.loader }, label)))));
  return h("div", { class: "irow imp-row" },
    h("div", { class: "irow-main" },
      h("div", { class: "irow-title" }, h("span", {}, f.name), f.imported ? h("span", { class: "tag tag-mint" }, "Copied") : null),
      h("div", { class: "irow-sub", title: f.path }, sub),
      ask),
    h("div", { class: "irow-side" },
      h("button", { class: f.imported ? "btn btn-sm btn-line" : "btn btn-sm btn-gold", type: "button", disabled: !!imp.busy, onclick: () => importOne(f, pick) },
        busy ? "Copying" : f.imported ? "Copy again" : "Copy in")));
}

async function importOne(f, pick) {
  if (!pick.version) return toast("Type the Minecraft version it runs first.", "bad");
  imp.busy = f.path;
  drawImport();
  try {
    const inst = await invoke("import_instance", {
      path: f.path, name: f.name, version: pick.version, loader: pick.loader,
      loaderVersion: pick.loader === f.loader && pick.version === f.version ? f.loader_version : "",
    });
    f.imported = true;
    await refresh();
    toast(`${inst.name} is copied in as its own instance.`, "good", { label: "Show it", run: () => { $("#dlg-panel").close(); select(inst.id); show("play"); } });
  } catch (err) {
    fail(err);
  }
  imp.busy = "";
  drawImport();
}

// ---------------------------------------------------------------- moving to another Minecraft version

const mv = { for: "", target: "", check: null, busy: "", error: "", fetching: false };

/** The Options tab's part for moving an instance to another version: a check, then a copy on that version. */
function moveSection(inst, waiting, box) {
  if (mv.for !== inst.id) Object.assign(mv, { for: inst.id, target: "", check: null, busy: "", error: "" });
  if (!state.versions && !mv.fetching) {
    mv.fetching = true;
    invoke("get_versions")
      .then((v) => { state.versions = v; })
      .catch((err) => { mv.error = `Couldn't get Minecraft's version list: ${err}`; })
      .finally(() => { mv.fetching = false; if (ins.tab === "options" && ins.id === inst.id) renderOptions(box); });
  }
  const releases = (state.versions?.versions || []).filter((v) => v.type === "release" && v.id !== inst.version).map((v) => v.id).slice(0, 40);
  if (!mv.target || !releases.includes(mv.target)) mv.target = releases[0] || "";
  const c = mv.check?.target === mv.target ? mv.check : null;
  const names = (list) => list.map((m) => m.title).join(", ");
  const total = c ? c.ready.length + c.missing.length + c.unknown.length : 0;
  const pick = h("select", { id: "mv-target", disabled: !!mv.busy, onchange: (ev) => { mv.target = ev.target.value; mv.error = ""; renderOptions(box); } },
    ...releases.map((id) => h("option", { value: id, selected: id === mv.target }, id)));
  const check = async () => {
    mv.busy = "check";
    mv.error = "";
    renderOptions(box);
    try {
      mv.check = await invoke("move_check", { instance: inst.id, target: mv.target });
    } catch (err) {
      mv.error = String(err);
    }
    mv.busy = "";
    if (ins.tab === "options") renderOptions(box);
  };
  const make = async () => {
    mv.busy = "move";
    mv.error = "";
    renderOptions(box);
    try {
      const r = await invoke("move_instance", { instance: inst.id, target: mv.target });
      await refresh();
      const extra = [r.waiting ? `${plural(r.waiting, "mod")} will be added when ${r.waiting === 1 ? "it's" : "they're"} out` : "", r.failed.length ? `couldn't add ${r.failed.join(", ")}` : ""].filter(Boolean).join("; ");
      toast(`${r.instance.name} is ready${extra ? `: ${extra}` : ""}.`, "good", { label: "Open it", run: () => { select(r.instance.id); openInstance(r.instance.id); } });
      mv.check = null;
    } catch (err) {
      mv.error = String(err);
    }
    mv.busy = "";
    if (ins.tab === "options") renderOptions(box);
  };
  return h("section", { class: "opt" },
    h("div", { class: "opt-head" }, h("h3", {}, "Move to another version")),
    h("p", { class: "opt-note" }, `Makes a copy of ${inst.name} on another Minecraft version, with its worlds, settings and packs, and each mod at its version for that Minecraft. This instance stays as it is.`),
    releases.length ? h("div", { class: "opt-form mv-form" },
      h("label", { class: "mv-label", for: "mv-target" }, "Minecraft"), pick,
      h("button", { class: "btn btn-line", type: "button", disabled: !!mv.busy || !mv.target, onclick: check }, mv.busy === "check" ? "Checking" : "Check the mods"))
      : mv.fetching ? waitLine("Getting Minecraft's version list") : null,
    c ? h("div", { class: "mv-result" },
      h("p", {}, total ? `${c.ready.length} of ${plural(total, "mod")} have a version for ${c.target}.` : `No mods to move: it's a plain copy on ${c.target}.`),
      c.missing.length ? h("p", { class: "opt-note" }, `Not out for ${c.target} yet: ${names(c.missing)}. They're left out for now, and the launcher tells you when each one is out.`) : null,
      c.unknown.length ? h("p", { class: "opt-note" }, `Not on Modrinth or CurseForge, so they come along switched off: ${names(c.unknown)}.`) : null,
      h("button", { class: "btn btn-gold", type: "button", disabled: !!mv.busy, onclick: make }, mv.busy === "move" ? "Making the copy" : `Make a copy on ${c.target}`)) : null,
    mv.error ? h("p", { class: "form-error", role: "alert" }, mv.error) : null,
    waiting.length ? h("div", { class: "mv-result" },
      h("p", {}, `Waiting for ${names(waiting)}.`),
      h("p", { class: "opt-note" }, "They had no version for this Minecraft when it was moved. The launcher looks every few hours and tells you when one is out."),
      h("button", { class: "btn-text", type: "button", onclick: () => checkWaiting(true) }, "Look now")) : null);
}

/** Mods a moved instance is waiting for: a message for each one that's out now, with a button to add it. */
async function checkWaiting(now) {
  const at = Number(remember("waiting-at") || 0);
  if (!now && Date.now() - at < 6 * 3600_000) return;
  remember("waiting-at", String(Date.now()));
  const list = await invoke("waiting_check").catch(() => []);
  if (now && !list.length) toast("Nothing new yet. The launcher keeps looking.");
  for (const a of list) {
    toast(`${a.title} ${a.version} is out for ${a.instance_name}.`, "good", { label: "Add it", run: async () => {
      try {
        await invoke("install_mod", { instance: a.instance, source: a.source, project: a.project, kind: "mod", title: a.title, icon: a.icon });
        await invoke("waiting_forget", { instance: a.instance, project: a.project });
        toast(`${a.title} is in ${a.instance_name}.`, "good");
        await afterModChange(a.instance);
      } catch (err) {
        fail(err);
      }
    } });
  }
}

// ---------------------------------------------------------------- party

// Friends start together: the leader shares an instance's mods as a share code and picks a server; the others get
// the mods with the code and say they're ready; Start opens everyone's game into that server a few seconds later.
const party = { data: null, error: "", offset: 0, timer: 0, busy: "", started: Number(remember("party-started") || 0), seen: new Set(), form: { instance: "", server: "", label: "" }, servers: [] };
const partyNow = () => Date.now() + party.offset;
const partyMine = (p) => {
  const id = p?.share ? remember(`party.${p.share}`) : "";
  return state.instances.find((i) => i.id === id) || null;
};

const redrawParty = () => { if ($("#dlg-party").open) drawParty(); };

function partyLater(ms) {
  clearTimeout(party.timer);
  party.timer = setTimeout(loadParty, ms);
}

async function loadParty() {
  // Only for someone signed in with friends; otherwise there's nothing to ask the service.
  if (!signedInAs() || !fr.data?.friends?.length) {
    party.data = null;
    return partyLater(60_000);
  }
  const inOne = !!party.data?.party;
  if (!inOne && document.hidden) return partyLater(60_000);
  const before = JSON.stringify([party.data?.party, party.data?.invites, party.error]);
  try {
    const d = await invoke("party_get");
    party.offset = d.now - Date.now();
    party.data = d;
    party.error = "";
  } catch (err) {
    party.error = String(err);
  }
  const changed = JSON.stringify([party.data?.party, party.data?.invites, party.error]) !== before;
  for (const i of party.data?.invites || []) {
    if (party.seen.has(i.party)) continue;
    party.seen.add(i.party);
    toast(`${i.leaderName || "A friend"} invited you to play together${i.label ? `: ${i.label}` : ""}.`, "", { label: "See it", run: openParty });
  }
  partyGo();
  // Redrawn only when something changed, so typing in the party form isn't interrupted by the polling.
  if (changed) {
    renderFriends();
    redrawParty();
  }
  partyLater(party.data?.party ? ($("#dlg-party").open ? 3000 : 6000) : 30_000);
}

/** Starts this player's game when the leader's start time comes (once per start). */
function partyGo() {
  const p = party.data?.party;
  if (!p?.startAt || p.startAt <= party.started) return;
  const me = p.members.find((m) => m.uuid === signedInAs());
  const inst = partyMine(p);
  const left = p.startAt - partyNow();
  if (!me?.ready || !inst || left < -30_000) return;
  party.started = p.startAt;
  remember("party-started", String(p.startAt));
  // Only the countdown line changes each moment; the rest of the panel stays put (and keeps focus).
  const tick = setInterval(() => {
    const el = $("#dlg-party .party-count");
    if (el) el.textContent = `Starting in ${Math.max(1, Math.ceil((p.startAt - partyNow()) / 1000))}`;
    else redrawParty();
  }, 250);
  setTimeout(() => {
    clearInterval(tick);
    if ($("#dlg-party").open) $("#dlg-party").close();
    play(inst.id, p.server ? { server: p.server } : null);
  }, Math.max(0, left));
}

async function partyDo(cmd, args) {
  party.busy = cmd;
  redrawParty();
  try {
    const d = await invoke(cmd, args || {});
    party.offset = d.now - Date.now();
    party.data = d;
    party.error = "";
    partyGo();
    renderFriends();
  } catch (err) {
    party.error = String(err);
  }
  party.busy = "";
  redrawParty();
  partyLater(3000);
}

function openParty() {
  party.error = "";
  drawParty();
  loadParty();
  const inst = current();
  if (inst && !party.form.instance) party.form.instance = inst.id;
  loadPartyServers();
}

async function loadPartyServers() {
  const id = party.form.instance;
  party.servers = [];
  if (!id) return;
  const r = await invoke("recents", { instance: id }).catch(() => null);
  if (party.form.instance !== id) return;
  party.servers = (r?.servers || []).map((s) => s.address);
  if ($("#dlg-party").open && !party.data?.party) drawParty();
}

async function startParty() {
  const f = party.form;
  const inst = state.instances.find((i) => i.id === f.instance);
  if (!inst) return;
  party.busy = "party_set";
  party.error = "";
  redrawParty();
  try {
    const made = await invoke("share_create", { instance: inst.id });
    remember(`party.${made.code}`, inst.id);
    if (made.leftOut?.length) toast(`Not in the share (Modrinth doesn't have them): ${made.leftOut.join(", ")}. Friends need to add those themselves.`, "bad");
    party.busy = "";
    await partyDo("party_set", { create: true, label: f.label, share: made.code, server: f.server });
  } catch (err) {
    party.error = String(err);
    party.busy = "";
    redrawParty();
  }
}

/** A member gets the leader's mods as a new instance (once), then says they're ready. */
async function partySetup(p) {
  party.busy = "setup";
  redrawParty();
  try {
    const result = await invoke("share_import", { code: p.share });
    remember(`party.${p.share}`, result.instance.id);
    await refresh();
    if (result.skipped?.length) toast(`Left out (not downloadable here): ${result.skipped.join(", ")}.`, "bad");
    party.busy = "";
    await partyDo("party_ready", { ready: true });
  } catch (err) {
    party.error = String(err);
    party.busy = "";
    redrawParty();
  }
}

function drawParty() {
  const d = party.data;
  const p = d?.party;
  const busy = !!party.busy;
  const err = party.error ? h("p", { class: "form-error", role: "alert" }, party.error) : null;
  const line = (name, note, ...acts) => h("div", { class: "fr-line" }, initial(name), h("span", { class: "fr-text" }, h("strong", {}, name || "A player"), note ? h("small", {}, note) : null), ...acts);
  const small = (label, run, gold) => h("button", { class: `btn btn-sm ${gold ? "btn-gold" : "btn-line"}`, type: "button", disabled: busy, onclick: run }, label);
  const about = "Play on one mod setup with friends. They get your instance's mods with a share code, and when you press Start, everyone's game opens at the same time, straight into the server.";

  // A party is between friends: signed out, or no friends yet, says what comes first.
  if (!p && (!signedInAs() || (fr.data && !fr.data.friends.length))) {
    const signedOut = !signedInAs();
    return panel("dlg-party", "Play together", "Party", [
      h("p", { class: "lede" }, about),
      h("p", { class: "fr-note" }, signedOut ? "Sign in with your Minecraft account first: parties are made from your friends list." : "Add a friend first: a party is for friends who play with Anti Horizon."),
      h("button", { class: "btn btn-line panel-act", type: "button", onclick: () => { $("#dlg-party").close(); if (signedOut) openAcctMenu(); else openFriends(); } }, signedOut ? "Accounts" : "Add friends"),
    ], []);
  }

  if (!p) {
    const invites = (d?.invites || []).map((i) => line(i.leaderName, [i.label, i.server ? `on ${i.server}` : "", plural(i.size, "player")].filter(Boolean).join(" · "),
      small("Join", () => partyDo("party_answer", { party: i.party, yes: true }), true), small("No thanks", () => partyDo("party_answer", { party: i.party, yes: false }))));
    const f = party.form;
    const mine = state.instances.filter((i) => !i.dev);
    if (!mine.some((i) => i.id === f.instance)) {
      f.instance = mine[0]?.id || "";
      if (f.instance) loadPartyServers();
    }
    const form = h("form", { class: "party-form", onsubmit: (ev) => { ev.preventDefault(); startParty(); } },
      h("label", { for: "pt-inst" }, "Mods from"),
      h("select", { id: "pt-inst", onchange: (ev) => { f.instance = ev.target.value; loadPartyServers(); } },
        ...mine.map((i) => h("option", { value: i.id, selected: i.id === f.instance }, `${i.name} (${versionLabel(i)})`))),
      h("label", { for: "pt-server" }, "Server (optional)"),
      h("input", { id: "pt-server", list: "pt-servers", value: f.server, placeholder: "play.example.net", spellcheck: "false", autocomplete: "off", oninput: (ev) => { f.server = ev.target.value.trim(); } }),
      h("datalist", { id: "pt-servers" }, ...party.servers.map((s) => h("option", { value: s }))),
      h("label", { for: "pt-label" }, "Name (optional)"),
      h("input", { id: "pt-label", value: f.label, maxlength: "48", placeholder: "Friday SMP", autocomplete: "off", oninput: (ev) => { f.label = ev.target.value; } }),
      h("button", { class: "btn btn-gold", type: "submit", disabled: busy || !mine.length }, party.busy === "party_set" ? "Starting the party" : "Start a party"));
    return panel("dlg-party", "Play together", "Party", [
      h("p", { class: "lede" }, about),
      d ? null : party.error ? null : waitLine("Looking for parties"),
      invites.length ? h("div", { class: "fr-lists" }, h("p", { class: "fr-sec" }, "Invites"), ...invites) : null,
      mine.length ? form : h("p", { class: "fr-note" }, "Make an instance first: the party plays on its mods."),
      err,
    ], []);
  }

  const me = signedInAs();
  const meRow = p.members.find((m) => m.uuid === me);
  const inst = partyMine(p);
  const left = p.startAt ? p.startAt - partyNow() : -1;
  const counting = left > 0 && left < 60_000;
  const state_ = (m) => (m.leader ? "Leads the party" : !m.joined ? "Invited" : m.ready ? "Ready" : "Getting the mods");
  const members = p.members.map((m) => line(m.name, state_(m),
    p.leading && m.uuid !== me ? small(m.joined ? "Remove" : "Take back", () => partyDo("party_remove", { uuid: m.uuid })) : null));
  const inParty = new Set(p.members.map((m) => m.uuid));
  const canAsk = p.leading ? (fr.data?.friends || []).filter((f) => !inParty.has(f.uuid)) : [];
  const ready = p.members.filter((m) => m.joined && m.ready).length;
  let step = null;
  if (!p.leading) {
    if (!inst) step = h("button", { class: "btn btn-gold", type: "button", disabled: busy, onclick: () => partySetup(p) }, icon("download"), party.busy === "setup" ? "Getting the mods" : "Get the party's mods");
    else if (!meRow?.ready) step = h("button", { class: "btn btn-gold", type: "button", disabled: busy, onclick: () => partyDo("party_ready", { ready: true }) }, icon("check"), "I'm ready");
    else step = h("button", { class: "btn btn-line", type: "button", disabled: busy, onclick: () => partyDo("party_ready", { ready: false }) }, "Not ready after all");
  }
  return panel("dlg-party", p.leading ? "Your party" : `${p.members.find((m) => m.leader)?.name || "A friend"}'s party`, p.label || "Party", [
    h("p", { class: "lede" }, [inst ? `Mods: ${inst.name}` : `Mods: share code ${p.share}`, p.server ? `server ${p.server}` : "no server: everyone starts in the menu"].join(" · ")),
    // Only a player whose game will start sees the count; anyone without the mods yet is told to catch up.
    counting && meRow?.ready && inst ? h("p", { class: "party-count", role: "status" }, `Starting in ${Math.ceil(left / 1000)}`)
      : counting ? h("p", { class: "fr-note", role: "status" }, `The others are starting now. Get the mods, then join them${p.server ? ` on ${p.server}` : ""}.`)
      : null,
    h("div", { class: "fr-lists" }, h("p", { class: "fr-sec" }, `${ready} of ${p.members.filter((m) => m.joined).length} ready`), ...members),
    canAsk.length ? h("div", { class: "fr-lists" }, h("p", { class: "fr-sec" }, "Invite friends"),
      ...canAsk.map((f) => line(f.name, f.online ? "Playing now" : "Offline", small("Invite", () => partyDo("party_invite", { uuid: f.uuid }))))) : null,
    p.leading && !inst ? h("p", { class: "opt-note" }, "The instance this party started from isn't on this PC any more. End the party and start a new one.") : null,
    step,
    err,
  ], [
    h("button", { class: "btn btn-danger", type: "button", disabled: busy, onclick: async () => {
      if (await ask(p.leading ? "End the party?" : "Leave the party?", p.leading ? "Everyone leaves it. You can start a new one any time." : "You can join again if they invite you.", p.leading ? "End it" : "Leave")) partyDo("party_leave");
    } }, p.leading ? "End the party" : "Leave"),
    p.leading ? h("button", { class: "btn btn-gold", type: "button", disabled: busy || !inst || counting, onclick: () => partyDo("party_start") }, icon("play"), counting ? "Starting" : `Start everyone (${ready})`) : null,
  ]);
}

// ---------------------------------------------------------------- find (Ctrl+K)

// One box for everything: instances, worlds and servers, installed mods, friends, settings and actions. Arrow keys
// move, Enter opens, Escape closes.
const find = { items: [], shown: [], at: 0, recents: new Map(), mods: [] };

function findIndex() {
  const items = [];
  const add = (label, kind, sub, run) => items.push({ label, kind, sub, run, hay: `${label} ${sub} ${kind}`.toLowerCase() });
  for (const inst of state.instances) {
    add(inst.name, "Instance", versionLine(inst), () => { select(inst.id); show("play"); openInstance(inst.id); });
    if (!inst.running) add(`Play ${inst.name}`, "Play", versionLine(inst), () => { select(inst.id); show("play"); play(inst.id); });
    const r = find.recents.get(inst.id);
    if (!inst.running && r) {
      if (quickWorlds(inst.version)) for (const w of r.worlds) add(w.id, "World", `in ${inst.name}`, () => { select(inst.id); show("play"); play(inst.id, { world: w.id }); });
      for (const s of r.servers) add(s.name, "Server", `${s.address} · in ${inst.name}`, () => { select(inst.id); show("play"); play(inst.id, { server: s.address }); });
    }
  }
  const ONE = { mod: "Mod", resourcepack: "Resource pack", shader: "Shader pack" };
  for (const x of find.mods) {
    add(x.title, ONE[x.kind] || "Mod", `in ${x.instanceName}${x.enabled ? "" : " · switched off"}`, () => showInstalled(x.instance, x.kind, x.title));
  }
  for (const f of fr.data?.friends || []) {
    add(f.name || "A friend", "Friend", f.online ? [f.version, f.server && `on ${f.server}`].filter(Boolean).join(" · ") : "Offline", () => (f.online && f.server ? joinFriend(f) : openFriends()));
  }
  for (const [view, name] of Object.entries(PAGES)) add(name, "Page", "Go to", () => show(view));
  add("Screenshots", "Page", "Go to", () => show("shots"));
  for (const row of $$("#view-settings .setting")) {
    const label = $("label:not(.switch), .label", row)?.textContent?.trim();
    if (!label || row.hidden) continue;
    add(label, "Setting", $("p", row)?.textContent?.trim().slice(0, 90) || "Settings", () => {
      show("settings");
      row.scrollIntoView({ block: "center" });
      $("input, button, select", row)?.focus();
    });
  }
  add("New instance", "Action", "Pick a Minecraft version and a loader", openNew);
  add("From other launchers", "Action", "Copy instances from the Modrinth App, Prism, CurseForge or the Minecraft Launcher", openImport);
  add("Join with a code", "Action", "Get the instance a friend shared", openCodeDialog);
  add("Party", "Action", "Start or join a party with friends", openParty);
  add("Add a friend", "Action", "By their Minecraft name", openFriends);
  const here = current();
  if (here && !here.dev) add("Check for mod updates", "Action", `In ${here.name}`, () => showInstalled(here.id, "mod", ""));
  add("Open the launcher folder", "Action", "Instances, game files and Java", () => invoke("open_data_folder").catch(fail));
  find.items = items;
}

/** The Mods page's Installed tab for one instance, searched for one name. */
function showInstalled(instance, kind, query) {
  const m = state.mods;
  if (m.instance !== instance) {
    m.instance = instance;
    m.updates = new Map();
    m.updatesFor = "";
  }
  Object.assign(m, { kind, category: "", filter: "all", query, tab: "installed" });
  $("#mods-q").value = query;
  for (const t of $$("#view-mods [role=tab]")) t.setAttribute("aria-selected", String(t.dataset.tab === "installed"));
  const kb = $(`#mods-kind [data-k="${kind}"]`);
  if (kb) pressed("#mods-kind", kb);
  const fb = $('#inst-filter [data-f="all"]');
  if (fb) pressed("#inst-filter", fb);
  show("mods");
}

function findDraw() {
  const q = $("#find-q").value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  let list = find.items;
  if (words.length) {
    const score = (it) => {
      const l = it.label.toLowerCase();
      return (l === q ? 0 : l.startsWith(q) ? 1 : l.split(/\W+/).some((w) => w.startsWith(words[0])) ? 2 : 3) + (it.kind === "Setting" ? 0.5 : 0);
    };
    list = list.filter((it) => words.every((w) => it.hay.includes(w))).sort((a, b) => score(a) - score(b));
  } else {
    // Nothing typed: the instances first, then the pages.
    list = list.filter((it) => it.kind === "Play" || it.kind === "Page" || it.kind === "Action");
  }
  find.shown = list.slice(0, 40);
  find.at = Math.min(find.at, Math.max(0, find.shown.length - 1));
  const box = $("#find-list");
  if (!find.shown.length) {
    $("#find-q").removeAttribute("aria-activedescendant");
    return box.replaceChildren(h("p", { class: "find-none" }, `Nothing called "${$("#find-q").value.trim()}".`));
  }
  box.replaceChildren(...find.shown.map((it, i) => h("button", {
    class: i === find.at ? "find-item is-active" : "find-item", type: "button", role: "option", id: `find-${i}`, tabindex: "-1",
    "aria-selected": String(i === find.at), onclick: () => findRun(i), onpointermove: () => { if (find.at !== i) { find.at = i; findMark(); } },
  }, h("span", { class: "find-kind" }, it.kind), h("span", { class: "find-text" }, h("strong", {}, it.label), it.sub ? h("small", {}, it.sub) : null))));
  findMark();
}

function findMark() {
  $$("#find-list .find-item").forEach((b, i) => {
    b.classList.toggle("is-active", i === find.at);
    b.setAttribute("aria-selected", String(i === find.at));
  });
  $("#find-q").setAttribute("aria-activedescendant", `find-${find.at}`);
  $(`#find-${find.at}`)?.scrollIntoView({ block: "nearest" });
}

function findRun(i) {
  const it = find.shown[i];
  if (!it) return;
  $("#dlg-find").close();
  for (const d of $$("dialog[open]")) if (d.id !== "dlg-console") d.close();
  it.run();
}

async function openFind() {
  const dlg = $("#dlg-find");
  if (dlg.open) return;
  find.at = 0;
  $("#find-q").value = "";
  findIndex();
  findDraw();
  dlg.showModal();
  $("#find-q").focus();
  // Worlds, servers and mods arrive a moment later; the list fills in as they do.
  const loads = state.instances.filter((i) => !i.dev).slice(0, 12).map(async (inst) => {
    const [r, mods] = await Promise.all([
      find.recents.has(inst.id) ? find.recents.get(inst.id) : invoke("recents", { instance: inst.id }).catch(() => null),
      invoke("list_mods", { instance: inst.id }).catch(() => []),
    ]);
    if (r) find.recents.set(inst.id, r);
    return mods.map((x) => ({ ...x, instance: inst.id, instanceName: inst.name }));
  });
  find.mods = (await Promise.all(loads)).flat();
  if (dlg.open) {
    findIndex();
    findDraw();
  }
}

function wireFind() {
  const q = $("#find-q");
  q.setAttribute("role", "combobox");
  q.setAttribute("aria-expanded", "true");
  $("#find-key").textContent = OS === "mac" ? "\u2318 K" : "Ctrl K";
  $("#find-open").addEventListener("click", openFind);
  q.addEventListener("input", () => { find.at = 0; findDraw(); });
  q.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const n = find.shown.length;
      if (!n) return;
      find.at = (find.at + (ev.key === "ArrowDown" ? 1 : n - 1)) % n;
      findMark();
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      findRun(find.at);
    }
  });
  $("#dlg-find").addEventListener("click", (ev) => { if (ev.target.id === "dlg-find") $("#dlg-find").close(); });
  document.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      openFind();
    }
  });
}

// ---------------------------------------------------------------- after a crash

// What went wrong, in plain words, with the mod to blame when there is one and a button to switch it off and play.
async function explainCrash(id, code) {
  const d = await invoke("crash_report", { id }).catch(() => null);
  if (!d) return toast(`Minecraft closed with an error (code ${code}).`, "bad", { label: "Console", run: () => openConsole(id) });
  const inst = state.instances.find((i) => i.id === id);
  const close = () => $("#dlg-crash").close();
  $("#crash-eyebrow").textContent = inst ? `${inst.name} crashed` : "Minecraft crashed";
  $("#crash-title").textContent = d.title;
  $("#crash-detail").textContent = d.detail;
  const acts = d.culprits.map((c) => h("button", { class: "btn btn-gold", type: "button", onclick: async () => {
    try {
      await invoke("toggle_mod", { instance: id, kind: "mod", file: c.file });
    } catch (err) {
      return fail(err);
    }
    close();
    toast(`${c.name} is off. Switch it back on any time under Content.`);
    play(id);
  } }, `Switch off ${c.name} and play`));
  // A culprit the launcher knows the page of can go back a version instead of being switched off.
  const mods = inst && d.culprits.length ? await invoke("list_mods", { instance: id }).catch(() => []) : [];
  for (const c of d.culprits) {
    const plain = c.file.replace(/\.disabled$/, "");
    const mod = mods.find((x) => x.file.replace(/\.disabled$/, "") === plain);
    if (pickable(mod)) acts.push(h("button", { class: "btn btn-line", type: "button", onclick: () => { close(); openVersions(inst, mod, true); } }, `Pick another version of ${c.name}`));
  }
  if (d.fix === "memory" || d.fix === "java") acts.push(h("button", { class: "btn btn-line", type: "button", onclick: () => { close(); show("settings"); } }, "Open Settings"));
  acts.push(h("button", { class: "btn btn-line", type: "button", onclick: () => { close(); openConsole(id); } }, icon("terminal"), "Console"));
  $("#crash-actions").replaceChildren(...acts);
  $("#dlg-crash").showModal();
}

// ---------------------------------------------------------------- faster first Play

/** A new instance's game files, fetched in the background so its first Play starts sooner. */
async function prefetch(id) {
  const inst = state.instances.find((i) => i.id === id);
  if (!inst || inst.dev || !state.settings?.prefetch || state.busy.has(id) || state.instances.some((i) => i.running)) return;
  state.prefetching.add(id);
  try {
    await invoke("install_instance", { id });
  } catch {
    // Play tries again and says what's wrong
  } finally {
    state.prefetching.delete(id);
  }
}

// ---------------------------------------------------------------- presets (Cosmetics page)

// A skin and cosmetics saved together, worn in one click here or from the Presets tab of the in-game menu.
function pngBytes(dataUrl) {
  const bin = atob(String(dataUrl).split(",")[1] || "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const presetLook = (p) => ({ cape: p.cape || null, wings: p.wings || null, head: p.head || null });
const lookWords = (p) => ["cape", "wings", "head"].map((k) => cos.catalog?.[k]?.find((c) => c.id === p[k])?.name).filter(Boolean).join(" · ") || "No cosmetics";

function presetsPane() {
  const list = cos.presets || [];
  const picked = list.find((p) => p.id === cos.preset);
  const form = h("form", { class: "pre-save", onsubmit: (ev) => { ev.preventDefault(); savePreset(ev.target.elements.name.value); } },
    h("input", { name: "name", maxlength: "32", placeholder: "Name what you're wearing", autocomplete: "off", spellcheck: "false", "aria-label": "Preset name" }),
    h("button", { class: "btn btn-line", type: "submit", disabled: !cos.name || cos.busy }, icon("plus"), "Save as preset"));
  const cards = list.map((p) => h("div", { class: p.id === cos.preset ? "cos-card is-picked" : "cos-card" },
    h("button", { class: "cos-pick", type: "button", "aria-pressed": String(p.id === cos.preset), onclick: () => previewPreset(p) },
      h("span", { class: "cos-pic pre-pic" }, p.picture
        ? h("span", { class: "pre-face", style: `background-image:url("${p.picture}"),url("${p.picture}")`, "aria-hidden": "true" })
        : h("span", { class: "cos-none", "aria-hidden": "true" }, icon("user"))),
      h("strong", {}, p.name),
      h("small", {}, lookWords(p)))));
  return h("div", { class: "pre-pane" },
    form,
    cards.length ? h("div", { class: "cos-grid" }, ...cards)
      : h("p", { class: "cos-note" }, "Save your skin and cosmetics as a preset, then switch back to it in one click: here, or in game from the Presets tab of the Right Shift menu."),
    picked ? h("div", { class: "pre-actions" },
      h("button", { class: "btn btn-gold", type: "button", disabled: cos.busy || !cos.name, onclick: () => wearPreset(picked) }, icon("check"), cos.busy ? "Putting it on" : `Wear ${picked.name}`),
      h("button", { class: "btn btn-line", type: "button", disabled: cos.busy, onclick: () => deletePreset(picked) }, icon("trash"), "Delete")) : null);
}

function previewPreset(p) {
  cos.preset = p.id;
  cos.viewer?.set(p.picture || cos.skin, p.picture ? p.variant === "slim" : cos.slim, presetLook(p));
  renderCosmetics(true);
}

async function savePreset(name) {
  if (!cos.name) return addAccount();
  cos.error = "";
  try {
    const skin = String(cos.skin || "").startsWith("data:image/png") ? cos.skin : "";
    const p = await invoke("preset_save", { name, skin, variant: cos.slim ? "slim" : "classic", look: presetLook(cos.look) });
    cos.presets = [...(cos.presets || []), p];
    cos.preset = p.id;
    toast(`Saved ${p.name}. It's in the game's Presets tab too.`);
  } catch (err) {
    cos.error = String(err);
  }
  renderCosmetics(true);
}

async function wearPreset(p) {
  cos.busy = true;
  cos.error = "";
  renderCosmetics(true);
  try {
    if (p.picture) {
      await invoke("upload_skin", pngBytes(p.picture), { headers: { "x-variant": p.variant } });
      cos.skin = p.picture;
      cos.slim = p.variant === "slim";
    }
    const done = await invoke("cosmetics_set", { look: presetLook(p) });
    cos.saved = presetLook(done.look);
    cos.look = { ...cos.saved };
    cos.viewer?.set(cos.skin, cos.slim, cos.look);
    toast(`You're wearing ${p.name}.`);
  } catch (err) {
    cos.error = String(err);
  }
  cos.busy = false;
  renderCosmetics(true);
}

async function deletePreset(p) {
  if (!(await ask(`Delete ${p.name}?`, "The preset goes; your skin and cosmetics stay as they are.", "Delete"))) return;
  try {
    await invoke("preset_delete", { id: p.id });
    cos.presets = (cos.presets || []).filter((x) => x.id !== p.id);
    cos.preset = null;
    cos.viewer?.set(cos.skin, cos.slim, cos.look);
  } catch (err) {
    cos.error = String(err);
  }
  renderCosmetics(true);
}

// ---------------------------------------------------------------- wiring

function wire() {
  const win = window.__TAURI__.window.getCurrentWindow();
  $("#wc-min").addEventListener("click", () => win.minimize().catch(fail));
  $("#wc-max").addEventListener("click", () => win.toggleMaximize().catch(fail));
  $("#wc-close").addEventListener("click", () => win.close().catch(fail));
  for (const b of $$(".nav-item")) b.addEventListener("click", () => show(b.dataset.view));
  $("#who").addEventListener("click", (ev) => {
    ev.stopPropagation();
    if ($("#acct-menu").hidden) openAcctMenu();
    else closeAcctMenu();
  });
  $("#acct-menu").addEventListener("click", (ev) => ev.stopPropagation());
  document.addEventListener("click", () => closeAcctMenu());
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeAcctMenu(); });
  $("#import-pack").addEventListener("click", () => $("#import-file").click());
  $("#join-code").addEventListener("click", openCodeDialog);
  $("#code-form").addEventListener("submit", lookUpCode);
  $("#import-file").addEventListener("change", importPack);
  $("#skin-file").addEventListener("change", pickSkin);
  $("#skin-pack-file").addEventListener("change", importSkinPack);
  for (const b of $$("#inst-tabs button")) b.addEventListener("click", () => { ins.tab = b.dataset.t; renderInst(); });
  const nav = $(".tabs-nav");
  nav.addEventListener("pointermove", (ev) => {
    const r = nav.getBoundingClientRect();
    nav.style.setProperty("--mx", `${ev.clientX - r.left}px`);
    nav.style.setProperty("--my", `${ev.clientY - r.top}px`);
  });
  document.fonts.ready.then(() => moveLens(false));
  addEventListener("resize", () => moveLens(false));
  document.addEventListener("click", (ev) => {
    const link = ev.target.closest("[data-url]");
    if (link) invoke("open_url", { url: link.dataset.url }).catch(fail);
    const close = ev.target.closest("[data-close]");
    if (close) close.closest("dialog").close();
  });

  $("#new-filter").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    draft.filter = b.dataset.f;
    pressed("#new-filter", b);
    renderVersions();
  });
  $("#new-search").addEventListener("input", (ev) => {
    draft.query = ev.target.value;
    renderVersions();
  });
  $("#new-versions").addEventListener("keydown", (ev) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[ev.key];
    if (!step) return;
    ev.preventDefault();
    const at = draft.filter === "release"
      ? draft.visible.findIndex((id) => lineOf(id) === lineOf(draft.version))
      : draft.visible.indexOf(draft.version);
    const next = draft.visible[Math.min(draft.visible.length - 1, Math.max(0, at + step))];
    if (next) pickVersion(next, true);
  });
  $("#new-version").addEventListener("change", (ev) => pickVersion(ev.target.value));
  $("#new-back").addEventListener("click", () => show("play"));
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.view === "new" && !document.querySelector("dialog[open]")) show("play");
  });
  $("#new-loader").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (b) setLoader(b.dataset.l);
  });
  $("#new-create").addEventListener("click", () => createInstance(false));
  $("#new-play").addEventListener("click", () => createInstance(true));

  $("#mods-instance").addEventListener("change", (ev) => {
    state.mods.instance = ev.target.value;
    state.mods.updates = new Map();
    state.mods.updatesFor = "";
    enterMods();
  });
  $("#inst-filter").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    state.mods.filter = b.dataset.f;
    pressed("#inst-filter", b);
    renderInstalled();
  });
  for (const tab of $$("#view-mods [role=tab]")) {
    tab.addEventListener("click", () => {
      state.mods.tab = tab.dataset.tab;
      for (const t of $$("#view-mods [role=tab]")) t.setAttribute("aria-selected", String(t === tab));
      drawMods(state.mods.tab === "browse" && !state.mods.hits.length);
    });
  }
  $("#mods-kind").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    state.mods.kind = b.dataset.k;
    state.mods.category = "";
    pressed("#mods-kind", b);
    drawMods(true);
  });
  $("#mods-source").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    state.mods.source = b.dataset.s;
    pressed("#mods-source", b);
    drawMods(true);
  });
  let queryTimer;
  $("#mods-q").addEventListener("input", (ev) => {
    state.mods.query = ev.target.value;
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => drawMods(true), 320);
  });
  $("#mods-more").addEventListener("click", () => search(false));
  $("#mod-lightbox").addEventListener("click", (ev) => (ev.currentTarget.hidden = true));
  // Links in a description work from the keyboard too.
  $("#mod-page").addEventListener("keydown", (ev) => {
    const link = ev.target.closest(".md a[data-url]");
    if (link && (ev.key === "Enter" || ev.key === " ")) {
      ev.preventDefault();
      link.click();
    }
  });
  $("#mods-sort").addEventListener("change", (ev) => {
    state.mods.sort = ev.target.value;
    search(true);
  });
  // The chip row scrolls sideways with an ordinary mouse wheel.
  $("#mods-cats").addEventListener("wheel", (ev) => {
    if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
    ev.preventDefault();
    ev.currentTarget.scrollLeft += ev.deltaY;
  }, { passive: false });
  $("#mods-folder").addEventListener("click", () => {
    const inst = modsInstance();
    if (inst) openFolder(inst.id, FOLDER[state.mods.kind]);
  });

  $("#dlg-login").addEventListener("close", () => invoke("login_cancel").catch(() => {}));

  for (const id of ["s-mem", "s-java", "s-jvm"]) $(`#${id}`).addEventListener("input", saveSettings);
  for (const id of ["s-gc", "s-min", "s-tray", "s-check", "s-gpu", "s-jei", "s-client", "s-prefetch", "s-discord", "s-friends"]) $(`#${id}`).addEventListener("change", saveSettings);
  $("#import-other").addEventListener("click", openImport);
  wireFind();
  $("#fr-add").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = $("#fr-name").value.trim();
    if (!name) return;
    if (await friendDo("friend_add", { name })) $("#fr-name").value = "";
  });
  $("#s-open").addEventListener("click", () => invoke("open_data_folder").catch(fail));
  // A per-PC preference, so it lives with the window rather than in the launcher's settings file.
  $("#s-console").addEventListener("change", (ev) => remember("console", ev.target.checked ? "on" : "off"));
  $("#bg-mode").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    remember("bg-mode", b.dataset.m);
    if (b.dataset.m === "shuffle") shuffled = null; // a fresh shuffle, so the change shows at once
    setBackground(state.view);
    renderBgPicker();
  });
  $("#s-intro").addEventListener("change", (ev) => remember("intro", ev.target.checked ? "on" : "off"));

}

let fetchingNew = false;

listen("progress", ({ payload }) => {
  // A modpack's new instance reports progress before the list knows it; fetch the list once to show its name.
  if (!fetchingNew && !state.instances.some((i) => i.id === payload.id)) {
    fetchingNew = true;
    refresh().finally(() => (fetchingNew = false));
  }
  const before = state.busy.get(payload.id)?.stage;
  if (["Ready", "Stopped", "Playing"].includes(payload.stage)) state.busy.delete(payload.id);
  else state.busy.set(payload.id, payload);
  if (["Ready", "Stopped"].includes(payload.stage) && state.prefetching.has(payload.id)) {
    state.prefetching.delete(payload.id);
    const wait = state.playAfter;
    if (wait?.id === payload.id) {
      state.playAfter = null;
      if (payload.stage === "Ready") setTimeout(() => play(wait.id, wait.quick), 0);
    }
  }
  status();
  if (state.view === "play" && before !== state.busy.get(payload.id)?.stage) renderPlay();
});

listen("game", async ({ payload }) => {
  await refresh();
  syncBackground();
  if (!payload.running) loadJump(true);
  if (!payload.running && payload.code && !payload.forced) explainCrash(payload.id, payload.code);
  if (consoleView.id === payload.id) consoleHead();
});

// ---------------------------------------------------------------- the console

// What each game printed, kept here as it arrives so the console opens instantly. The launcher keeps the same lines,
// so a console opened later (or after a reload) fetches them once.
const KEEP_LINES = 5000;
const logs = new Map();
const consoleView = { id: null, filter: "all", query: "" };

function levelOf(line) {
  if (/\/(ERROR|FATAL)\]|^\s+at |^Caused by:|^[\w.$]+(Exception|Error)\b|BUILD FAILED|^FAILURE:|^> Task .*FAILED/.test(line)) return "error";
  if (/\/WARN\]|^warning:/i.test(line)) return "warn";
  if (/^\[[\d:]+\] \[Launcher\] /.test(line)) return "launcher";
  if (/^> Task |^> Configure|^BUILD SUCCESSFUL|actionable task/.test(line)) return "quiet";
  return "";
}

function shows(line) {
  const level = levelOf(line);
  if (consoleView.filter === "error" && level !== "error") return false;
  if (consoleView.filter === "warn" && level !== "error" && level !== "warn") return false;
  return !consoleView.query || line.toLowerCase().includes(consoleView.query);
}

function lineEl(line) {
  const level = levelOf(line);
  return h("div", level ? { class: `ln-${level}` } : {}, line);
}

function consoleHead() {
  const inst = state.instances.find((i) => i.id === consoleView.id);
  $("#console-of").textContent = inst ? inst.name : "";
  const busy = state.busy.get(consoleView.id);
  const el = $("#console-state");
  el.className = inst?.running ? "live" : busy ? "live live-gold" : "live live-off";
  el.replaceChildren(...(inst?.running || busy ? [h("span", { class: "dot" })] : []), inst?.running ? "Running" : busy ? busy.stage : "Not running");
}

function renderConsole() {
  const box = $("#console-lines");
  const lines = (logs.get(consoleView.id) || []).filter(shows);
  if (!lines.length) {
    const any = (logs.get(consoleView.id) || []).length;
    box.replaceChildren(h("div", { class: "console-empty" }, any ? "Nothing matches." : "Nothing yet. Press Play and the game's output shows up here as it happens."));
  } else {
    box.replaceChildren(...lines.map(lineEl));
  }
  box.scrollTop = box.scrollHeight;
  $("#console-latest").hidden = true;
}

async function openConsole(id, starting) {
  consoleView.id = id;
  if (!starting && !logs.has(id)) {
    try {
      logs.set(id, await invoke("get_game_log", { id }));
    } catch {
      logs.set(id, []);
    }
  }
  if (starting) logs.set(id, []);
  consoleHead();
  renderConsole();
  const dialog = $("#dlg-console");
  if (!dialog.open) dialog.showModal();
}

listen("game-log", ({ payload }) => {
  const list = payload.reset ? [] : logs.get(payload.id) || [];
  list.push(...payload.lines);
  if (list.length > KEEP_LINES) list.splice(0, list.length - KEEP_LINES);
  logs.set(payload.id, list);
  if (consoleView.id !== payload.id || !$("#dlg-console").open) return;
  if (payload.reset) return renderConsole();
  const box = $("#console-lines");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const fresh = payload.lines.filter(shows);
  if (!fresh.length) return;
  box.querySelector(".console-empty")?.remove();
  box.append(...fresh.map(lineEl));
  while (box.childElementCount > KEEP_LINES) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
  else $("#console-latest").hidden = false;
  consoleHead();
});

function wireConsole() {
  const box = $("#console-lines");
  box.addEventListener("scroll", () => {
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 40) $("#console-latest").hidden = true;
  });
  $("#console-latest").addEventListener("click", () => {
    box.scrollTop = box.scrollHeight;
    $("#console-latest").hidden = true;
  });
  $("#console-filter").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    pressed("#console-filter", b);
    consoleView.filter = b.dataset.f;
    renderConsole();
  });
  let timer;
  $("#console-search").addEventListener("input", (ev) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      consoleView.query = ev.target.value.trim().toLowerCase();
      renderConsole();
    }, 120);
  });
  $("#console-copy").addEventListener("click", async () => {
    const lines = (logs.get(consoleView.id) || []).filter(shows);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast(`Copied ${lines.length.toLocaleString()} ${lines.length === 1 ? "line" : "lines"}.`);
    } catch (err) {
      fail(err);
    }
  });
  $("#console-folder").addEventListener("click", () => openFolder(consoleView.id, "logs"));
}

// ---------------------------------------------------------------- the opening

// CSS plays it from the very first frame. This places the sparks, lets a click or key skip it, and tidies up.
function intro() {
  const el = $("#opening");
  const done = () => {
    el.remove();
    document.body.classList.remove("booting");
  };
  if (remember("intro") === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches) return done();
  // performance.now() counts from when the page began, which is when the CSS animations started.
  const since = performance.now();
  let seed = 11;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const sparks = $("#sparks");
  for (let i = 0; i < 16; i++) {
    const angle = (i / 16) * Math.PI * 2 + rand() * 0.35;
    const reach = 110 + rand() * 180;
    const delay = Math.max(0, 560 + rand() * 90 - since);
    // Squashed vertically to follow the tilt of the black hole's disk.
    sparks.append(h("span", {
      class: "spark",
      style: `--dx:${(Math.cos(angle) * reach).toFixed(1)}px;--dy:${(Math.sin(angle) * reach * 0.62).toFixed(1)}px;--s:${(2 + rand() * 2.4).toFixed(1)}px;animation-delay:${delay.toFixed(0)}ms`,
    }));
  }
  el.addEventListener("pointerdown", done, { once: true });
  const key = () => done();
  addEventListener("keydown", key, { once: true });
  setTimeout(() => {
    el.remove();
    removeEventListener("keydown", key);
  }, Math.max(0, 2800 - since));
  setTimeout(() => document.body.classList.remove("booting"), Math.max(0, 3400 - since));
}

async function init() {
  intro();
  setBackground("play");
  wire();
  wireConsole();
  try {
    [state.settings, state.accounts, state.ram, state.version, state.features] = await Promise.all([
      invoke("get_settings"), invoke("list_accounts"), invoke("system_memory_mb"), window.__TAURI__.app.getVersion(), invoke("features"),
    ]);
  } catch (err) {
    fail(err);
  }
  // CurseForge appears once this version of the launcher carries its own CurseForge key; until then, Modrinth only.
  if (!state.features?.curseforge) {
    state.features = { curseforge: false };
    state.mods.source = "modrinth";
    $("#mods-sources").textContent = "Modrinth";
  }
  renderWho();
  loadFace();
  await refresh();
  loadFriends(true).finally(() => partyLater(1500));
  setInterval(() => { if (state.view === "play" && !document.hidden && !bgMinimised) loadFriends(true); }, 60_000);
  // On a laptop with two graphics chips, Settings offers to start Minecraft on the fast one.
  invoke("gpus").then((g) => {
    if (!g.fast || !g.saving) return;
    $("#s-gpu-row").hidden = false;
    $("#s-gpu-note").textContent = `This PC has two graphics chips. Minecraft starts on the ${g.fast} instead of the ${g.saving}, for more frames per second. Windows' own setting for Java is left alone if you've set one.`;
  }).catch(() => {});
  if (OS === "mac") {
    $("label[for=s-tray]").textContent = "Wait in the menu bar while playing";
    $("label[for=s-tray]").nextElementSibling.textContent = "While a game runs, the launcher's window closes to a small icon in the menu bar and gives back most of the memory it uses. Click the icon to bring it back or to close a game. It comes back by itself when you quit.";
  }
  // Mods a moved instance is waiting for: looked up a little after opening, and every few hours.
  setTimeout(() => checkWaiting(false), 20_000);
  setInterval(() => checkWaiting(false), EVERY_FEW_HOURS);
  const first = current();
  if (first && !first.profile && !first.last_played) setTimeout(() => prefetch(first.id), 4000);
  $("#s-update").addEventListener("click", () => (update.ready ? installUpdate() : checkUpdate(true)));
  $("#update-pill").addEventListener("click", installUpdate);
  // While installing, the card can't be dismissed: the launcher is about to close for the installer.
  $("#dlg-update").addEventListener("cancel", (ev) => ev.preventDefault());
  setTimeout(() => checkUpdate(false), 3000);
  setInterval(() => { if (!update.ready) checkUpdate(false); }, EVERY_FEW_HOURS);
}

// ---------------------------------------------------------------- launcher updates

// The launcher looks for a newer version when it opens and every few hours after, and downloads it in the
// background. Once it's ready, a small Update button appears at the top right; pressing it shows a small Updating card
// while the new version installs out of sight, then the launcher reopens on it. Nothing installs by itself, so a game
// or a download is never cut off.
const update = { checking: false, ready: null, pct: 0 };
const EVERY_FEW_HOURS = 6 * 60 * 60 * 1000;

function updateRow() {
  const text = $("#s-update-text");
  const button = $("#s-update");
  if (update.ready) {
    text.textContent = `Version ${update.ready.version} is downloaded and ready.`;
    button.textContent = "Restart to update";
    button.classList.add("btn-gold");
    button.classList.remove("btn-line");
  } else if (update.checking) {
    text.textContent = update.pct ? `Downloading the new version: ${update.pct}%` : "Checking for a new version";
    button.textContent = "Checking";
  } else {
    text.textContent = update.note || "New versions download in the background. When one is ready, an Update button appears at the top right.";
    button.textContent = "Check now";
  }
  button.disabled = update.checking;
}

async function checkUpdate(manual) {
  if (update.checking) return;
  update.checking = true;
  update.pct = 0;
  updateRow();
  try {
    update.ready = await invoke("update_check");
    update.note = update.ready ? "" : `You have the newest version (v${state.version}).`;
    if (!update.ready && manual) toast("The launcher is up to date.");
  } catch (err) {
    update.note = "Couldn't reach the update server. It tries again next time the launcher opens.";
    if (manual) fail(err);
  }
  update.checking = false;
  updateRow();
  updatePill();
  if (update.ready && manual) toast(`Version ${update.ready.version} is ready. Press Update at the top right.`);
}

function updatePill() {
  const pill = $("#update-pill");
  pill.hidden = !update.ready;
  if (update.ready) pill.title = `Version ${update.ready.version} is ready to install`;
}

async function installUpdate() {
  if (!update.ready) return;
  if (state.instances.some((i) => i.running)) {
    const yes = await ask("Update while playing?", "The game keeps running, but the launcher closes for a moment, so its console stops showing this game's output.", "Update now");
    if (!yes) return;
  }
  const card = $("#dlg-update");
  $("#updating-version").textContent = `Version ${update.ready.version}`;
  $("#updating-notes").textContent = update.ready.notes || "";
  $("#updating-state").textContent = "Installing. The launcher reopens in a moment.";
  card.showModal();
  // Long enough to read, then the installer takes over; the launcher closes for it and reopens when it's done.
  await new Promise((r) => setTimeout(r, 1400));
  try {
    await invoke("update_install");
  } catch (err) {
    card.close();
    update.ready = null;
    updateRow();
    updatePill();
    fail(err);
  }
}

listen("update", ({ payload }) => {
  update.pct = payload.total ? Math.floor((payload.done / payload.total) * 100) : 0;
  updateRow();
});

init();

// ---------------------------------------------------------------- the instance screen (double-click an instance)

const IKIND = { mod: "Mods", resourcepack: "Resource packs", shader: "Shaders", datapack: "Data packs" };
const PAGE = 20;
const ins = { id: "", tab: "content", kind: "all", query: "", sort: "az", page: 0, items: [], rel: "", exportConfig: true, exporting: false };
const insInst = () => state.instances.find((i) => i.id === ins.id);

function whenAgo(seconds) {
  if (!seconds) return "";
  let d = Math.round(seconds - Date.now() / 1000);
  if (Math.abs(d) < 60) return "just now";
  d = Math.round(d / 60);
  for (const [n, unit] of [[60, "minute"], [24, "hour"], [7, "day"], [4.35, "week"], [12, "month"]]) {
    if (Math.abs(d) < n) return relative.format(d, unit);
    d = Math.round(d / n);
  }
  return relative.format(d, "year");
}

function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
}

async function openInstance(id) {
  Object.assign(ins, { id, tab: "content", kind: "all", query: "", page: 0, rel: "", items: [], pack: null, openWorld: "", shareCode: null });
  $("#dlg-inst").showModal();
  renderInst();
  loadPackStatus();
  await loadInstContent();
  if (ins.tab === "content") renderInst();
}

async function loadInstContent() {
  const [mods, packs] = await Promise.all([
    invoke("list_mods", { instance: ins.id }).catch(() => []),
    invoke("list_datapacks", { instance: ins.id }).catch(() => []),
  ]);
  ins.items = [...mods, ...packs];
}

function renderInst() {
  const inst = insInst();
  if (!inst) return $("#dlg-inst").close();
  const busy = state.busy.get(inst.id);
  $("#inst-head").replaceChildren(
    h("div", { class: "inst-art", style: `background-image:url("img/${inst.loader}-sm.jpg")`, "aria-hidden": "true" }),
    h("div", { class: "inst-name" }, h("h2", { id: "inst-title" }, inst.name), h("p", {}, versionLine(inst))),
    h("div", { class: "inst-actions" },
      inst.running ? h("span", { class: "live" }, h("span", { class: "dot" }), "Playing")
        : h("button", { class: "btn btn-gold", disabled: !!busy, onclick: () => play(inst.id) }, icon("play"), busy ? "Getting ready" : "Play"),
      h("button", { class: "tool", title: "Open folder", "aria-label": "Open folder", onclick: () => openFolder(inst.id, "") }, icon("folder")),
      h("button", { class: "tool", title: "Close", "aria-label": "Close", onclick: () => $("#dlg-inst").close() }, icon("close"))));
  for (const b of $$("#inst-tabs button")) b.setAttribute("aria-current", String(b.dataset.t === ins.tab));
  const box = $("#inst-body");
  if (ins.tab === "content") renderContent(box);
  else if (ins.tab === "files") renderFiles(box);
  else if (ins.tab === "worlds") renderWorlds(box);
  else if (ins.tab === "share") renderShare(box);
  else renderOptions(box);
}

// ---- Content: everything installed, searchable, filtered by kind, a page at a time

function renderContent(box) {
  const q = ins.query.trim().toLowerCase();
  const count = (k) => ins.items.filter((x) => k === "all" || x.kind === k).length;
  let list = ins.items.filter((x) => (ins.kind === "all" || x.kind === ins.kind) &&
    (!q || `${x.title} ${x.file} ${x.description} ${x.authors}`.toLowerCase().includes(q)));
  const by = (x) => x.title.toLowerCase();
  if (ins.sort === "az") list.sort((a, b) => by(a).localeCompare(by(b)));
  else if (ins.sort === "za") list.sort((a, b) => by(b).localeCompare(by(a)));
  else list.sort((a, b) => Number(b.enabled) - Number(a.enabled) || by(a).localeCompare(by(b)));
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  ins.page = Math.min(ins.page, pages - 1);
  const shown = list.slice(ins.page * PAGE, ins.page * PAGE + PAGE);

  const search = h("label", { class: "search" }, icon("search"),
    h("input", { type: "search", value: ins.query, placeholder: `Search ${ins.items.length} projects...`, "aria-label": "Search", autocomplete: "off", spellcheck: "false",
      oninput: (ev) => { ins.query = ev.target.value; ins.page = 0; renderContent(box); setTimeout(() => { const i = $("#inst-body input[type=search]"); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }); } }));
  const sort = h("label", { class: "inline glass sort" }, h("span", {}, "Sort"),
    h("select", { "aria-label": "Sort", onchange: (ev) => { ins.sort = ev.target.value; renderContent(box); } },
      ...[["az", "Name (A-Z)"], ["za", "Name (Z-A)"], ["on", "Switched on first"]].map(([v, t]) => h("option", { value: v, selected: ins.sort === v }, t))));
  const add = h("button", { class: "btn btn-line", onclick: () => { $("#dlg-inst").close(); state.mods.instance = ins.id; show("mods"); } }, icon("plus"), "Add content");
  const chips = h("div", { class: "ichips", role: "group", "aria-label": "Show" },
    ...["all", "mod", "resourcepack", "shader", "datapack"].map((k) => h("button", {
      class: "chip", type: "button", "aria-pressed": String(ins.kind === k), onclick: () => { ins.kind = k; ins.page = 0; renderContent(box); },
    }, k === "all" ? "All" : IKIND[k], h("span", { class: "n" }, String(count(k))))));

  const rows = shown.length
    ? h("div", { class: "ilist" }, ...shown.map(contentRow))
    : empty(!ins.items.length ? "Nothing installed in this instance yet." : q ? "Nothing matches." : `No ${(IKIND[ins.kind] || "content").toLowerCase()} in this instance.`,
        !ins.items.length ? "Add content" : null, () => add.click());
  box.replaceChildren(...[packBanner(), h("div", { class: "ibar" }, search, sort, add), chips, rows, pager(pages, box)].filter(Boolean));
}

function contentRow(x) {
  const sub = [x.description, x.authors ? `by ${x.authors}` : ""].filter(Boolean).join("  ·  ");
  return h("div", { class: x.enabled ? "irow" : "irow is-off", title: x.file },
    thumb(x.icon, x.title, "thumb-sm"),
    h("div", { class: "irow-main" },
      h("div", { class: "irow-title" }, h("span", {}, x.title), x.version ? h("span", { class: "ver" }, x.version) : null, h("span", { class: "kind" }, IKIND[x.kind] || "")),
      sub ? h("div", { class: "irow-sub" }, sub) : null),
    h("div", { class: "irow-side" },
      h("label", { class: "switch", title: x.enabled ? "On" : "Off" },
        h("input", { type: "checkbox", checked: x.enabled, "aria-label": `${x.title} on`, onchange: () => toggleContent(x) }), h("span")),
      h("button", { class: "tool tool-bad", title: "Remove", "aria-label": `Remove ${x.title}`, onclick: () => removeContent(x) }, icon("trash"))));
}

function pager(pages, box) {
  if (pages <= 1) return null;
  const go = (p) => { ins.page = p; renderContent(box); $("#inst-body").scrollTop = 0; };
  const nums = [];
  for (let p = 0; p < pages; p++) {
    if (p === 0 || p === pages - 1 || Math.abs(p - ins.page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== -1) nums.push(-1);
  }
  return h("nav", { class: "pager", "aria-label": "Pages" },
    h("button", { class: "tool", disabled: ins.page === 0, "aria-label": "Previous page", onclick: () => go(ins.page - 1) }, "‹"),
    ...nums.map((p) => (p < 0 ? h("span", { class: "gap" }, "…")
      : h("button", { class: "pg", "aria-current": String(p === ins.page), onclick: () => go(p) }, String(p + 1)))),
    h("button", { class: "tool", disabled: ins.page === pages - 1, "aria-label": "Next page", onclick: () => go(ins.page + 1) }, "›"));
}

async function toggleContent(x) {
  try {
    if (x.kind === "datapack") await invoke("toggle_datapack", { instance: ins.id, file: x.file });
    else await invoke("toggle_mod", { instance: ins.id, kind: x.kind, file: x.file });
  } catch (err) {
    fail(err);
  }
  await loadInstContent();
  renderInst();
}

async function removeContent(x) {
  if (!(await ask(`Remove ${x.title}?`, "The file is deleted from this instance. You can install it again any time.", "Remove"))) return;
  try {
    if (x.kind === "datapack") await invoke("remove_datapack", { instance: ins.id, file: x.file });
    else await invoke("remove_mod", { instance: ins.id, kind: x.kind, file: x.file });
    toast(`Removed ${x.title}.`);
  } catch (err) {
    fail(err);
  }
  await loadInstContent();
  renderInst();
}

// ---- Files: the instance's game folder, one folder at a time

async function renderFiles(box) {
  const rel = ins.rel;
  let list = [];
  try {
    list = await invoke("list_dir", { instance: ins.id, rel });
  } catch (err) {
    ins.rel = "";
    return box.replaceChildren(empty(String(err), "Back to the top", () => renderFiles(box)));
  }
  if (ins.tab !== "files" || ins.rel !== rel) return;
  const parts = rel ? rel.split("/") : [];
  const crumbs = h("div", { class: "crumbs" },
    h("button", { class: "linkish", onclick: () => { ins.rel = ""; renderFiles(box); } }, insInst()?.name || "Game folder"),
    ...parts.flatMap((p, i) => [h("span", { class: "sep" }, "/"),
      h("button", { class: "linkish", onclick: () => { ins.rel = parts.slice(0, i + 1).join("/"); renderFiles(box); } }, p)]));
  const open = h("button", { class: "btn btn-line", onclick: () => invoke("open_dir", { instance: ins.id, rel }).catch(fail) }, icon("folder"), `Open in ${FILES}`);
  const rows = list.length
    ? h("div", { class: "ilist flist" }, ...list.map((f) => h("div", {
        class: f.dir ? "frow is-dir" : "frow",
        onclick: f.dir ? () => { ins.rel = rel ? `${rel}/${f.name}` : f.name; renderFiles(box); } : null,
      }, icon(f.dir ? "folder" : "file"), h("span", { class: "fname" }, f.name),
        h("span", { class: "fmeta" }, f.dir ? "" : size(f.size)), h("span", { class: "fmeta" }, whenAgo(f.modified)))))
    : empty("This folder is empty.");
  box.replaceChildren(h("div", { class: "ibar" }, crumbs, open), rows);
}

// ---- Worlds: the instance's saves

async function renderWorlds(box) {
  let list = [];
  try {
    list = await invoke("list_worlds", { instance: ins.id });
  } catch (err) {
    return box.replaceChildren(empty(String(err)));
  }
  if (ins.tab !== "worlds") return;
  if (!list.length) return box.replaceChildren(empty("No worlds yet. Make one in Singleplayer and it shows up here."));
  const open = list.find((w) => w.id === ins.openWorld);
  const backups = open ? await backupList(open, box) : null;
  if (ins.tab !== "worlds") return;
  box.replaceChildren(h("div", { class: "wgrid" }, ...list.map((w) => h("article", { class: w === open ? "world is-open" : "world" },
    thumb(w.icon, w.id, "thumb-lg"),
    h("div", { class: "world-main" }, h("h3", {}, w.id),
      h("p", {}, [w.modified ? `Played ${whenAgo(w.modified)}` : "", w.packs ? `${w.packs} data pack${w.packs === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "))),
    h("div", { class: "world-tools" },
      h("button", { class: w === open ? "tool is-on" : "tool", title: "Backups", "aria-label": `Backups of ${w.id}`, "aria-expanded": String(w === open), onclick: () => toggleBackups(w, box) }, icon("history")),
      h("button", { class: "tool", title: "Open folder", "aria-label": `Open ${w.id}'s folder`, onclick: () => invoke("open_world", { instance: ins.id, id: w.id }).catch(fail) }, icon("folder")),
      h("button", { class: "tool tool-bad", title: "Delete", "aria-label": `Delete ${w.id}`, onclick: () => deleteWorld(w, box) }, icon("trash"))),
    w === open ? backups : null))));
}

async function deleteWorld(w, box) {
  if (!(await ask(`Delete ${w.id}?`, `The world goes to the ${BIN}, so you can still get it back from there.`, "Delete"))) return;
  try {
    await invoke("delete_world", { instance: ins.id, id: w.id });
    toast(`${w.id} is in the ${BIN}.`);
  } catch (err) {
    fail(err);
  }
  renderWorlds(box);
}

// ---- Share: the instance as a .mrpack file for a friend

function renderShare(box) {
  const inst = insInst();
  const mods = ins.items.filter((x) => x.kind === "mod" && x.enabled).length;
  box.replaceChildren(h("div", { class: "share" },
    h("div", { class: "share-icon", "aria-hidden": "true" }, icon("share")),
    h("h3", {}, `Share ${inst.name}`),
    h("p", { class: "lede" }, `Saves this instance as a .mrpack file in your Downloads: ${versionLine(inst)}${mods ? `, with its ${mods} mod${mods === 1 ? "" : "s"}` : ""}. Send the file to a friend; in the Anti Horizon Launcher they press Import .mrpack on the Play page (the Modrinth app opens it too) and get the same game.`),
    h("label", { class: "check" }, h("input", { type: "checkbox", checked: ins.exportConfig, onchange: (ev) => (ins.exportConfig = ev.target.checked) }),
      h("span", {}, "Include settings: the config folder, video options and server list")),
    h("button", { class: "btn btn-gold btn-lg", disabled: ins.exporting, onclick: () => exportPack(box) }, icon("download"), ins.exporting ? "Saving" : "Export .mrpack"),
    h("p", { class: "share-note" }, "Worlds aren't included. Mods from Modrinth are listed by their download link; anything else goes inside the file."),
    shareCodeBox(box)));
}

async function exportPack(box) {
  ins.exporting = true;
  renderShare(box);
  try {
    const path = await invoke("export_mrpack", { instance: ins.id, withConfig: ins.exportConfig });
    toast(`Saved ${path.split(/[\\/]/).pop()} in Downloads.`, "good");
  } catch (err) {
    fail(err);
  }
  ins.exporting = false;
  if (ins.tab === "share") renderShare(box);
}

async function importPack(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  toast(`Setting up ${file.name.replace(/\.(mrpack|zip)$/, "")}...`);
  try {
    const result = await invoke("import_mrpack", new Uint8Array(await file.arrayBuffer()));
    state.selected = result.instance.id;
    remember("selected", result.instance.id);
    await refresh();
    toast(`${result.instance.name} is ready. Minecraft downloads the first time you press Play.`, "good");
  } catch (err) {
    fail(err);
  }
}

// ---------------------------------------------------------------- the Cosmetics tab

// A 3D preview on the left (drag to turn it); on the right, the capes, wings and head pieces to pick from. Nothing
// changes for other players until Save, which keeps it with the Anti-Horizon cosmetics service.
const cos = {
  catalog: null, saved: {}, look: {}, name: null, tab: "cape", busy: false, error: "", skin: "", slim: false, viewer: null,
  owned: [], store: null,
};
const COS_TABS = [["cape", "Capes"], ["wings", "Wings"], ["head", "Hats"], ["emotes", "Emotes"], ["presets", "Presets"]];
// Collection names come with the catalog; cos.set picks one per tab.
const cosSet = {};
const STORE_URL = "https://anti-horizon.com/store/";
const COS_ABOUT = {
  angel: "Moon-white wings on a silver frame",
  aurora: "Deep green sails edged in northern-lights violet",
  autumn: "Rust and amber, like a forest in October",
  drake: "Blood-red dragon wings with black bones",
  frost: "Ice-blue wings that look cut from a glacier",
  gold: "Burnished gold wings with a claw at each tip",
  horizon: "Black as a black hole, rimmed with glowing gold",
  nebula: "A violet night sky full of shining stars",
  phoenix: "Wings of fire that burn brighter toward the tips",
  void: "Deep navy wings, scattered with stars",
  amethyst: "Violet crystal wings that shed sparks",
  dragon: "Dragon black, with magenta sparks drifting off",
  endstone: "Pale end stone in a dark obsidian frame",
  pearl: "Ender pearl green, glowing along the edges",
  purpur: "Purpur pink, tile by tile",
  shulker: "Shulker purple with little golden lights",
  blub: "Sky-blue wings on a silver frame",
  carapace: "Sand and bark, patterned like a moth",
  ichor: "Colours that shift and flow while you watch",
  "sift-blossom": "Cherry-blossom pink on silver",
  "sift-gate": "Dark teal with pink lights, like a gate at night",
  "singers-meadow": "Meadow green with yellow fireflies",
  snowfall: "Soft white feathers with snow drifting off",
  evergreen: "Pine branches on a bark frame, dusted with snow",
  "northern-lights": "Violet and green light that slowly shifts",
  halo: "A glowing white ring above your head",
  accretion: "A black hole's disk, turning around your head",
  orbit: "Three little worlds circling your head",
  starlight: "A ring of twinkling stars",
  singularity: "A tiny black hole floating above you",
  horns: "Curved void horns with glowing tips",
  ears: "Fox ears, soft and orange",
  wizard: "A tall starry hat with a glowing tip",
  antlers: "Antlers on a red band, strung with blinking lights",
  "frost-crown": "A crown of ice spikes with snow drifting round it",
  "snow-globe": "A snow globe floating above you, snow falling inside",
};
/** Whether this account may wear it: capes always; others if free, unlocked by a goal, or owned. */
function cosWearable(kind, id) {
  if (!id || kind === "cape") return true;
  if (cos.owned.some((o) => o.slot === kind && o.id === id)) return true;
  const st = cos.store?.items?.[kind]?.find((x) => x.id === id);
  if (!st) return false;
  return st.status === "free" || (st.status === "goal" && st.reached);
}
function cosTag(kind, id) {
  if (kind === "cape" || cosWearable(kind, id)) return null;
  const st = cos.store?.items?.[kind]?.find((x) => x.id === id);
  if (!st) return h("span", { class: "cos-lock" }, "Store");
  return h("span", { class: "cos-lock" }, st.status === "paid" ? `A$${(st.price / 100).toFixed(2)}` : st.status === "goal" ? "Goal" : "Locked");
}
const sameLook = (a, b) => ["cape", "wings", "head"].every((k) => (a[k] || null) === (b[k] || null));

async function enterCosmetics() {
  Object.assign(cos, { busy: true, error: "" });
  renderCosmetics();
  const [catalog, mine, profile] = await Promise.allSettled([
    cos.catalog ? Promise.resolve(cos.catalog) : fetch("cosmetics/catalog.json").then((r) => r.json()),
    invoke("cosmetics_get"),
    state.accounts.some((a) => a.selected) ? invoke("get_profile") : Promise.reject(new Error("no account")),
  ]);
  cos.catalog = catalog.status === "fulfilled" ? catalog.value : { cape: [], wings: [], head: [] };
  if (mine.status === "fulfilled") {
    cos.name = mine.value.name;
    const l = mine.value.look;
    cos.saved = { cape: l.cape || null, wings: l.wings || null, head: l.head || null };
    cos.look = { ...cos.saved };
    cos.owned = Array.isArray(mine.value.owned) ? mine.value.owned : [];
    cos.store = mine.value.store || null;
    if (mine.value.problem) cos.error = `Your purchases can't show: ${mine.value.problem}`;
  } else {
    cos.name = state.accounts.find((a) => a.selected)?.name || null;
    cos.error = String(mine.reason);
  }
  if (profile.status === "fulfilled") {
    cos.skin = profile.value.skin;
    cos.slim = profile.value.variant === "slim";
  } else {
    cos.skin = Preview3D.mannequin();
    cos.slim = false;
  }
  cos.presets = await invoke("presets_list").catch(() => cos.presets || []);
  cos.emotes = cos.emotes || (await fetch("cosmetics/emotes.json").then((r) => r.json()).then((j) => j.emotes).catch(() => []));
  cos.busy = false;
  renderCosmetics();
}

function cosPick(kind, id) {
  cos.look = { ...cos.look, [kind]: id || null };
  cos.viewer?.set(cos.skin, cos.slim, cos.look);
  renderCosmetics(true);
}

async function saveCosmetics() {
  if (!cos.name) return addAccount();
  cos.busy = true;
  cos.error = "";
  renderCosmetics(true);
  try {
    const done = await invoke("cosmetics_set", { look: { cape: cos.look.cape || null, wings: cos.look.wings || null, head: cos.look.head || null } });
    cos.saved = { cape: done.look.cape || null, wings: done.look.wings || null, head: done.look.head || null };
    cos.look = { ...cos.saved };
    if (Array.isArray(done.owned) && done.owned.length) cos.owned = done.owned;
    toast(done.shared ? "Saved. Everyone with the Anti-Horizon client sees it on you now." : "Saved. It's on you in your game now.");
  } catch (err) {
    cos.error = String(err);
  }
  cos.busy = false;
  renderCosmetics(true);
}

/** `keepStage` leaves the 3D preview running instead of making a new one. */
function renderCosmetics(keepStage) {
  const body = $("#cos-body");
  if (!cos.catalog) return body.replaceChildren(h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Getting your cosmetics"));

  let stage = body.querySelector(".cos-stage");
  if (!keepStage || !stage) {
    const canvas = h("canvas", { class: "cos-preview", width: "560", height: "880", "aria-label": "Preview: drag to turn" });
    const fly = h("button", { class: "cos-fly", type: "button", "aria-pressed": "false", hidden: true, onclick: () => {
      if (!cos.viewer) return;
      cos.viewer.flying = !cos.viewer.flying;
      fly.setAttribute("aria-pressed", String(cos.viewer.flying));
      fly.textContent = cos.viewer.flying ? "Flying" : "Fly";
    } }, "Fly");
    stage = h("div", { class: "skin-stage cos-stage" }, canvas, fly, h("span", { class: "cos-hint" }, "Drag to turn"));
    try {
      cos.viewer = new Preview3D.Viewer(canvas, { catalog: cos.catalog, video: clipUrl });
      cos.viewer.onEmoteEnd = () => { if (cos.tab === "emotes") renderCosmetics(true); };
      cos.viewer.set(cos.skin, cos.slim, cos.look);
      cos.viewer.run();
    } catch {
      stage.replaceChildren(empty("The 3D preview needs WebGL, which this PC's graphics driver turned off."));
    }
  }
  // Wings made to fly can be seen flying.
  const flyBtn = stage.querySelector(".cos-fly");
  if (flyBtn) flyBtn.hidden = !(cos.viewer && cos.look.wings && cos.viewer.rigged.has(cos.look.wings));
  const changed = !sameLook(cos.look, cos.saved);
  // Something picked that this account doesn't own yet: it can be tried on here, and bought in the store.
  const locked = ["wings", "head"].map((k) => [k, cos.look[k]]).filter(([k, id]) => id && !cosWearable(k, id));
  const wearing = ["cape", "wings", "head"].map((k) => cos.catalog[k].find((c) => c.id === cos.look[k])?.name).filter(Boolean);
  const left = h("div", { class: "skin-left" },
    stage,
    h("p", { class: "skin-who" }, cos.name ? h("span", {}, cos.name, h("small", {}, changed ? "Not saved yet" : "Wearing now")) : h("span", {}, "Preview", h("small", {}, "Add an account to wear them"))),
    h("p", { class: "cos-wearing" }, wearing.length ? wearing.join(" · ") : "Nothing on"),
    cos.error ? h("p", { class: "form-error", role: "alert" }, cos.error) : null,
    locked.length
      ? h("button", { class: "btn btn-gold btn-lg", onclick: () => invoke("open_url", { url: `${STORE_URL}#${locked[0][0]}-${locked[0][1]}` }).catch(() => {}) }, icon("download"), "Get it in the store")
      : cos.name
        ? h("button", { class: "btn btn-gold btn-lg", disabled: !changed || cos.busy, onclick: saveCosmetics }, icon("check"), cos.busy ? "Saving" : "Save cosmetics")
        : h("button", { class: "btn btn-gold btn-lg", onclick: addAccount }, icon("plus"), "Add account"),
    locked.length ? h("p", { class: "cos-note" }, "You're trying on something you don't own yet. Once you have it, it unlocks here.") : null,
    changed && !cos.busy ? h("button", { class: "btn-text", onclick: () => { cos.look = { ...cos.saved }; cos.viewer?.set(cos.skin, cos.slim, cos.look); renderCosmetics(true); } }, "Undo changes") : null);

  const tabs = h("nav", { class: "glass itabs skin-tabs", "aria-label": "Cosmetics" },
    ...COS_TABS.map(([k, t]) => h("button", { type: "button", "aria-current": String(cos.tab === k), onclick: () => {
      // Leaving Presets puts back what's actually picked in the preview.
      if (cos.tab === "presets" && k !== "presets") cos.viewer?.set(cos.skin, cos.slim, cos.look);
      cos.tab = k;
      renderCosmetics(true);
    } }, t)));
  const all = cos.catalog[cos.tab] || [];
  const sets = cos.tab === "cape" ? [] : [...new Set(all.map((c) => c.set).filter(Boolean))];
  if (cosSet[cos.tab] && !sets.includes(cosSet[cos.tab])) cosSet[cos.tab] = null;
  const items = all.filter((c) => !cosSet[cos.tab] || c.set === cosSet[cos.tab]);
  const setName = (id) => (cos.catalog.sets || {})[id] || id;
  const card = (id, name, about, picture) => h("div", { class: (cos.look[cos.tab] || null) === id ? "cos-card is-picked" : "cos-card" },
    h("button", { class: "cos-pick", type: "button", "aria-pressed": String((cos.look[cos.tab] || null) === id), onclick: () => cosPick(cos.tab, id) },
      h("span", { class: `cos-pic cos-pic-${cos.tab}` }, picture, cos.catalog[cos.tab]?.find((c) => c.id === id)?.clip ? h("span", { class: "live-tag" }, "Live") : null, id ? cosTag(cos.tab, id) : null),
      h("strong", {}, name),
      about ? h("small", {}, about) : null));
  const picture = (c) => cos.tab === "cape" ? h("img", { src: `cosmetics/cape/${c.id}-face-far.png`, alt: "" })
    : cos.tab === "wings" ? h("img", { src: `cosmetics/thumb/wings-${c.id}.png`, alt: "" })
    : h("img", { src: `cosmetics/thumb/head-${c.id}.png`, alt: "" });
  const chips = sets.length > 1 ? h("div", { class: "cos-filter", role: "group", "aria-label": "Collections" },
    [[null, "All", all.length], ...sets.map((id) => [id, setName(id), all.filter((c) => c.set === id).length])].map(([id, label, n]) =>
      h("button", { type: "button", "aria-pressed": String((cosSet[cos.tab] || null) === id), onclick: () => { cosSet[cos.tab] = id; renderCosmetics(true); } }, label, h("small", {}, String(n))))) : null;
  const grid = h("div", { class: `cos-grid cos-grid-${cos.tab}` },
    chips,
    card(null, "None", "", h("span", { class: "cos-none", "aria-hidden": "true" }, icon("close"))),
    ...items.flatMap((c, i) => {
      const card1 = card(c.id, c.name, COS_ABOUT[c.id] || c.about || "", picture(c));
      if (cos.tab === "cape" || !c.set || c.set === items[i - 1]?.set) return [card1];
      const n = items.filter((x) => x.set === c.set).length;
      return [h("div", { class: "cos-set" }, h("strong", {}, setName(c.set)), h("small", {}, `${n} ${cos.tab === "head" ? "hats" : "wings"}`)), card1];
    }));
  const note = h("p", { class: "cos-note" }, cos.tab === "emotes"
    ? "Free for everyone. In game, hold G and point at one; others with the Anti-Horizon client on the server see it."
    : cos.tab === "cape"
    ? "Free. Seen by everyone who plays with the Anti-Horizon client, on any server."
    : h("span", {}, "Seen by everyone who plays with the Anti-Horizon client. Some are free; others are in the ", h("a", { href: "#", onclick: (e) => { e.preventDefault(); invoke("open_url", { url: STORE_URL }).catch(() => {}); } }, "store"), "."));
  body.replaceChildren(left, h("div", { class: "skin-right" }, tabs, h("div", { class: "skin-pane" }, cos.tab === "presets" ? presetsPane() : cos.tab === "emotes" ? emotesPane() : grid), cos.tab === "presets" ? null : note));
}

/** The Emotes tab: each emote plays on the preview, as it does in game. */
function emotesPane() {
  const now = cos.viewer?.playing();
  return h("div", { class: "emote-grid" }, ...(cos.emotes || []).map((e) => h("button", {
    class: now === e ? "emote-card is-playing" : "emote-card", type: "button", "aria-pressed": String(now === e),
    onclick: () => { cos.viewer?.play(e); renderCosmetics(true); },
  }, h("strong", {}, e.name), h("small", {}, now === e && e.loop ? "Click to stop" : e.loop ? "Keeps going" : `${e.length} s`))));
}

// ---------------------------------------------------------------- the Skins tab

// The preview on the left shows whatever is picked; the right picks it: Minecraft's default skins, the player's skin
// packs, or a PNG of their own. Nothing changes on the account until Save.
const skin = {
  profile: null, url: "", bytes: null, variant: "classic", busy: false, error: "",
  tab: "default", defaults: null, packs: [], picked: "", fromUpload: false, keep: true,
};

const ascii = (s) => s.replace(/[^\x20-\x7E]/g, "_");

function openSkin() {
  closeAcctMenu();
  show("skins");
}

/** Loads the selected account's skin and the library each time the tab opens (it may have changed elsewhere). */
async function enterSkins() {
  if (!state.accounts.some((a) => a.selected)) {
    skin.profile = null;
    return $("#skin-body").replaceChildren(empty("Sign in first: skins belong to your Microsoft account.", "Add account", addAccount));
  }
  Object.assign(skin, { profile: null, url: "", bytes: null, busy: true, error: "", picked: "", fromUpload: false });
  renderSkin();
  const [p, defaults, packs] = await Promise.allSettled([
    invoke("get_profile"),
    skin.defaults ? Promise.resolve(skin.defaults) : invoke("default_skins"),
    invoke("skin_packs"),
  ]);
  if (p.status === "fulfilled") {
    skin.profile = p.value;
    skin.url = p.value.skin;
    skin.variant = p.value.variant;
  } else {
    skin.error = String(p.reason);
  }
  skin.defaults = defaults.status === "fulfilled" ? defaults.value : [];
  skin.packs = packs.status === "fulfilled" ? packs.value : [];
  skin.busy = false;
  renderSkin();
}

function renderSkin() {
  const body = $("#skin-body");
  if (skin.error && !skin.profile) return body.replaceChildren(empty(skin.error));
  if (!skin.profile) return body.replaceChildren(h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Getting your skin"));

  // ---- left: the preview and what to do with it
  const canvas = h("canvas", { class: "skin-preview", width: "224", height: "448", "aria-label": "Skin preview" });
  if (skin.url) drawSkin(canvas, skin.url, skin.variant === "slim");
  const changed = !!skin.bytes || skin.variant !== skin.profile.variant;
  const capes = skin.profile.capes;
  const left = h("div", { class: "skin-left" },
    h("div", { class: "skin-stage" }, canvas),
    h("p", { class: "skin-who" }, skin.picked ? h("span", {}, skin.picked) : h("span", {}, skin.profile.name, h("small", {}, "Wearing now"))),
    h("div", { class: "seg seg-wide", role: "group", "aria-label": "Arms" },
      ...[["classic", "Classic arms"], ["slim", "Slim arms"]].map(([v, t]) => h("button", { type: "button", "aria-pressed": String(skin.variant === v), onclick: () => setArms(v) }, t))),
    capes.length ? h("div", { class: "cape-list", role: "group", "aria-label": "Cape" },
      h("button", { class: "chip", type: "button", "aria-pressed": String(!capes.some((c) => c.active)), disabled: skin.busy, onclick: () => wearCape("") }, "No cape"),
      ...capes.map((c) => h("button", { class: "chip", type: "button", "aria-pressed": String(c.active), disabled: skin.busy, onclick: () => wearCape(c.id) }, c.alias))) : null,
    skin.error ? h("p", { class: "form-error", role: "alert" }, skin.error) : null,
    h("button", { class: "btn btn-gold btn-lg", disabled: !changed || skin.busy, onclick: saveSkin }, icon("check"), skin.busy ? "Saving" : "Save skin"),
    h("button", { class: "btn-text", disabled: skin.busy, onclick: resetSkin }, "Back to the default skin"));

  // ---- right: where to pick a skin from
  const tabs = h("nav", { class: "glass itabs skin-tabs", "aria-label": "Skins" },
    ...[["default", "Default skins"], ["packs", "Skin packs"], ["upload", "Upload"]].map(([k, t]) =>
      h("button", { type: "button", "aria-current": String(skin.tab === k), onclick: () => { skin.tab = k; renderSkin(); } }, t)));
  let pane;
  if (skin.tab === "default") {
    const style = skin.variant === "slim" ? "slim" : "classic";
    const list = (skin.defaults || []).filter((d) => d.variant === style);
    pane = list.length
      ? h("div", { class: "skin-grid" }, ...list.map((d) => skinCard(d, () => choose(d.data, d.variant, d.name))))
      : empty("The default skins come from Minecraft itself. Press Play on any instance once and they show up here.");
  } else if (skin.tab === "packs") {
    pane = h("div", { class: "packs" },
      h("button", { class: "btn btn-line", onclick: () => $("#skin-pack-file").click() }, icon("plus"), "Import a skin pack (.zip)"),
      ...(skin.packs.length ? skin.packs.map((p) => h("section", { class: "pack" },
        h("div", { class: "pack-head" }, h("h3", {}, p.name), h("span", { class: "count" }, String(p.skins.length)),
          h("button", { class: "tool tool-bad", title: "Delete pack", "aria-label": `Delete ${p.name}`, onclick: () => deletePack(p) }, icon("trash"))),
        h("div", { class: "skin-grid" }, ...p.skins.map((s) => skinCard(s, () => choose(s.data, "", s.name), () => deleteLibSkin(p, s))))))
        : [empty("No skin packs yet. Import a .zip of skins, or upload one: uploads are kept in My skins.")]));
  } else {
    pane = h("div", { class: "upload" },
      h("button", { class: "drop", type: "button", onclick: () => $("#skin-file").click() },
        icon("download"), h("strong", {}, "Choose a skin"), h("span", {}, "A PNG, 64 by 64 pixels: the kind every skin site gives you")),
      h("label", { class: "check" }, h("input", { type: "checkbox", checked: skin.keep, onchange: (ev) => (skin.keep = ev.target.checked) }),
        h("span", {}, "Keep it in My skins, so it's one click away next time")));
  }
  body.replaceChildren(left, h("div", { class: "skin-right" }, tabs, h("div", { class: "skin-pane" }, pane)));
}

function skinCard(s, onPick, onDelete) {
  const c = h("canvas", { class: "skin-thumb", width: "64", height: "128", "aria-hidden": "true" });
  (s.variant ? Promise.resolve(s.variant === "slim") : slimOf(s.data)).then((slim) => drawSkin(c, s.data, slim));
  return h("div", { class: skin.url === s.data ? "skin-card is-picked" : "skin-card" },
    h("button", { class: "skin-pick", type: "button", title: s.name, onclick: onPick }, c, h("span", {}, s.name)),
    onDelete ? h("button", { class: "skin-x", type: "button", title: "Remove", "aria-label": `Remove ${s.name}`, onclick: onDelete }, icon("close", "i-sm")) : null);
}

async function choose(dataUrl, variant, name, fromUpload = false) {
  skin.url = dataUrl;
  skin.bytes = dataUrlBytes(dataUrl);
  skin.picked = name;
  skin.fromUpload = fromUpload;
  skin.variant = variant || ((await slimOf(dataUrl)) ? "slim" : "classic");
  skin.error = "";
  renderSkin();
}

/** Switching arms on a default skin switches to that character's other version. */
function setArms(v) {
  skin.variant = v;
  const d = (skin.defaults || []).find((x) => x.data === skin.url);
  const twin = d && (skin.defaults || []).find((x) => x.name === d.name && x.variant === v);
  if (twin) return choose(twin.data, twin.variant, twin.name);
  renderSkin();
}

/** A skin with slim arms leaves the outer column of its right arm empty. */
async function slimOf(url) {
  try {
    const img = await loadImage(url);
    if (img.height !== 64) return false;
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    return g.getImageData(54, 20, 1, 1).data[3] === 0;
  } catch {
    return false;
  }
}

async function pickSkin(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  const url = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsDataURL(file); });
  await choose(url, "", file.name.replace(/\.png$/i, ""), true);
}

function dataUrlBytes(url) {
  const bin = atob(url.split(",")[1] || "");
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function saveSkin() {
  const bytes = skin.bytes || (skin.url.startsWith("data:") ? dataUrlBytes(skin.url) : null);
  if (!bytes) return;
  skin.busy = true;
  skin.error = "";
  renderSkin();
  try {
    const keep = skin.fromUpload && skin.keep ? { pack: "My skins", name: skin.picked || "Skin" } : null;
    skin.profile = await invoke("upload_skin", bytes, { headers: { "x-variant": skin.variant } });
    if (keep) skin.packs = await invoke("add_to_library", bytes, { headers: { "x-pack": keep.pack, "x-name": ascii(keep.name) } }).catch(() => skin.packs);
    skin.url = skin.profile.skin;
    skin.variant = skin.profile.variant;
    Object.assign(skin, { bytes: null, picked: "", fromUpload: false });
    state.face = skin.url ? await faceOf(skin.url) : "";
    renderWho();
    toast("Skin saved. It shows in game the next time you join a world or server.", "good");
  } catch (err) {
    skin.error = String(err);
  }
  skin.busy = false;
  renderSkin();
}

async function resetSkin() {
  if (!(await ask("Go back to the default skin?", "Your current skin is replaced by one of Minecraft's default skins.", "Reset"))) return;
  skin.busy = true;
  renderSkin();
  try {
    skin.profile = await invoke("reset_skin");
    skin.url = skin.profile.skin;
    skin.variant = skin.profile.variant;
    Object.assign(skin, { bytes: null, picked: "", fromUpload: false });
    state.face = skin.url ? await faceOf(skin.url) : "";
    renderWho();
  } catch (err) {
    skin.error = String(err);
  }
  skin.busy = false;
  renderSkin();
}

async function wearCape(id) {
  skin.busy = true;
  renderSkin();
  try {
    skin.profile = await invoke("set_cape", { id });
  } catch (err) {
    skin.error = String(err);
  }
  skin.busy = false;
  renderSkin();
}

async function importSkinPack(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  try {
    skin.packs = await invoke("import_skin_pack", new Uint8Array(await file.arrayBuffer()), { headers: { "x-name": ascii(file.name.replace(/\.zip$/i, "")) } });
    toast(`Added ${file.name.replace(/\.zip$/i, "")} to your skin packs.`, "good");
  } catch (err) {
    fail(err);
  }
  renderSkin();
}

async function deleteLibSkin(p, s) {
  try {
    skin.packs = await invoke("delete_library_skin", { pack: p.name, id: s.id });
  } catch (err) {
    fail(err);
  }
  renderSkin();
}

async function deletePack(p) {
  if (!(await ask(`Delete ${p.name}?`, `The pack's skins go to the ${BIN}. Skins you're wearing stay on your account.`, "Delete"))) return;
  try {
    skin.packs = await invoke("delete_skin_pack", { pack: p.name });
  } catch (err) {
    fail(err);
  }
  renderSkin();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

/** The front of a skin, drawn flat: head, body, arms and legs, each with its outer layer. */
async function drawSkin(canvas, url, slim) {
  let img;
  try {
    img = await loadImage(url);
  } catch {
    return;
  }
  const g = canvas.getContext("2d");
  g.imageSmoothingEnabled = false;
  g.clearRect(0, 0, canvas.width, canvas.height);
  const k = canvas.width / 16;
  const old = img.height === 32;
  const arm = slim ? 3 : 4;
  const part = (sx, sy, w, ht, dx, dy, flip) => {
    g.save();
    if (flip) {
      g.translate((dx + w) * k, 0);
      g.scale(-1, 1);
      g.drawImage(img, sx, sy, w, ht, 0, dy * k, w * k, ht * k);
    } else {
      g.drawImage(img, sx, sy, w, ht, dx * k, dy * k, w * k, ht * k);
    }
    g.restore();
  };
  // [base x, base y, outer layer x, outer layer y (null on old 64x32 skins), width, height, where, mirrored from the right side]
  const pieces = [
    [4, 20, 4, 36, 4, 12, [4, 20]],
    old ? [4, 20, null, null, 4, 12, [8, 20], true] : [20, 52, 4, 52, 4, 12, [8, 20]],
    [20, 20, 20, 36, 8, 12, [4, 8]],
    [44, 20, 44, 36, arm, 12, [4 - arm, 8]],
    old ? [44, 20, null, null, arm, 12, [12, 8], true] : [36, 52, 52, 52, arm, 12, [12, 8]],
    [8, 8, null, null, 8, 8, [4, 0]],
  ];
  for (const [bx, by, ox, oy, w, ht, [dx, dy], flip] of pieces) {
    part(bx, by, w, ht, dx, dy, flip);
    if (ox !== null && !old) part(ox, oy, w, ht, dx, dy, flip);
  }
  part(40, 8, 8, 8, 4, 0);
}

/** The head of a skin (face and hat), as a small picture for the account button. */
async function faceOf(url) {
  try {
    const img = await loadImage(url);
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = false;
    g.drawImage(img, 8, 8, 8, 8, 0, 0, 64, 64);
    g.drawImage(img, 40, 8, 8, 8, 0, 0, 64, 64);
    return c.toDataURL();
  } catch {
    return "";
  }
}

// ---- Options: this instance's memory, its mod sets, and its modpack

async function renderOptions(box) {
  const inst = insInst();
  const [advice, sets, waiting] = await Promise.all([
    invoke("memory_advice", { instance: ins.id }).catch(() => null),
    invoke("list_sets", { instance: ins.id }).catch(() => []),
    invoke("waiting_list", { instance: ins.id }).catch(() => []),
  ]);
  if (ins.tab !== "options") return;
  const parts = [];

  // Memory: the instance's own amount, or the Settings one, with a suggestion from its mods.
  if (advice) {
    const own = advice.current > 0;
    const max = Math.min(32768, Math.max(2048, Math.floor(((advice.system || 8192) - 2048) / 512) * 512));
    const gb = (mb) => `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
    const out = h("output", {}, gb(own ? advice.current : advice.default));
    const slider = h("input", {
      type: "range", min: "1024", max: String(max), step: "512", value: String(own ? advice.current : advice.default), disabled: !own, "aria-label": "Memory for this instance",
      oninput: (ev) => { out.textContent = gb(Number(ev.target.value)); },
      onchange: (ev) => invoke("set_instance_memory", { instance: ins.id, memoryMb: Number(ev.target.value) }).then(() => toast(`${inst.name} gets ${gb(Number(ev.target.value))}.`)).catch(fail),
    });
    const why = [`${advice.mods} mod${advice.mods === 1 ? "" : "s"}`, advice.shaders ? "shader packs" : "", advice.system ? `${Math.round(advice.system / 1024)} GB in this PC` : ""].filter(Boolean).join(", ");
    parts.push(h("section", { class: "opt" },
      h("div", { class: "opt-head" }, h("h3", {}, "Memory"),
        h("label", { class: "switch", title: "Its own amount" },
          h("input", { type: "checkbox", checked: own, "aria-label": "Give this instance its own amount",
            onchange: async (ev) => {
              const mb = ev.target.checked ? advice.recommended : 0;
              try { await invoke("set_instance_memory", { instance: ins.id, memoryMb: mb }); } catch (err) { fail(err); }
              renderOptions(box);
            } }), h("span"))),
      h("p", { class: "opt-note" }, own ? "This instance has its own amount." : `Uses the amount in Settings (${gb(advice.default)}). Switch on to give it its own.`),
      h("div", { class: "range" }, slider, out),
      h("div", { class: "opt-tip" },
        h("span", {}, `Suggested: ${gb(advice.recommended)}`, h("small", {}, ` for ${why}`)),
        h("button", { class: "btn-text", type: "button", disabled: own && advice.current === advice.recommended,
          onclick: async () => {
            try { await invoke("set_instance_memory", { instance: ins.id, memoryMb: advice.recommended }); toast(`${inst.name} gets ${gb(advice.recommended)}.`); } catch (err) { fail(err); }
            renderOptions(box);
          } }, "Use this"))));
  }

  // Mod sets: groups of mods switched on together.
  const setRows = sets.map((s) => h("div", { class: s.active ? "irow set is-on" : "irow set" },
    h("div", { class: "irow-main" },
      h("div", { class: "irow-title" }, h("span", {}, s.name), s.active ? h("span", { class: "kind" }, "On now") : null),
      h("div", { class: "irow-sub" }, `${s.mods} mod${s.mods === 1 ? "" : "s"}${s.missing ? `, ${s.missing} no longer installed` : ""}`)),
    h("div", { class: "irow-side" },
      h("button", { class: "btn btn-line", disabled: s.active, onclick: () => applySet(s, box) }, s.active ? "Switched on" : "Switch to this"),
      h("button", { class: "tool", title: "Save the mods on now into this set", "aria-label": `Update ${s.name}`, onclick: () => saveSet(s.name, box) }, icon("download")),
      h("button", { class: "tool tool-bad", title: "Delete set", "aria-label": `Delete ${s.name}`, onclick: () => deleteSet(s, box) }, icon("trash")))));
  const nameInput = h("input", { placeholder: "PvP, Building, Recording...", maxlength: "32", "aria-label": "New set name" });
  parts.push(h("section", { class: "opt" },
    h("div", { class: "opt-head" }, h("h3", {}, "Mod sets")),
    h("p", { class: "opt-note" }, "Save the mods switched on now as a set, then switch between sets in one click: the set's mods go on and the rest go off. Nothing is deleted."),
    setRows.length ? h("div", { class: "ilist" }, ...setRows) : null,
    h("form", { class: "opt-form", onsubmit: (ev) => { ev.preventDefault(); if (nameInput.value.trim()) saveSet(nameInput.value, box); } },
      nameInput, h("button", { class: "btn btn-line", type: "submit" }, icon("plus"), "Save as a set"))));

  // Modpack: where it came from and whether it has an update.
  const pack = ins.pack;
  if (pack?.linked) {
    parts.push(h("section", { class: "opt" },
      h("div", { class: "opt-head" }, h("h3", {}, "Modpack")),
      h("p", { class: "opt-note" }, `${pack.name || "This modpack"}, version ${pack.current}. ${pack.newer ? `Version ${pack.latest} is out.` : "It's up to date."}`),
      pack.newer ? h("button", { class: "btn btn-gold", disabled: !!ins.packUpdating, onclick: () => updatePack(box) }, icon("download"), ins.packUpdating ? "Updating" : `Update to ${pack.latest}`) : null,
      pack.newer ? h("p", { class: "opt-note" }, "Your worlds are backed up first. Mods you added yourself, mods you switched off, your video settings and your server list stay as they are.") : null));
  }
  if (inst && !inst.dev) parts.push(moveSection(inst, waiting, box));
  box.replaceChildren(h("div", { class: "opts" }, ...parts));
}

async function saveSet(name, box) {
  try {
    await invoke("save_set", { instance: ins.id, name: name.trim() });
    toast(`Saved ${name.trim()}.`);
  } catch (err) {
    fail(err);
  }
  renderOptions(box);
}

async function applySet(s, box) {
  try {
    const n = await invoke("apply_set", { instance: ins.id, name: s.name });
    toast(n ? `${s.name} is on: ${n} mod${n === 1 ? "" : "s"} switched.` : `${s.name} was already on.`);
  } catch (err) {
    fail(err);
  }
  await loadInstContent();
  renderOptions(box);
}

async function deleteSet(s, box) {
  if (!(await ask(`Delete the set ${s.name}?`, "Only the set goes: its mods stay installed, as they are now.", "Delete"))) return;
  try {
    await invoke("delete_set", { instance: ins.id, name: s.name });
  } catch (err) {
    fail(err);
  }
  renderOptions(box);
}

async function loadPackStatus() {
  const id = ins.id;
  try {
    const p = await invoke("pack_status", { instance: id });
    if (ins.id !== id) return;
    ins.pack = p;
    if (["content", "options"].includes(ins.tab) && $("#dlg-inst").open) renderInst();
  } catch {
    // offline: no update banner this time
  }
}

async function updatePack(box) {
  ins.packUpdating = true;
  renderInst();
  try {
    const result = await invoke("pack_update", { instance: ins.id });
    toast(`${result.instance.name} is on the newest version.`, "good");
    if (result.skipped?.length) toast(`Couldn't download ${result.skipped.length} file${result.skipped.length === 1 ? "" : "s"} (the authors only allow CurseForge's own app).`);
    await refresh();
  } catch (err) {
    fail(err);
  }
  ins.packUpdating = false;
  await loadInstContent();
  await loadPackStatus();
  renderInst();
}

function packBanner() {
  const p = ins.pack;
  if (!p?.linked || !p.newer) return null;
  return h("div", { class: "pack-banner" },
    h("span", {}, `${p.name || "This modpack"} ${p.latest} is out (you have ${p.current}).`),
    h("button", { class: "btn btn-gold", disabled: !!ins.packUpdating, onclick: () => updatePack($("#inst-body")) }, ins.packUpdating ? "Updating" : "Update"));
}

// ---- Worlds: backups

async function toggleBackups(w, box) {
  ins.openWorld = ins.openWorld === w.id ? "" : w.id;
  renderWorlds(box);
}

function backupLabel(b) {
  return { auto: "Before an update", manual: "Backed up by you", restore: "Before a restore" }[b.kind] || "Backup";
}

async function backupList(w, box) {
  let list = [];
  try {
    list = await invoke("list_backups", { instance: ins.id, world: w.id });
  } catch (err) {
    return h("p", { class: "opt-note" }, String(err));
  }
  const rows = list.map((b) => h("div", { class: "brow" },
    icon("history"),
    h("span", { class: "bname" }, backupLabel(b)),
    h("span", { class: "fmeta" }, whenAgo(b.created)),
    h("span", { class: "fmeta" }, size(b.size)),
    h("button", { class: "btn-text", onclick: () => restoreBackup(w, b, box) }, "Restore"),
    h("button", { class: "tool tool-bad", title: "Delete backup", "aria-label": "Delete backup", onclick: () => deleteBackup(w, b, box) }, icon("trash"))));
  return h("div", { class: "backups" },
    rows.length ? h("div", { class: "blist" }, ...rows) : h("p", { class: "opt-note" }, "No backups of this world yet. The launcher makes one on its own before mods change, for worlds you've played since."),
    h("button", { class: "btn btn-line", disabled: !!ins.backingUp, onclick: () => backupNow(w, box) }, icon("history"), ins.backingUp ? "Backing up" : "Back up now"));
}

async function backupNow(w, box) {
  ins.backingUp = true;
  renderWorlds(box);
  try {
    await invoke("backup_world", { instance: ins.id, world: w.id });
    toast(`Backed up ${w.id}.`, "good");
  } catch (err) {
    fail(err);
  }
  ins.backingUp = false;
  renderWorlds(box);
}

async function restoreBackup(w, b, box) {
  if (!(await ask(`Restore ${w.id}?`, `The world goes back to how it was ${whenAgo(b.created)}. The world as it is now is backed up first, so you can undo this.`, "Restore"))) return;
  try {
    await invoke("restore_backup", { instance: ins.id, world: w.id, file: b.file });
    toast(`${w.id} is back to ${whenAgo(b.created)}.`, "good");
  } catch (err) {
    fail(err);
  }
  renderWorlds(box);
}

async function deleteBackup(w, b, box) {
  if (!(await ask("Delete this backup?", `It goes to the ${BIN}.`, "Delete"))) return;
  try {
    await invoke("delete_backup", { instance: ins.id, world: w.id, file: b.file });
  } catch (err) {
    fail(err);
  }
  renderWorlds(box);
}

// ---- Share with a code, and joining with one

function shareCodeBox(box) {
  const made = ins.shareCode;
  return h("div", { class: "share-code" },
    h("h4", {}, "Or share a code"),
    h("p", { class: "lede" }, "Makes a 6-letter code your friend types on the Play page (Join with a code). They get the same version, loader and the mods, resource packs and shaders Modrinth has. It works for 7 days."),
    made
      ? h("div", { class: "code-made" },
          h("span", { class: "code" }, `${made.code.slice(0, 3)} ${made.code.slice(3)}`),
          h("button", { class: "btn btn-line", onclick: () => navigator.clipboard.writeText(made.code).then(() => toast("Code copied.")) }, icon("copy"), "Copy"),
          made.leftOut?.length ? h("p", { class: "share-note" }, `Not in the code (Modrinth doesn't have them): ${made.leftOut.join(", ")}. Export a .mrpack to share those too.`) : null)
      : h("button", { class: "btn btn-line", disabled: !!ins.sharing, onclick: () => makeCode(box) }, icon("key"), ins.sharing ? "Making a code" : "Get a share code"));
}

async function makeCode(box) {
  ins.sharing = true;
  renderShare(box);
  try {
    ins.shareCode = await invoke("share_create", { instance: ins.id });
  } catch (err) {
    fail(err);
  }
  ins.sharing = false;
  if (ins.tab === "share") renderShare(box);
}

function openCodeDialog() {
  $("#code-input").value = "";
  $("#code-found").replaceChildren();
  $("#dlg-code").showModal();
}

async function lookUpCode(ev) {
  ev.preventDefault();
  const code = $("#code-input").value.replace(/[^a-z0-9]/gi, "").toUpperCase();
  const out = $("#code-found");
  if (code.length !== 6) return out.replaceChildren(h("p", { class: "form-error" }, "A code has 6 letters and numbers."));
  out.replaceChildren(h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Looking it up"));
  try {
    const s = await invoke("share_lookup", { code });
    const loader = { fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge", vanilla: "Vanilla" }[s.loader] || s.loader;
    out.replaceChildren(
      h("div", { class: "code-preview" },
        h("strong", {}, s.name || "Shared instance"),
        h("span", {}, `Minecraft ${s.version}, ${loader}, ${s.files} file${s.files === 1 ? "" : "s"} from Modrinth${s.from ? `, shared by ${s.from}` : ""}`)),
      h("button", { class: "btn btn-gold", onclick: () => joinCode(code) }, icon("plus"), "Add this instance"));
  } catch (err) {
    out.replaceChildren(h("p", { class: "form-error" }, String(err)));
  }
}

async function joinCode(code) {
  $("#dlg-code").close();
  toast("Setting up the shared instance...");
  try {
    const result = await invoke("share_import", { code });
    state.selected = result.instance.id;
    remember("selected", result.instance.id);
    await refresh();
    toast(`${result.instance.name} is ready. Press Play.`, "good");
  } catch (err) {
    fail(err);
  }
}

// ---------------------------------------------------------------- screenshots

const SHOT_BASE = navigator.userAgent.includes("Windows") ? "http://ahshot.localhost" : "ahshot://localhost";
const shotUrl = (s) => `${SHOT_BASE}/${encodeURIComponent(s.instance)}/${encodeURIComponent(s.file)}`;
const shots = { list: [], filter: "all", open: null };

async function renderShots() {
  try {
    shots.list = await invoke("list_screenshots");
  } catch (err) {
    fail(err);
  }
  if (state.view !== "shots") return;
  const box = $("#shots");
  const names = [...new Map(shots.list.map((s) => [s.instance, s.instance_name])).entries()];
  if (shots.filter !== "all" && !names.some(([id]) => id === shots.filter)) shots.filter = "all";
  const shown = shots.list.filter((s) => shots.filter === "all" || s.instance === shots.filter);
  $("#shots-count").textContent = shots.list.length ? String(shots.list.length) : "";
  if (!shots.list.length) {
    return box.replaceChildren(empty("No screenshots yet. Press F2 in game and they show up here, from every instance."));
  }
  const chips = names.length > 1
    ? h("div", { class: "ichips", role: "group", "aria-label": "Instance" },
        h("button", { class: "chip", type: "button", "aria-pressed": String(shots.filter === "all"), onclick: () => { shots.filter = "all"; renderShots(); } }, "All", h("span", { class: "n" }, String(shots.list.length))),
        ...names.map(([id, name]) => h("button", { class: "chip", type: "button", "aria-pressed": String(shots.filter === id), onclick: () => { shots.filter = id; renderShots(); } },
          name, h("span", { class: "n" }, String(shots.list.filter((s) => s.instance === id).length)))))
    : null;
  const grid = h("div", { class: "shot-grid" }, ...shown.map((s) => h("figure", { class: "shot" },
    h("button", { class: "shot-img", type: "button", "aria-label": `Open ${s.file}`, onclick: () => viewShot(s) },
      h("img", { src: shotUrl(s), alt: "", loading: "lazy", decoding: "async" })),
    h("figcaption", {},
      h("span", { class: "shot-meta" }, h("strong", {}, s.instance_name), h("span", {}, whenAgo(s.modified))),
      h("span", { class: "shot-tools" },
        h("button", { class: "tool", title: "Copy", "aria-label": "Copy picture", onclick: () => copyShot(s) }, icon("copy")),
        h("button", { class: "tool", title: `Show in ${FILES}`, "aria-label": `Show in ${FILES}`, onclick: () => invoke("reveal_screenshot", { instance: s.instance, file: s.file }).catch(fail) }, icon("folder")),
        h("button", { class: "tool tool-bad", title: "Delete", "aria-label": "Delete", onclick: () => deleteShot(s) }, icon("trash")))))));
  box.replaceChildren(...[chips, grid].filter(Boolean));
}

function viewShot(s) {
  invoke("open_screenshot", { instance: s.instance, file: s.file }).catch(fail);
}

async function copyShot(s) {
  try {
    const blob = await (await fetch(shotUrl(s))).blob();
    const png = blob.type === "image/png" ? blob : await toPng(blob);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    toast("Copied. Paste it into Discord or anywhere.");
  } catch (err) {
    fail(`Couldn't copy it (${err.message || err}).`);
  }
}

/** The clipboard takes PNG only: a JPEG goes through a canvas first. */
async function toPng(blob) {
  const img = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  c.getContext("2d").drawImage(img, 0, 0);
  return new Promise((resolve) => c.toBlob(resolve, "image/png"));
}

async function deleteShot(s) {
  if (!(await ask("Delete this screenshot?", `It goes to the ${BIN}.`, "Delete"))) return;
  try {
    await invoke("delete_screenshot", { instance: s.instance, file: s.file });
  } catch (err) {
    fail(err);
  }
  renderShots();
}

// ---------------------------------------------------------------- storage (Settings)

async function renderStorage() {
  const box = $("#storage");
  if (!box) return;
  if (!box.childElementCount) box.replaceChildren(h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Adding up what's on disk"));
  let u;
  try {
    u = await invoke("storage_usage");
  } catch (err) {
    return box.replaceChildren(h("p", { class: "form-error" }, String(err)));
  }
  const shared = u.versions + u.libraries + u.assets + u.java;
  const top = u.instances.slice(0, 8);
  const most = Math.max(1, ...top.map((i) => i.total), shared);
  const bar = (n) => h("span", { class: "sbar" }, h("i", { style: `width:${Math.max(1, Math.round((n / most) * 100))}%` }));
  const detail = (i) => [["mods", i.mods], ["worlds", i.worlds], ["backups", i.backups], ["screenshots", i.screenshots], ["logs", i.logs]]
    .filter(([, n]) => n > 1048576).map(([k, n]) => `${k} ${size(n)}`).join(", ");
  const clean = (what, label, n, note) => h("div", { class: "setting" },
    h("div", {}, h("span", { class: "label" }, `${label}: ${size(n)}`), h("p", {}, note)),
    h("button", { class: "btn btn-line", disabled: n === 0, onclick: async () => {
      try {
        const freed = await invoke("storage_clean", { what });
        toast(`Freed ${size(freed)}. It's in the ${BIN}.`, "good");
      } catch (err) {
        fail(err);
      }
      renderStorage();
    } }, icon("trash"), "Clear"));
  box.replaceChildren(
    h("div", { class: "sused" },
      ...top.map((i) => h("div", { class: "srow" }, h("span", { class: "sname" }, i.name), bar(i.total), h("span", { class: "ssize" }, size(i.total)),
        h("span", { class: "sdetail" }, detail(i)))),
      h("div", { class: "srow" }, h("span", { class: "sname" }, "Shared game files"), bar(shared), h("span", { class: "ssize" }, size(shared)),
        h("span", { class: "sdetail" }, `versions ${size(u.versions)}, libraries ${size(u.libraries)}, sounds and textures ${size(u.assets)}, Java ${size(u.java)}`))),
    clean("logs", "Old logs and crash reports", u.logs, "Every instance's logs except the newest one. Crash reports go too."),
    clean("cache", "Download cache", u.cache, "Modpack downloads and lists the launcher fetches again when it needs them."),
    clean("versions", `Game versions no instance uses${u.unused.length ? ` (${u.unused.length})` : ""}`, u.unusedSize, u.unused.length ? u.unused.slice(0, 6).join(", ") + (u.unused.length > 6 ? "..." : "") : "Every version here is used by an instance."));
}
