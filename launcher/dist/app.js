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
    instance: "", source: "modrinth", kind: "mod", query: "", hits: [], total: 0, loading: false, error: "", installed: [], installing: new Set(),
    // Installed: which files have a newer version (file -> version), for which instance, and what is being updated.
    // unchecked: names of the files Modrinth doesn't know.
    filter: "all", updates: new Map(), unchecked: [], updatesFor: "", checking: false, checkError: "", updating: new Set(),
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
/** The short one. A version that's just called "26.4" doesn't say its number twice. */
const typeLine = (inst) => (inst.name === inst.version ? LOADER[inst.loader] : inst.loader === "vanilla" ? `Minecraft ${inst.version}` : `${LOADER[inst.loader]} ${inst.version}`);
const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function pressed(group, button) {
  for (const b of $$(`${group} button`)) b.setAttribute("aria-pressed", String(b === button));
}

function toast(message, tone, action) {
  const el = h("div", { class: tone ? `toast ${tone}` : "toast", role: tone === "bad" ? "alert" : "status" }, h("span", {}, message));
  if (action) el.append(h("button", { class: "btn-text", onclick: () => { el.remove(); action.run(); } }, action.label));
  homeToasts().append(el);
  // It waits while you point at it or are on its button.
  const life = action ? 9000 : tone === "bad" ? 7000 : 4200;
  let timer = 0;
  const go = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (el.matches(":hover") || el.contains(document.activeElement)) return go();
      el.classList.add("out");
      timer = setTimeout(() => el.remove(), 400);
    }, life);
  };
  go();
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
  // Where the button goes is under an open window, so that closes first.
  const goTo = (run) => () => { for (const d of [...modals].reverse()) d.close(); run(); };
  if (/Settings/.test(message)) toast(message, "bad", { label: "Settings", run: goTo(() => show("settings")) });
  else if (/account/i.test(message)) toast(message, "bad", { label: "Accounts", run: goTo(() => openAcctMenu()) });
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

// A live cape's video, from the launcher (cached after the first download), as a URL a <video> can play.
const clipUrls = new Map();
function clipUrl(clip) {
  if (!clipUrls.has(clip)) {
    clipUrls.set(clip, invoke("clip", { id: clip })
      .then((bytes) => URL.createObjectURL(new Blob([bytes], { type: "video/mp4" })))
      .catch((err) => { clipUrls.delete(clip); throw err; }));
  }
  return clipUrls.get(clip);
}

// Nothing is drawn while the launcher can't be seen (hidden, minimised) or while Minecraft is running: the game gets
// the whole machine. WebView2 keeps a minimised window "visible", so minimising is watched on the window itself.
let minimised = false;
function rest() {
  you.rest = document.hidden || minimised || state.instances.some((i) => i.running);
  youRun();
  snowGo();
  fireGo();
}
document.addEventListener("visibilitychange", rest);
{
  const win = window.__TAURI__.window.getCurrentWindow();
  const check = () => win.isMinimized().then((m) => { if (m !== minimised) { minimised = m; rest(); } }).catch(() => {});
  win.onResized(check).catch(() => {});
  win.onFocusChanged(check).catch(() => {});
}

// ---------------------------------------------------------------- pages and rooms

// Play, Versions and Mods lie side by side (shell.js moves them). The rest are rooms that open over the stars and go back
// to the page they were opened from.
const PAGES = { play: "Play", versions: "Versions", mods: "Mods", wardrobe: "Wardrobe", shots: "Screenshots", settings: "Settings" };

function show(view, { push = 0 } = {}) {
  // Two names for the wardrobe, from when it was two pages: they open it on the right part.
  if (view === "skins") cos.tab = "skin";
  else if (view === "cosmetics" && cos.tab === "skin") cos.tab = "cape";
  if (view === "skins" || view === "cosmetics") view = "wardrobe";
  const from = state.view;
  if (from === "wardrobe" && view !== from) leaveWardrobe();
  state.view = view;
  document.body.dataset.view = view;
  const at = DECK.indexOf(view);
  for (const room of $$("main > .room")) {
    room.hidden = room.id !== `view-${view}`;
    if (!room.hidden && from !== view) room.scrollTop = 0;
  }
  if (at >= 0) {
    if (deck.room) setRoom("");
    goTo(at, push);
  } else {
    setRoom(view);
    $(`#view-${view} [data-back]`).lastChild.textContent = PAGES[DECK[deck.target]];
  }
  for (const b of $$(".nav-item")) {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (view === "play") renderPlay();
  else if (view === "mods") enterMods();
  else if (view === "wardrobe") enterWardrobe();
  else if (view === "settings") renderSettings();
  else if (view === "shots") renderShots();
  if (view !== "play") meteorSoon();
  status();
}
const goBack = () => show(DECK[deck.target]);

// Menus that drop from a button, one at a time. A click anywhere else or Escape closes them; the arrow keys walk them.
let dropped = null; // { button, menu }, both selectors, because the page may redraw the button while its menu is open
function openDrop(button, menu) {
  closeDrop();
  dropped = { button, menu };
  $(menu).hidden = false;
  $(button).setAttribute("aria-expanded", "true");
}
function closeDrop(refocus) {
  if (!dropped) return;
  const { button, menu } = dropped;
  dropped = null;
  if ($(menu)) $(menu).hidden = true;
  $(button)?.setAttribute("aria-expanded", "false");
  if (refocus) $(button)?.focus();
}
function wireDrop(button, menu, draw) {
  $(button).addEventListener("click", () => {
    if (dropped?.menu === menu) return closeDrop();
    draw?.();
    openDrop(button, menu);
  });
}
function wireDrops() {
  // Caught on the way down, so a button elsewhere that opens a menu isn't undone by its own click.
  document.addEventListener("click", (ev) => {
    if (dropped && !ev.target.closest(`${dropped.button}, ${dropped.menu}`)) closeDrop();
  }, true);
  document.addEventListener("keydown", (ev) => {
    if (!dropped || document.querySelector("dialog[open]")) return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      return closeDrop(true);
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[ev.key];
    if (!step) return;
    ev.preventDefault();
    const items = $$("button:not(:disabled)", $(dropped.menu));
    const at = items.indexOf(document.activeElement);
    items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
  });
}

// ---------------------------------------------------------------- play

const current = () => state.instances.find((i) => i.id === state.selected) || state.instances[0];

async function refresh() {
  try {
    state.instances = await invoke("list_instances");
  } catch (err) {
    fail(err);
  }
  renderPlay();
  renderTiles();
  rest();
  keepSoon();
}

function select(id) {
  state.selected = id;
  remember("selected", id);
  renderPlay();
}


/** The version you play, in front of its own picture: one big button, and a row of slots for what's one click from there. */
// Friends and Stardust sit at the end of the row under Play. The row is drawn again and again; these two are kept.
const frSlot = $("#friends"), sdSlot = $("#stardust");

function renderPlay() {
  const inst = current();
  const hero = $("#hero");
  showArt(inst);
  if (!inst) {
    hero.replaceChildren(
      h("h1", { class: "title" }, "Pick your first version"),
      h("p", { class: "lede" }, "Choose any Minecraft version, and a mod loader if you want mods. Already playing somewhere else? Bring your versions with you."),
      h("div", { class: "go" },
        h("button", { class: "btn btn-gold btn-play", type: "button", onclick: openNew }, icon("plus"), "New version"),
        h("button", { class: "btn", type: "button", onclick: openImport }, "Copy from another launcher"),
        h("div", { class: "slots" }, frSlot, sdSlot)));
  } else {
    const busy = state.busy.get(inst.id);
    const waiting = state.prefetching.has(inst.id);
    const choice = state.instances.length > 1 && !inst.running;
    const main = inst.running
      ? h("button", { class: "btn btn-play btn-running", type: "button", disabled: true }, h("span", { class: "dot" }), "Playing")
      : h("button", { class: "btn btn-gold btn-play", type: "button", disabled: !!busy && !waiting, onclick: () => play(inst.id) },
          h("span", { class: "fill", "aria-hidden": "true" }), busy && !waiting ? null : icon("play"), h("span", {}, waiting ? (state.playAfter?.id === inst.id ? "Starting" : "Play") : busy ? "Preparing" : "Play"));
    const slot = (pic, text, run) => h("button", { class: "slot", type: "button", onclick: run }, icon(pic), h("span", {}, text));
    hero.replaceChildren(
      h("h1", { class: inst.name.length > 16 ? "title is-long" : "title" }, inst.name),
      h("p", { class: "line" }, inst.name === inst.version ? `${LOADER[inst.loader]} ${inst.loader_version}`.trim() : versionLine(inst), h("span", { id: "hero-note" }, "")),
      h("div", { class: "go" },
        h("div", { class: "split" }, main,
          choice ? h("button", { class: "btn btn-gold btn-pick", id: "pick", type: "button", "aria-haspopup": "menu", "aria-expanded": String(dropped?.menu === "#pick-menu"), "aria-label": "Play another version", title: "Play another version" }, icon("down")) : null,
          choice ? pickMenu(inst) : null),
        h("div", { class: "slots" },
          inst.running
            ? slot("close", "Force close", () => forceClose(inst))
            : slot("cube", "Mods", () => { modsFor(inst.id); show("mods"); }),
          slot("terminal", "Console", () => openConsole(inst.id)),
          slot("sliders", "Options", () => openInstance(inst.id, "options")),
          slot("hanger", "Wardrobe", () => show("wardrobe")),
          frSlot, sdSlot)));
    if (choice) wireDrop("#pick", "#pick-menu");
    else if (dropped?.menu === "#pick-menu") dropped = null;
  }
  loadJump(false);
  renderFriends();
  status();
}

/** The little list under the Play button's arrow: pick which version the page is about. */
function pickMenu(inst) {
  return h("div", { class: "drop pick-menu", id: "pick-menu", role: "menu", "aria-label": "Version to play", hidden: dropped?.menu !== "#pick-menu", "data-nodrag": true },
    ...byLastPlayed().map((i) => h("button", { type: "button", role: "menuitemradio", "aria-checked": String(i === inst), onclick: () => { closeDrop(); select(i.id); $("#pick")?.focus(); } },
      h("strong", {}, i.name), h("small", {}, typeLine(i)))));
}

const byLastPlayed = () => [...state.instances].sort((a, b) => (b.last_played || 0) - (a.last_played || 0));

// ---------------------------------------------------------------- versions

// Minecraft's own picture for each update: `<name>.webp` stands behind Play, `<name>-card.webp` is the cover here. The spot
// is the part of the picture that has to stay in view when the window is a different shape.
const ART = { "1.21.9": "55% 55%", "1.21.10": "48% 55%", "1.21.11": "62% 40%", "26.1": "62% 50%", "26.2": "74% 60%", "26.3": "88% 70%", "26.4": "42% 45%" };

/** Which of those pictures a version gets, or "" when there's none for it. Snapshots take their update's. */
function artOf(version) {
  const name = /^1\.21\.(?:9|10|11)(?!\d)/.exec(version)?.[0] || /^\d\d\.\d+/.exec(version)?.[0];
  return name in ART ? name : "";
}

const pictures = new Map(); // instance id -> its newest screenshot

async function loadPictures() {
  const list = await invoke("list_screenshots").catch(() => []);
  pictures.clear();
  for (const s of list) if (!pictures.has(s.instance) || pictures.get(s.instance).modified < s.modified) pictures.set(s.instance, s);
  renderTiles();
  showArt(current());
}

const ownPicture = (inst) => `${SHOT_BASE}/.picture/${encodeURIComponent(inst.id)}?v=${inst.picture}`;

/** A version's cover: the picture its player gave it, else its update's, else the newest screenshot taken in it, else "". */
function coverOf(inst) {
  if (inst.picture) return ownPicture(inst);
  const art = artOf(inst.version), own = pictures.get(inst.id);
  return art ? `img/mc/${art}-card.webp` : own ? shotUrl(own) : "";
}

// ---------------------------------------------------------------- the Christmas and New Year themes

// Only colours and the sky change. New Year: black and gold, with Minecraft's fireworks all over Play. Christmas: the main buttons turn red, snow falls and Play stands in front of a winter picture.
// Kept in Settings (theme), so the client mod hears of it too; the copy in localStorage paints it before they load.
const XMAS_ART = "img/christmas/home.webp", XMAS_SPOT = "50% 50%";
const isXmas = () => document.documentElement.dataset.theme === "christmas";
const isNewYear = () => document.documentElement.dataset.theme === "newyear";
const themeOf = (t) => (t === "christmas" || t === "newyear" ? t : "");

/** The season of a theme that has ended, such as "christmas-2026", or "" from the time it comes round until it's over.
 * Christmas is over as soon as this version starts and has no switch in Settings any more. New Year ends on 10 January. */
function endedSeason(theme, now = new Date()) {
  const year = now.getFullYear(), month = now.getMonth(), day = now.getDate();
  if (theme === "christmas") return "christmas-2026";
  if (theme === "newyear") return month === 11 || (month === 0 && day < 10) ? "" : `newyear-${year}`;
  return "";
}

// New Year's end is handled once, so someone who switches it on again afterwards keeps it. Christmas always goes, as
// nobody could switch it off.
const themeOver = (theme) => { const s = endedSeason(theme); return !!s && (theme === "christmas" || remember(`${theme}-ended`) !== s); };
document.documentElement.dataset.theme = themeOver(themeOf(remember("theme"))) ? "" : themeOf(remember("theme"));

/** Goes back to the usual look when the theme's season is over, in the game too (the settings file tells it). */
async function endThemes() {
  if (!state.settings) return;
  const on = themeOf(state.settings.theme), over = themeOver(on);
  for (const t of ["christmas", "newyear"]) { const s = endedSeason(t); if (s) remember(`${t}-ended`, s); }
  if (!over) return;
  await setTheme("");
  setTimeout(sayThemeOver, 3500, on);
}

/** Said once the intro and the New Year question are off the screen, or nobody could read it. Not said to someone who
 * has picked another theme by then. */
function sayThemeOver(theme) {
  if (wl.on || document.body.classList.contains("booting") || document.querySelector("dialog[open]")) return void setTimeout(sayThemeOver, 1000, theme);
  if (themeOf(state.settings.theme)) return;
  toast(`The ${theme === "christmas" ? "Christmas" : "New Year"} theme has ended, so the launcher and the game are back to their usual look.`);
}

/** After a saved setup comes back: its theme goes on, unless that season is already over. */
function themeCameBack() {
  const t = themeOf(state.settings?.theme);
  if (endedSeason(t)) setTheme("");
  else applyTheme(t);
}

function applyTheme(t) {
  const theme = themeOf(t);
  document.documentElement.dataset.theme = theme;
  remember("theme", theme || "none");
  letItSnow(theme === "christmas");
  lightFireworks(theme === "newyear");
  if (state.instances) showArt(current());
}

async function setTheme(t) {
  if (!state.settings) return;
  state.settings.theme = t;
  $("#s-newyear").checked = t === "newyear";
  if (t === "newyear") remember("newyear-yes", "2027");
  applyTheme(t);
  newYearRow();
  await invoke("save_settings", { settings: state.settings }).catch(fail);
}

/** Offers the New Year theme at the first start after the update, once the welcome and any other window are gone, until
 * the season ends. Answered, it isn't asked again; closed with Escape, it comes back at the next start. */
function askTheme() {
  if (remember("theme-ask") === "newyear-2027-after-christmas" || Date.now() >= +new Date(2027, 0, 10) || isNewYear() || !state.settings) return;
  if (wl.on || document.querySelector("dialog[open]")) return void setTimeout(askTheme, 2000);
  const d = $("#dlg-newyear");
  d.returnValue = "";
  d.showModal();
  d.addEventListener("close", () => {
    if (d.returnValue) remember("theme-ask", "newyear-2027-after-christmas");
    if (d.returnValue === "yes") setTheme("newyear");
  }, { once: true });
}

/** The New Year switch in Settings is only there for someone who said yes to the theme, so they can go back. */
function newYearRow() {
  $("#row-newyear").hidden = !isNewYear() && (remember("newyear-yes") !== "2027" || !!endedSeason("newyear"));
}

/** The picture behind the Play page. A version without one stands under the stars; with no versions yet it's the newest
 * update. The Christmas theme puts its winter picture there instead, the New Year one leaves the sky for its
 * fireworks. */
function showArt(inst) {
  if (isXmas()) return setArt(XMAS_ART, XMAS_SPOT);
  if (isNewYear()) return setArt("");
  const art = inst ? artOf(inst.version) : Object.keys(ART).pop(), own = inst && pictures.get(inst.id);
  if (inst?.picture) setArt(ownPicture(inst));
  else if (art) setArt(`img/mc/${art}.webp`, ART[art]);
  else setArt(own ? shotUrl(own) : "");
}

/** The cover, or the version's number on a piece of the starry sky. */
function cover(inst) {
  const src = coverOf(inst);
  const blank = () => h("div", { class: "tile-blank", style: `background-image:url("${starPiece()}")`, "aria-hidden": "true" }, inst.version);
  if (!src) return blank();
  const img = h("img", { src, width: "640", height: "360", alt: "", draggable: "false" });
  img.addEventListener("error", () => img.replaceWith(blank()), { once: true });
  return img;
}

function renderTiles() {
  const box = $("#instances");
  const first = current();
  if (!first) {
    return box.replaceChildren(empty("None of your own yet. Pick one of Minecraft's versions, or bring in what you already play: a friend's code, a modpack file or another launcher.", "See all versions", openNew));
  }
  const held = box.contains(document.activeElement) ? document.activeElement.dataset.f : "";
  box.replaceChildren(...[first, ...byLastPlayed().filter((i) => i !== first)].map((inst) => {
    const busy = state.busy.has(inst.id) && !state.prefetching.has(inst.id);
    const doing = inst.running ? "Playing" : busy ? "Getting ready" : inst.dev ? "Test mode" : "";
    return h("article", { class: "tile", onclick: (ev) => { if (!ev.target.closest("button")) openInstance(inst.id); } },
      h("div", { class: "tile-cover" }, cover(inst), doing ? h("span", { class: "tile-state" }, doing) : null),
      h("div", { class: "tile-tools" },
        h("button", { class: "tool", type: "button", title: "Console", "aria-label": `${inst.name}'s console`, onclick: () => openConsole(inst.id) }, icon("terminal")),
        h("button", { class: "tool", type: "button", title: "Open folder", "aria-label": `Open ${inst.name}'s folder`, onclick: () => openFolder(inst.id, "") }, icon("folder")),
        h("button", { class: "tool tool-bad", type: "button", title: "Delete", "aria-label": `Delete ${inst.name}`, onclick: () => removeInstance(inst) }, icon("trash"))),
      h("div", { class: "tile-main" },
        h("h3", {}, h("button", { class: "linkish", type: "button", "data-f": `open ${inst.id}`, title: inst.name, onclick: () => openInstance(inst.id) }, inst.name)),
        h("p", {}, typeLine(inst)),
        h("p", {}, ago(inst.last_played)),
        inst.running || busy ? null : h("button", { class: `btn tile-play${inst === first ? " btn-gold" : ""}`, type: "button", "data-f": `play ${inst.id}`, title: `Play ${inst.name}`, "aria-label": `Play ${inst.name}`, onclick: () => { select(inst.id); show("play", { push: -2.4 }); play(inst.id); } }, icon("play"))));
  }));
  if (held) $(`[data-f="${CSS.escape(held)}"]`, box)?.focus();
}

async function play(id, quick) {
  const inst = state.instances.find((i) => i.id === id);
  if (!inst) return;
  if (inst.running) {
    if (quick) toast(`${inst.name} is running already. Join from inside the game, or close it first.`);
    return;
  }
  if (state.busy.has(id)) {
    // Its files are still coming in the background: start as soon as they're in.
    if (state.prefetching.has(id)) {
      state.playAfter = { id, quick };
      toast("Starting as soon as the game files are in.");
      renderPlay();
    } else if (quick) toast(`${inst.name} is still getting ready. Try again when it's done.`);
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
  if (remember("console") !== "off") openConsole(id);
  try {
    await invoke("launch_instance", { id, quick: quick || null });
  } catch (err) {
    state.busy.delete(id);
    fail(err);
  }
  await refresh();
}

async function removeInstance(inst) {
  const yes = await ask(`Delete ${inst.name}?`, `Its worlds, mods and settings go to the ${BIN}. Game files shared with your other versions stay.`, "Delete");
  if (!yes) return;
  try {
    await invoke("delete_instance", { id: inst.id });
    toast(`${inst.name} is in the ${BIN}.`);
  } catch (err) {
    fail(err);
  }
  await refresh();
}

// Close from the tray menu: the same question as here.
listen("ask-stop", ({ payload }) => {
  const inst = state.instances.find((i) => i.id === payload);
  if (inst) forceClose(inst);
});

// The window's cross while a version downloads.
listen("ask-close", async () => {
  if (document.querySelector("#dlg-confirm[open]")) return;
  invoke("close_answer", { close: await ask("Close while a version is downloading?", "The download stops. It goes on from there the next time you press Play.", "Close") });
});

async function forceClose(inst) {
  const yes = await ask(`Force close ${inst.name}?`, "Minecraft stops straight away, so anything since its last autosave is lost. Quitting from the game's own menu is safer.", "Force close");
  if (!yes) return;
  try {
    await invoke("stop_instance", { id: inst.id });
  } catch (err) {
    fail(err);
  }
}

/** What's being fetched: in the Play button for the version on the page, and in a small note for anything else. */
function status() {
  const here = current();
  const mine = here && state.busy.get(here.id);
  const amount = (p) => (p.total ? `${p.done.toLocaleString()} of ${p.total.toLocaleString()}` : "");
  const note = $("#hero-note");
  if (note) note.textContent = mine ? ` · ${[mine.stage, amount(mine)].filter(Boolean).join(", ")}` : ` · ${ago(here.last_played)}`;
  const fill = $("#hero .fill");
  if (fill) fill.style.transform = `scaleX(${mine?.total ? mine.done / mine.total : 0})`;

  const p = [...state.busy.values()].findLast((x) => !(state.view === "play" && x.id === here?.id));
  const el = $("#status");
  el.hidden = !p;
  if (!p) return;
  const inst = state.instances.find((i) => i.id === p.id);
  $("#status-text").textContent = [`${inst ? `${inst.name}: ` : ""}${p.stage}`, amount(p)].filter(Boolean).join(", ");
  el.classList.toggle("is-indeterminate", !p.total);
  $("#bar").style.transform = p.total ? `scaleX(${p.done / p.total})` : "";
}

// ---------------------------------------------------------------- new instance

// The Versions page has two sides: yours, and all of Minecraft. Pressing one of Minecraft's opens a window where you pick its
// type, tick the mods it starts with, name it and give it a picture. Left alone, its name is the version.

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

const draft = {
  filter: "release", query: "", // the list
  version: "", loader: "", types: {}, // the window: what's being made, and which loaders exist for it
  q: "", hits: [], total: 0, loading: false, error: "", picks: new Map(), picture: null,
};
const TYPES = ["fabric", "forge", "neoforge", "quilt"];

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
  state.versionLines = [...map].map(([key, list]) => ({ key, list }));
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

/** Which side of the Versions page shows. */
function versionsSide(side) {
  pressed("#v-tabs", $(`#v-tabs [data-t="${side}"]`));
  $("#instances").hidden = side !== "yours";
  $("#all-versions").hidden = side !== "all";
  if (side === "all") loadVersions();
}

function openNew() {
  versionsSide("all");
  show("versions");
}

/** Minecraft's list again after half an hour, so a version that comes out while the launcher is open shows up. */
async function freshVersions() {
  if (Date.now() - (state.versionsAt || 0) < 30 * 60_000) return;
  state.versionsAt = Date.now();
  const fresh = await invoke("get_versions").catch(() => null);
  if (!fresh || fresh.versions.length === state.versions.versions.length) return;
  state.versions = fresh;
  state.versionLines = null;
  if (state.view !== "versions" || $("#all-versions").hidden) return;
  // The list is made anew where it was scrolled to.
  const at = [];
  for (let el = $("#new-versions"); el; el = el.parentElement) if (el.scrollTop) at.push([el, el.scrollTop]);
  renderVersions();
  for (const [el, y] of at) el.scrollTop = y;
}

async function loadVersions() {
  if (state.versions) {
    renderVersions();
    return freshVersions();
  }
  state.versionsAt = Date.now();
  const box = $("#new-versions");
  box.replaceChildren(waitLine("Getting Minecraft's versions"));
  try {
    state.versions = await invoke("get_versions");
  } catch (err) {
    return box.replaceChildren(empty(String(err), "Try again", loadVersions));
  }
  renderVersions();
}

function renderVersions() {
  if (!state.versions) return;
  const q = draft.query.trim().toLowerCase();
  const { latest_release: release, latest_snapshot: snapshot } = state.versions;
  const box = $("#new-versions");
  box.scrollTop = 0;
  if (draft.filter !== "release") {
    const list = state.versions.versions.filter(
      (v) => (draft.filter === "old" ? v.type.startsWith("old_") : v.type === draft.filter) && (!q || v.id.toLowerCase().includes(q)),
    );
    return box.replaceChildren(list.length
      ? h("div", { class: "all-rows" }, ...list.map((v) => h("button", { class: "vrow", type: "button", onclick: () => openMake(v.id) },
          h("span", {}, v.id), v.id === snapshot ? h("span", { class: "tag" }, "Newest") : null, h("span", { class: "vdate" }, day(v.releaseTime)))))
      : empty("No version matches that."));
  }
  const lines = releaseLines().filter((l) => !q || l.list.some((v) => v.id.includes(q) || (UPDATES[dropOf(v.id)]?.[0] || "").toLowerCase().includes(q)));
  // A search for one exact version opens on that one; otherwise on the one its picture is of, or the line's newest.
  const pick = (l) => l.list.find((v) => v.id === q) || (q && l.list.find((v) => UPDATES[v.id]?.[0].toLowerCase().includes(q))) || l.list.find((v) => v.id === artOf(v.id)) || l.list[0];
  const note = (l, v) => [month(v.releaseTime), l.list.length > 1 ? `${l.list.length} versions` : ""].filter(Boolean).join(" · ");
  const pictured = lines.filter((l) => artOf(pick(l).id)), plain = lines.filter((l) => !pictured.includes(l));
  box.replaceChildren(...[
    pictured.length ? h("div", { class: "all-new" }, ...pictured.map((l) => {
      const v = pick(l);
      return h("button", { class: "tile tile-new", type: "button", onclick: () => openMake(v.id) },
        h("span", { class: "tile-cover" }, h("img", { src: `img/mc/${artOf(v.id)}-card.webp`, width: "640", height: "360", alt: "", draggable: "false" })),
        h("span", { class: "tile-main" }, h("b", {}, v.id), h("span", {}, v.id === release ? `Newest · ${note(l, v)}` : note(l, v))));
    })) : null,
    plain.length ? h("div", { class: "all-old" }, ...plain.map((l) => {
      const v = pick(l);
      return h("button", { class: "old", type: "button", onclick: () => openMake(v.id) }, h("b", {}, v.id === q ? v.id : l.key), h("span", {}, UPDATES[dropOf(v.id)]?.[0] || month(v.releaseTime)));
    })) : null,
    lines.length ? null : empty("No version matches that."),
  ].filter(Boolean));
}

// ---- the window

const builds = new Map(); // "fabric 26.4" -> that loader's builds for it, newest first (a promise)
function buildsOf(loader, version) {
  const key = `${loader} ${version}`;
  if (!builds.has(key)) builds.set(key, invoke("get_loader_versions", { loader, mcVersion: version }).catch((err) => { builds.delete(key); throw err; }));
  return builds.get(key);
}

function openMake(version) {
  draft.picture = null;
  for (const id of ["#new-name", "#mk-q"]) $(id).value = "";
  $("#new-error").textContent = "";
  draft.q = "";
  draft.loader = remember("loader") || "fabric";
  makeVersion(version);
  $("#dlg-make").showModal();
}

/** Puts a version in the window: its picture, what it brought, and which types there are for it. */
function makeVersion(id) {
  const v = state.versions.versions.find((x) => x.id === id);
  const release = v?.type === "release";
  draft.version = id;
  draft.types = {};
  $("#mk-title").textContent = id;
  $("#new-name").placeholder = id;
  $("#mk-name-note").textContent = `Leave it empty and it's called ${id}.`;
  const drop = release ? dropOf(id) : null;
  $("#mk-about").textContent = release
    ? [UPDATES[drop]?.[0], UPDATES[lineOf(id)]?.[1] || `Released ${day(v.releaseTime)}.`].filter(Boolean).join(". ")
    : v?.type === "snapshot" ? "An early look at the next update. A world opened in it may not open in a release again, so play on a copy."
    : "From Minecraft's early years. There are no mod loaders for it, and few servers.";
  const line = release ? releaseLines().find((l) => l.key === lineOf(id)).list : [];
  $("#new-version-field").hidden = line.length < 2;
  $("#new-version").replaceChildren(...line.map((x) => h("option", { value: x.id, selected: x.id === id }, UPDATES[x.id] ? `${x.id}, ${UPDATES[x.id][0]}` : x.id)));
  drawMakeCover();
  if (v?.type.startsWith("old_")) {
    for (const l of TYPES) draft.types[l] = [];
    return makeType("vanilla");
  }
  makeType(draft.loader);
  findTypes();
}

/** Looks up which loaders exist for the version. The type picked last time stays if there is one of it. */
async function findTypes() {
  const id = draft.version;
  await Promise.all(TYPES.filter((l) => !draft.types[l]).map(async (l) => {
    const list = await buildsOf(l, id).catch(() => null);
    if (draft.version !== id) return;
    draft.types[l] = list;
    drawTypes();
  }));
  if (draft.version !== id || draft.loader === "vanilla") return;
  const have = draft.types[draft.loader];
  if (have && !have.length) makeType(TYPES.find((l) => draft.types[l]?.length) || "vanilla");
}

function makeType(loader) {
  draft.loader = loader;
  if (draft.picks.size && $("#dlg-make").open) toast("The mods you picked are unticked: mods are made for one version and one type.");
  draft.picks.clear(); // mods are made for one version and one type
  drawTypes();
  findMakeMods();
}

function drawTypes() {
  for (const b of $$("#new-loader button")) {
    const l = b.dataset.l, list = draft.types[l];
    b.setAttribute("aria-pressed", String(l === draft.loader));
    b.disabled = !!list && !list.length;
    b.title = b.disabled ? `There's no ${LOADER[l]} for ${draft.version}` : "";
  }
  $("#mk-type-about").textContent = LOADER_ABOUT[draft.loader];
  const pick = $("#new-lv"), list = draft.types[draft.loader], was = pick.value;
  pick.hidden = draft.loader === "vanilla";
  pick.disabled = !list?.length;
  pick.replaceChildren(...(list?.length ? list.map((v, i) => h("option", { value: v, selected: v === was }, i ? v : `${v} (newest)`))
    : [h("option", { value: "" }, list === null ? "Couldn't look it up" : "Looking it up")]));
}

/** Your picture, or the one it gets by itself, with the button to change it. */
function drawMakeCover() {
  const mine = draft.picture?.src;
  $("#mk-cover").replaceChildren(
    mine ? h("img", { src: mine, width: "640", height: "360", alt: "Your picture" }) : cover({ id: "", version: draft.version }),
    h("div", { class: "mk-cover-acts" },
      h("button", { class: "btn btn-sm", type: "button", onclick: async () => { const p = await pickPicture(); if (p) { draft.picture = p; drawMakeCover(); } } }, icon("image", "i-sm"), mine ? "Change picture" : "Use your own picture"),
      mine ? h("button", { class: "btn btn-sm", type: "button", onclick: () => { draft.picture = null; drawMakeCover(); } }, "Take it off") : null));
}

/** Whether any part of a picture is see-through, read from a small copy of it. */
function seeThrough(picture) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  g.drawImage(picture, 0, 0, 64, 64);
  const px = g.getImageData(0, 0, 64, 64).data;
  for (let i = 3; i < px.length; i += 4) if (px[i] < 250) return true;
  return false;
}

/** Asks for a picture file. Answers with it no wider than a big screen (a JPEG, or a WebP when parts are see-through), or null. */
function pickPicture() {
  return new Promise((done) => {
    const input = $("#picture-file");
    input.value = "";
    input.oncancel = () => done(null);
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return done(null);
      try {
        if (file.size > 60 * 1024 * 1024) throw new Error("too big");
        const bmp = await createImageBitmap(file);
        const k = Math.min(1, 2560 / bmp.width, 2560 / bmp.height);
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(bmp.width * k));
        c.height = Math.max(1, Math.round(bmp.height * k));
        c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close();
        const src = c.toDataURL(seeThrough(c) ? "image/webp" : "image/jpeg", 0.88);
        done({ src, data: src.slice(src.indexOf(",") + 1) });
      } catch {
        toast("That picture couldn't be opened. Try a PNG or a JPG.", "bad");
        done(null);
      }
    };
    input.click();
  });
}

let makeTicket = 0;
async function findMakeMods(more) {
  const ticket = ++makeTicket;
  if (!more) Object.assign(draft, { hits: [], total: 0 });
  draft.error = "";
  draft.loading = draft.loader !== "vanilla";
  drawMakeMods();
  if (!draft.loading) return;
  try {
    const page = await invoke("search_mods", { source: "modrinth", query: draft.q, kind: "mod", mcVersion: draft.version, loader: draft.loader, offset: draft.hits.length, sort: draft.q ? "" : "downloads", category: "" });
    if (ticket !== makeTicket) return;
    draft.hits = draft.hits.concat(page.hits);
    draft.total = page.total;
  } catch (err) {
    if (ticket !== makeTicket) return;
    draft.error = String(err);
  }
  draft.loading = false;
  drawMakeMods();
}

function countPicks() {
  $("#mk-count").textContent = draft.picks.size ? `${draft.picks.size} picked` : "";
}

function drawMakeMods() {
  const box = $("#mk-mods"), plain = draft.loader === "vanilla";
  $("#mk-find").hidden = plain;
  countPicks();
  if (plain) return box.replaceChildren(h("p", { class: "mk-none" }, "Vanilla runs without mods. Pick another type to add some."));
  const row = (hit) => h("label", { class: "mk-mod" },
    h("input", { type: "checkbox", checked: draft.picks.has(hit.id), onchange: (ev) => {
      if (ev.target.checked) draft.picks.set(hit.id, hit);
      else draft.picks.delete(hit.id);
      countPicks();
    } }),
    thumb(hit.icon, hit.title, "thumb-sm"),
    h("span", { class: "mk-mod-text" }, h("strong", {}, hit.title), h("small", {}, hit.description)));
  // What's ticked stays on top of a new search. Libraries come along by themselves, so they're only listed when looked for.
  const ticked = [...draft.picks.values()].filter((p) => !draft.hits.some((x) => x.id === p.id));
  const found = draft.hits.filter((x) => draft.q || !x.categories?.includes("library"));
  const top = box.scrollTop, done = !draft.loading && !draft.error;
  box.replaceChildren(...[
    ...ticked.map(row), ...found.map(row),
    draft.error ? empty(draft.error, "Try again", () => findMakeMods(draft.hits.length > 0)) : null,
    draft.loading ? h("div", { class: "mk-wait" }, waitLine("Looking for mods")) : null,
    done && !found.length ? h("p", { class: "mk-none" }, draft.q ? `Nothing called "${draft.q}" for ${LOADER[draft.loader]} ${draft.version}.` : `No mods for ${LOADER[draft.loader]} ${draft.version} yet.`) : null,
    done && draft.hits.length < draft.total ? h("button", { class: "btn mk-more", type: "button", onclick: () => findMakeMods(true) }, "Show more") : null,
  ].filter(Boolean));
  box.scrollTop = top;
}

async function createInstance(andPlay) {
  const error = $("#new-error");
  error.textContent = "";
  const { version, loader, picture } = draft, picks = [...draft.picks.values()];
  const loaderVersion = loader === "vanilla" ? "" : $("#new-lv").value;
  if (loader !== "vanilla" && !loaderVersion) {
    const failed = draft.types[loader] === null;
    error.textContent = failed ? `${LOADER[loader]} couldn't be looked up. Check your connection; it's trying again now.` : `Still looking up ${LOADER[loader]}. Give it a second.`;
    if (failed) findTypes();
    return;
  }
  for (const b of [$("#new-play"), $("#new-create")]) b.disabled = true;
  try {
    const inst = await invoke("create_instance", { name: $("#new-name").value, version, loader, loaderVersion });
    if (picture) await invoke("set_instance_picture", { instance: inst.id, data: picture.data }).catch(fail);
    state.selected = inst.id;
    remember("selected", inst.id);
    await refresh();
    $("#dlg-make").close();
    versionsSide("yours");
    show("play");
    if (picks.length) await addPicks(inst, picks);
    if (andPlay === true) play(inst.id);
    else if (state.settings?.prefetch) {
      toast(`${inst.name} is made. Its game files are downloading now, so Play starts sooner.`, "good");
      prefetch(inst.id);
    } else toast(`${inst.name} is ready. Press Play and it downloads what it needs.`, "good");
  } catch (err) {
    if ($("#dlg-make").open) error.textContent = String(err);
    else fail(err);
  } finally {
    for (const b of [$("#new-play"), $("#new-create")]) b.disabled = false;
  }
}

/** The mods that were ticked, one after another; the Play button shows how far it is. One that fails doesn't stop the rest. */
async function addPicks(inst, picks) {
  const missed = [];
  for (const [i, hit] of picks.entries()) {
    state.busy.set(inst.id, { id: inst.id, stage: `Adding ${hit.title}`, done: i, total: picks.length });
    if (i) status();
    else renderPlay();
    try {
      await invoke("install_mod", { instance: inst.id, source: hit.source, project: hit.id, kind: "mod", title: hit.title, icon: hit.icon });
    } catch (err) {
      missed.push(`${hit.title}: ${err}`);
    }
  }
  const fixed = await invoke("fix_dependencies", { instance: inst.id }).catch(() => null);
  if (fixed?.unknown?.length) missed.push(`${fixed.unknown.join(", ")}: another mod needs it, and it isn't on Modrinth for this version.`);
  state.busy.delete(inst.id);
  renderPlay();
  renderTiles();
  if (missed.length) toast(`Couldn't add ${missed.join(" ")}`, "bad");
}

// ---------------------------------------------------------------- mods

const modsInstance = () => state.instances.find((i) => i.id === state.mods.instance);
let searchTicket = 0;

async function enterMods() {
  const m = state.mods;
  if (!modsInstance()) m.instance = current()?.id || "";
  const label = (i) => (i.name.includes(i.version) ? `${i.name} (${LOADER[i.loader]})` : `${i.name} (${LOADER[i.loader]} ${i.version})`);
  $("#mods-instance").replaceChildren(...state.instances.map((i) => h("option", { value: i.id, selected: i.id === m.instance }, label(i))));
  await loadInstalled();
  drawMods();
  if (modsInstance() && m.updatesFor !== m.instance && m.kind !== "modpack" && state.view === "mods") checkModUpdates(false);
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
  box.hidden = m.source !== "modrinth";
  box.replaceChildren(h("option", { value: "" }, "All categories"),
    ...(CATEGORIES[m.kind] || []).map((c) => h("option", { value: c, selected: c === m.category }, label(c))));
}

/** Both sides of the page: what this version has, and everything there is to add. A modpack becomes a version of its own,
    so it needs no left side. The library is only asked again when something about the question changed. */
function drawMods() {
  const m = state.mods;
  const pack = m.kind === "modpack";
  const inst = modsInstance();
  $("#pane-yours").hidden = pack || !inst;
  $("#mods-panes").classList.toggle("one", pack || !inst);
  $(".mods-for").hidden = pack || !inst;
  $("#mods-source").hidden = !state.features.curseforge;
  renderCats();
  renderInstalled();
  const asked = JSON.stringify([m.source, m.kind, m.query, m.sort, m.category, pack ? "" : `${inst?.version} ${inst?.loader}`]);
  if (asked === m.asked && !m.error) return renderResults();
  m.asked = asked;
  search(true);
}

function blocked() {
  const m = state.mods;
  const inst = modsInstance();
  if (m.source === "curseforge" && !state.features.curseforge) {
    return empty("CurseForge isn't available in this version yet. Modrinth has most of the same mods.", "Use Modrinth", () => document.querySelector("[data-s=modrinth]").click());
  }
  // A modpack brings its own version and loader, so it needs no version first.
  if (m.kind === "modpack") return null;
  if (!inst) return empty("Mods go into a version, so make one first.", "New version", openNew);
  if (m.kind === "mod" && inst.loader === "vanilla") {
    return empty(`${inst.name} is plain Minecraft, with no mod loader. Make a version with Fabric, Quilt, Forge or NeoForge to add mods.`, "New version", openNew);
  }
  return null;
}

async function search(reset) {
  const m = state.mods;
  if (reset) {
    m.hits = [];
    m.total = 0;
  }
  m.error = "";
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
  if (m.error && !m.hits.length) return box.replaceChildren(empty(m.error, "Try again", () => search(true)));
  if (!m.hits.length) {
    return box.replaceChildren(...(m.loading ? Array.from({ length: 6 }, () => h("div", { class: "skeleton" })) : [empty("Nothing found. Try another search.")]));
  }
  // Rows that didn't change stay as they are, so pictures don't flash and the keyboard keeps its place.
  const before = new Map([...box.children].filter((el) => el.hit).map((el) => [el.hit, el]));
  const held = document.activeElement?.closest?.("#mods-results > .hit");
  const at = held ? [held.dataset.key, [...held.querySelectorAll("button")].indexOf(document.activeElement)] : null;
  const rows = m.hits.map((hit) => {
    const key = `${hit.source}:${hit.id}`;
    const sig = JSON.stringify([m.kind, m.instance, m.installing.has(key), m.installed.some((x) => x.source === hit.source && x.project === hit.id), hit]);
    if (before.has(sig)) return before.get(sig);
    const el = hitRow(hit);
    el.hit = sig;
    el.dataset.key = key;
    return el;
  });
  if (rows.length !== box.children.length || rows.some((el, i) => box.children[i] !== el)) {
    box.replaceChildren(...rows);
    if (at) {
      const buttons = rows.find((el) => el.dataset.key === at[0])?.querySelectorAll("button:not([disabled])") || [];
      (buttons[at[1]] || buttons[0])?.focus({ preventScroll: true });
    }
  }
  more.hidden = m.hits.length >= m.total;
  more.disabled = m.loading;
  more.textContent = m.loading ? "Loading" : m.error ? "Couldn't load more. Try again" : "Load more";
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
function markdown(src, refs = new Map()) {
  // "[name]: https://..." lines give the addresses for [words][name].
  src = src.replace(/^ {0,3}\[([^\]\n]+)\]:\s*<?(\S+?)>?(?:\s+"[^"]*")?\s*$/gm, (_, name, url) => { refs.set(name.toLowerCase(), url); return ""; });
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const address = (s) => s.replace(/"/g, "%22").replace(/</g, "%3C");
  const inline = (s) => {
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(esc(c)) - 1}\u0000`);
    // A backslash before a sign means the sign itself.
    s = s.replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, (_, c) => `\u0001${c.charCodeAt(0)}\u0001`);
    s = s
      .replace(/<(https:\/\/[^\s>]+)>/g, (_, url) => `<a href="${address(url)}">${esc(url)}</a>`)
      .replace(/(!?)\[([^\]]+)\]\[([^\]]*)\]/g, (all, bang, words, name) => {
        const url = refs.get((name || words).toLowerCase());
        return url ? (bang ? `<img alt="${esc(words)}" src="${address(url)}">` : `<a href="${address(url)}">${words}</a>`) : all;
      })
      .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, alt, url) => `<img alt="${esc(alt)}" src="${address(url)}">`)
      .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, words, url) => `<a href="${address(url)}">${words}</a>`)
      .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?![\w*])/g, "$1<em>$2</em>")
      .replace(/(^|[\s(>])_([^_\n]+)_(?=$|[\s).,;:!?<])/g, "$1<em>$2</em>")
      .replace(/~~([^~]+)~~/g, "<del>$1</del>")
      .replace(/(^|[\s(])(https:\/\/[^\s<)"]*[^\s<)".,;:!?'])/g, '$1<a href="$2">$2</a>');
    return s.replace(/\u0001(\d+)\u0001/g, (_, c) => esc(String.fromCharCode(Number(c)))).replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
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
      html += `<blockquote>${markdown(inner.join("\n"), refs)}</blockquote>`;
      continue;
    }
    if (listItem.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const indent = (l) => /^\s*/.exec(l)[0].replace(/\t/g, "    ").length;
      const at = indent(line);
      const items = []; // each point's own lines; what's further in belongs to it
      for (; i < lines.length; i++) {
        const l = lines[i], next = lines[i + 1] || "";
        if (!l.trim()) {
          if (!next.trim() || !(indent(next) > at + 1 || (listItem.test(next) && indent(next) >= at))) break;
          items[items.length - 1].push("");
        } else if (listItem.test(l) && indent(l) <= at + 1) {
          if (indent(l) < at || /^\s*\d/.test(l) !== ordered) break;
          items.push([l.replace(listItem, "")]);
        } else if (indent(l) > at + 1 || !blockStart(l)) items[items.length - 1].push(l);
        else break;
      }
      const point = ([first, ...rest]) => {
        const cut = rest.findIndex((l) => !l.trim() || blockStart(l));
        const own = cut < 0 ? rest : rest.slice(0, cut);
        const inner = cut < 0 ? [] : rest.slice(cut);
        const off = Math.min(...inner.filter((l) => l.trim()).map(indent));
        return `<li>${inline([first, ...own.map((l) => l.trim())].join(" "))}${inner.some((l) => l.trim()) ? markdown(inner.map((l) => l.replace(/\t/g, "    ").slice(off)).join("\n"), refs) : ""}</li>`;
      };
      html += `<${ordered ? "ol" : "ul"}>${items.map(point).join("")}</${ordered ? "ol" : "ul"}>`;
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

let projectTurn = 0; // only the page asked for last is drawn

async function openProject(hit) {
  const turn = ++projectTurn;
  const dialog = $("#dlg-mod");
  const page = $("#mod-page");
  $("#mod-lightbox").hidden = true;
  page.replaceChildren(h("div", { class: "mod-loading" }, h("span", { class: "spinner", "aria-hidden": "true" }), " Loading"));
  if (!dialog.open) dialog.showModal();
  let d;
  try {
    d = await invoke("project_details", { source: hit.source, id: hit.id });
  } catch (err) {
    if (turn === projectTurn) page.replaceChildren(h("div", { class: "mod-loading" }, empty(String(err), "Close", () => dialog.close())));
    return;
  }
  if (turn !== projectTurn) return;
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
        if ($("#dlg-mod").open && turn === projectTurn) openProject(hit);
      } }, icon("download"), busy ? "Installing" : pack ? "Add as a version" : `Install to ${modsInstance()?.name || "your version"}`);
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
        !pack && modsInstance() ? h("button", { class: "btn btn-line", type: "button", title: "Every version of it, with the one that suits your Minecraft marked", onclick: () => {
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
    const { files, missed } = await invoke("install_mod", { instance: inst.id, source: hit.source, project: hit.id, kind: m.kind, title: hit.title, icon: hit.icon });
    // What the mod itself says it needs, beyond what Modrinth lists.
    const more = m.kind === "mod" ? await invoke("fix_dependencies", { instance: inst.id }).catch(() => null) : null;
    if (more?.added?.length) files.push(...more.added);
    const extra = files.length - 1;
    toast(extra > 0 ? `Installed ${hit.title} and ${extra} mod${extra === 1 ? "" : "s"} it needs.` : `Installed ${hit.title}.`, "good");
    if (more?.unknown?.length) toast(`Your mods also need ${more.unknown.join(", ")}, which isn't on Modrinth. Add it yourself, or the game may not start.`, "bad");
    // Fabric and Quilt were just looked over by fix_dependencies; for the others this is all that's known.
    else if (missed.length && !["fabric", "quilt"].includes(inst.loader)) toast(`${hit.title} also needs ${missed.join(", ")}, which couldn't be added for ${inst.version}. The game may not start without it.`, "bad");
    await loadInstalled();
    renderInstalled();
  } catch (err) {
    fail(err);
  }
  m.installing.delete(key);
  renderResults();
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
    toast(`${hit.title} is ready as its own version.`, "good", { label: "Go to Play", run: () => show("play") });
    const n = result.skipped.length;
    if (n) {
      const some = result.skipped.slice(0, 3).join(", ");
      toast(`${n} file${n === 1 ? "" : "s"} can only be downloaded from CurseForge's website: ${some}${n > 3 ? " and more" : ""}.`, "bad");
    }
  } catch (err) {
    fail(err);
  }
  m.installing.delete(key);
  renderResults();
}

/** Points the Mods page at a version; what was known about another one's files goes. */
function modsFor(id) {
  if (state.mods.instance === id) return;
  Object.assign(state.mods, { instance: id, installed: [], updates: new Map(), unchecked: [], updatesFor: "" });
}

async function loadInstalled() {
  const inst = modsInstance();
  const list = inst ? await invoke("list_mods", { instance: inst.id }).catch(() => []) : [];
  if (modsInstance()?.id === inst?.id) state.mods.installed = list;
}

/** Files Modrinth doesn't know can't be checked, so they aren't called up to date. */
function uncheckedNote(names) {
  if (!names.length) return "";
  return names.length === 1 ? `Up to date, except ${names[0]}: it isn't on Modrinth, so check it yourself.`
    : `Up to date, except ${names.length} files that aren't on Modrinth. Check those yourself.`;
}

function instBar() {
  const m = state.mods;
  const inst = modsInstance();
  if (!inst || m.kind === "modpack") return;
  const mine = m.installed.filter((x) => x.kind === m.kind);
  const ups = mine.filter((x) => m.updates.has(x.file));
  const on = mine.filter((x) => x.enabled).length;
  $("#installed-count").textContent = mine.length ? String(mine.length) : "";
  const filter = $("#inst-filter");
  filter.replaceChildren(...[["all", "All", mine.length], ["on", "On", on], ["off", "Off", mine.length - on], ["updates", "With updates", ups.length]]
    .map(([v, t, n]) => h("option", { value: v, selected: v === m.filter }, `${t} (${n})`)));
  filter.hidden = !mine.length;
  $("#inst-bar").hidden = !mine.length;
  const checked = m.updatesFor === inst.id;
  $("#inst-status").textContent = m.checking ? "Looking for newer versions"
    : m.checkError && checked ? "Couldn't check for updates just now."
    : !checked ? ""
    : ups.length ? `${ups.length} ${ups.length === 1 ? "update" : "updates"} for ${inst.version}`
    : uncheckedNote(m.unchecked) || "Everything is up to date.";
  $("#inst-status").title = checked && m.unchecked.length ? `Not on Modrinth: ${m.unchecked.join(", ")}` : "";
  const button = $("#inst-check");
  const busy = m.updating.size > 0;
  if (ups.length) {
    button.className = "btn btn-sm btn-gold";
    button.replaceChildren(icon("download", "i-sm"), busy ? "Updating" : `Update all ${ups.length}`);
    button.disabled = busy || inst.running;
    button.title = inst.running ? "Close Minecraft to update" : "";
    button.onclick = () => reviewUpdates(ups);
  } else {
    button.className = "btn btn-sm btn-line";
    button.replaceChildren(m.checking ? "Checking" : "Check for updates");
    button.disabled = m.checking;
    button.title = "";
    button.onclick = () => checkModUpdates(true);
  }
}

function renderInstalled() {
  const m = state.mods;
  const box = $("#mods-yours");
  if (m.kind === "modpack" || !modsInstance()) return box.replaceChildren();
  instBar();
  const q = m.query.trim().toLowerCase();
  const mine = m.installed.filter((x) => x.kind === m.kind);
  const list = mine.filter((x) =>
    (!q || `${x.title} ${x.description} ${x.authors} ${x.file}`.toLowerCase().includes(q)) &&
    (m.filter === "all" || (m.filter === "on" && x.enabled) || (m.filter === "off" && !x.enabled) || (m.filter === "updates" && m.updates.has(x.file))));
  if (!list.length) {
    const why = !mine.length ? `No ${KIND[m.kind]} here yet. Install one from the right and it shows up.`
      : q ? `None of yours match "${m.query.trim()}".`
      : m.filter === "updates" ? (m.checking ? "Looking for newer versions." : "No updates. Everything is on its newest version.")
      : m.filter === "off" ? "Nothing is switched off." : "Nothing is switched on.";
    return box.replaceChildren(empty(why));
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
        next?.big ? h("span", { class: "tag" }, "Big update") : x.version ? h("span", { class: "ver" }, x.version) : null),
      // With an update waiting, what's new matters more than what the mod is.
      next ? notes(`What's new in ${next.version}`, next.changelog) || h("div", { class: "irow-sub" }, `${next.version} is out`)
        : sub ? h("div", { class: "irow-sub" }, sub) : null),
    h("div", { class: "irow-side" },
      next ? h("button", {
        class: "btn btn-sm btn-update", disabled: busy || inst?.running,
        title: inst?.running ? "Close Minecraft to update" : `Update to ${next.version}`, onclick: () => updateMods([x.file]),
      }, busy ? "Updating" : "Update") : null,
      x.kind === "mod"
        ? h("label", { class: "switch", title: x.enabled ? "On" : "Off" },
            h("input", { type: "checkbox", checked: x.enabled, "aria-label": `${x.title} on`, onchange: () => toggleMod(x) }), h("span"))
        : null,
      h("div", { class: "irow-tools" },
        known && inst ? h("button", { class: "tool", type: "button", title: "Pick a version", "aria-label": `Pick a version of ${x.title}`, onclick: () => openVersions(inst, x, false) }, icon("history")) : null,
        h("button", { class: "tool tool-bad", type: "button", title: "Remove", "aria-label": `Remove ${x.title}`, onclick: () => removeMod(x) }, icon("trash")))));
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
    const { updates: list, unchecked } = await invoke("check_updates", { instance: inst.id });
    if (m.instance === inst.id) {
      m.updates = new Map(list.map((u) => [u.file, u]));
      m.unchecked = unchecked;
      await loadInstalled();
      if (manual && !list.length) toast(uncheckedNote(unchecked) || "Everything is up to date.");
      else if (manual && !m.installed.some((x) => x.kind === m.kind && m.updates.has(x.file))) toast(`Nothing newer here, but there ${list.length === 1 ? "is 1 update" : `are ${list.length} updates`} under Mods, Resource packs or Shaders.`);
    }
  } catch (err) {
    if (m.instance === inst.id) m.checkError = String(err);
    if (manual) fail(err);
  } finally {
    m.checking = false;
    if (m.instance === inst.id) m.updatesFor = inst.id;
  }
  renderInstalled();
  // Another version was picked while this one was checked: it gets its own check now.
  if (m.instance !== inst.id && m.updatesFor !== m.instance && m.kind !== "modpack" && state.view === "mods") checkModUpdates(false);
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
  const { instance, updates } = state.mods;
  try {
    await invoke("toggle_mod", { instance, kind: x.kind, file: x.file });
    // A switched-off file has ".disabled" on its name; what's known about its update goes with it.
    const u = updates.get(x.file);
    if (u) {
      const file = x.file.endsWith(".disabled") ? x.file.slice(0, -9) : `${x.file}.disabled`;
      updates.delete(x.file);
      updates.set(file, { ...u, file });
    }
  } catch (err) {
    fail(err);
  }
  await loadInstalled();
  renderInstalled();
}

async function removeMod(x) {
  if (!(await ask(`Remove ${x.title}?`, `The file goes to the ${BIN}. You can install it again any time.`, "Remove"))) return;
  try {
    await invoke("remove_mod", { instance: state.mods.instance, kind: x.kind, file: x.file });
    state.mods.updates.delete(x.file);
    state.mods.unchecked = state.mods.unchecked.filter((n) => n !== x.title && n !== x.file);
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
  openDrop("#who", "#acct-menu");
}

function renderAcctMenu() {
  const rows = state.accounts.map((a) => h("div", { class: a.selected ? "acct-row is-selected" : "acct-row" },
    h("button", { class: "acct-pick", type: "button", "aria-pressed": String(!!a.selected), onclick: () => (a.selected ? null : useAccount(a.uuid)) },
      a.selected && state.face ? h("img", { class: "face", src: state.face, width: "28", height: "28", alt: "" }) : h("span", { class: "ring ring-sm", "aria-hidden": "true" }, a.name.charAt(0).toUpperCase()),
      h("span", { class: "acct-name" }, h("strong", {}, a.name), h("small", {}, a.selected ? "Plays when you press Play" : "Switch to this account"))),
    a.selected ? h("span", { class: "ok" }, icon("check", "i-sm")) : null,
    h("button", { class: "tool tool-bad", type: "button", title: "Sign out", "aria-label": `Sign out ${a.name}`, onclick: () => signOut(a) }, icon("close"))));
  const item = (pic, text, run) => h("button", { class: "menu-item", type: "button", onclick: () => { closeDrop(); run(); } }, icon(pic), text);
  $("#acct-menu").replaceChildren(
    ...(rows.length ? rows : [h("p", { class: "acct-none" }, "No account yet. Minecraft needs the Microsoft account that owns Java Edition.")]),
    item("plus", rows.length ? "Add another account" : "Sign in", addAccount),
    h("div", { class: "menu-line" }),
    item("hanger", "Wardrobe", () => show("wardrobe")),
    item("image", "Screenshots", () => show("shots")));
}

// ---------------------------------------------------------------- the bell

// Only things that really are new and that you can do something about; when there are none, it says what would show up.
const bell = { mods: [] }; // mods a moved version was waiting for that are out now

function news() {
  const list = [];
  if (update.ready) list.push({ title: `Launcher ${plainVersion(update.ready.version)} is ready`, note: "It takes a few seconds, then the launcher opens again.", act: "Update", run: installUpdate });
  for (const p of fr.data?.incoming || []) {
    list.push({ title: `${p.name || "A player"} wants to be friends`, note: "You'll see when each other is playing.", act: "Accept", stay: true, run: async () => { if (!(await friendDo("friend_add", { name: p.uuid }))) toast($("#fr-error").textContent, "bad"); } });
  }
  for (const c of talk.data?.chats || []) {
    if (!c.unread || !friendOf(c.uuid)) continue;
    const said = c.last && !c.last.mine ? c.last.text : "";
    list.push({ title: `${nameOf(c.uuid)} wrote to you`, note: said ? (said.length > 90 ? `${said.slice(0, 89)}…` : said) : newLine(c.unread), act: "Read", run: () => openTalk(c.uuid) });
  }
  if (!party.data?.party) {
    for (const i of party.data?.invites || []) {
      list.push({ title: `${i.leaderName || "A friend"} invited you to a party`, note: [i.label, i.server].filter(Boolean).join(" · ") || "Play together", act: "See it", run: openParty });
    }
  }
  if (newYearGift()) list.push({ title: "Happy New Year", note: `${amountOf(newYearGift().amount)} Stardust for you, today only.`, act: "Claim", run: openNewYear });
  if (sd.data && !sd.data.daily.claimed) {
    const { amounts, day } = sd.data.daily, gift = giftOn(sd.data, day);
    list.push({ title: gift ? `${gift.name} are ready` : `${amounts[day - 1]} Stardust is ready`, note: "Today's reward.", act: "Claim", run: openStardust });
  }
  for (const a of bell.mods) {
    list.push({ title: `${a.title} ${a.version} is out`, note: `${a.instance_name} was waiting for it.`, act: "Add it", run: () => addWaited(a) });
  }
  return list;
}

function drawBell() {
  const list = news();
  $("#bell-dot").hidden = !list.length;
  $("#bell").setAttribute("aria-label", list.length ? `Notifications, ${list.length} new` : "Notifications");
  $("#bell-menu").replaceChildren(
    h("h2", {}, "Notifications"),
    ...(list.length ? list.map((n) => h("div", { class: "news" },
      h("strong", {}, n.title), h("p", {}, n.note),
      h("button", { class: "btn btn-line btn-sm", type: "button", onclick: () => { if (!n.stay) closeDrop(); n.run(); } }, n.act)))
      : [h("p", { class: "none" }, "Nothing new. Friend requests, party invites, launcher updates and your daily Stardust show up here.")]));
}

async function useAccount(uuid) {
  try {
    state.accounts = await invoke("select_account", { uuid });
  } catch (err) {
    fail(err);
  }
  otherAccount();
  renderAcctMenu();
}

async function signOut(a) {
  closeDrop();
  if (!(await ask(`Sign out ${a.name}?`, "The launcher forgets this account. You can add it again any time.", "Sign out"))) return;
  try {
    state.accounts = await invoke("remove_account", { uuid: a.uuid });
  } catch (err) {
    fail(err);
  }
  otherAccount();
}

/** Someone else is playing now: their face, character, Stardust and friends. */
function otherAccount() {
  state.face = "";
  renderWho();
  loadFace();
  loadStardust();
  loadWardrobe();
  // The party was the other account's; this one's is asked for once its friends are known.
  stopCountdown();
  Object.assign(party, { data: null, error: "" });
  redrawParty();
  loadFriends(true).finally(loadParty);
}

/** The selected account's face, cut from its skin, for the account button. Quietly skipped when offline. */
async function loadFace() {
  const who = signedInAs();
  if (!who) return;
  try {
    const p = await invoke("get_profile");
    const face = p.skin ? await faceOf(p.skin) : "";
    if (signedInAs() !== who) return;
    state.face = face;
    renderWho();
    renderAcctMenu();
  } catch {
    // no face: the initial stays
  }
}

async function addAccount() {
  let code;
  const dialog = $("#dlg-login");
  if (dialog.open) return;
  dialog.classList.remove("is-error");
  $("#login-code").textContent = "";
  $("#login-state").textContent = "Getting your code from Microsoft";
  $("#login-open").disabled = true;
  dialog.showModal();
  try {
    code = await invoke("login_start");
  } catch (err) {
    if (!dialog.open) return;
    dialog.close();
    return fail(err);
  }
  if (!dialog.open) return; // closed before the code came
  $("#login-open").disabled = false;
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
  $("#login-open").focus();
  try {
    state.accounts = await invoke("login_poll", { deviceCode: code.device_code, interval: code.interval, expiresIn: code.expires_in });
    dialog.close();
    const who = state.accounts.find((a) => a.selected);
    if (!wl.on) toast(who ? `Signed in as ${who.name}.` : "Signed in.", "good");
    otherAccount();
    renderAcctMenu();
  } catch (err) {
    if (String(err) === "cancelled") return;
    dialog.classList.add("is-error");
    $("#login-state").textContent = String(err);
  }
}

function renderWho() {
  const a = state.accounts.find((x) => x.selected);
  const who = $("#who");
  who.title = a ? a.name : "Not signed in";
  who.setAttribute("aria-label", a ? `${a.name}, your account` : "Not signed in, add an account");
  who.replaceChildren(a && state.face ? h("img", { class: "face", src: state.face, width: "28", height: "28", alt: "" })
    : h("span", { class: "ring ring-sm", "aria-hidden": "true" }, a ? a.name.charAt(0).toUpperCase() : icon("user", "i-sm")));
}

// ---------------------------------------------------------------- settings

let saveTimer = 0;

function renderSettings() {
  const s = state.settings;
  if (!s) return;
  // The slider stops 2 GB short of this computer's memory, so the system always keeps some.
  if (state.ram) {
    // An amount above that, set on a bigger PC, is shown as it is.
    $("#s-mem").max = String(Math.max(s.memory_mb, Math.min(32768, Math.max(2048, Math.floor((state.ram - 2048) / 512) * 512))));
    $("#s-mem-ram").textContent = ` This PC has ${Math.round(state.ram / 1024)} GB.`;
  }
  $("#s-mem").value = s.memory_mb;
  $("#s-gc").checked = s.tuned_gc;
  $("#s-min").checked = s.minimize_on_launch;
  $("#s-tray").checked = s.wait_in_tray;
  $("#s-check").checked = s.preflight;
  $("#s-gpu").checked = s.fast_gpu;
  $("#s-jei").checked = s.quiet_jei;
  $("#s-client").checked = s.client_everywhere;
  $("#s-prefetch").checked = s.prefetch;
  $("#s-discord").checked = s.discord_status;
  $("#s-friends").checked = s.friends_presence;
  $("#s-newyear").checked = s.theme === "newyear";
  newYearRow();
  $("#s-console").checked = remember("console") !== "off";
  $("#s-intro").checked = remember("intro") !== "off";
  $("#s-still").checked = remember("still") !== "on";
  updateRow();
  $("#s-java").value = s.java_path;
  $("#s-jvm").value = s.jvm_args;
  memLabel();
  renderKeep();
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
    wait_in_tray: $("#s-tray").checked,
    preflight: $("#s-check").checked,
    fast_gpu: $("#s-gpu").checked,
    quiet_jei: $("#s-jei").checked,
    client_everywhere: $("#s-client").checked,
    prefetch: $("#s-prefetch").checked,
    discord_status: $("#s-discord").checked,
    friends_presence: $("#s-friends").checked,
    java_path: $("#s-java").value.trim(),
    jvm_args: $("#s-jvm").value.trim(),
    keep_setup: $("#s-keep").checked,
    theme: $("#s-newyear").checked ? "newyear" : "",
  });
  if (themeOf(s.theme) !== document.documentElement.dataset.theme) applyTheme(s.theme);
  memLabel();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}

/** Writes changed settings straight away: when the typing pauses, and when the window loses focus or closes. */
async function saveNow() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  const s = state.settings;
  try {
    await invoke("save_settings", { settings: s });
    if (s.keep_setup) keepSoon();
    else await invoke("keep_forget").then(renderKeep);
    const saved = $("#saved");
    saved.textContent = "Saved";
    clearTimeout(saved.timer);
    saved.timer = setTimeout(() => (saved.textContent = ""), 1600);
  } catch (err) {
    fail(err);
  }
}

// ---------------------------------------------------------------- jump back in

// The selected instance's newest worlds and its servers (with live player counts), one click from playing them.
const jump = { id: "", data: null, pings: new Map() };

/** Straight into a world needs Minecraft 1.20 or newer (Quick Play); servers work on any version. */
function quickWorlds(version) {
  if (/^[a-z]/i.test(version)) return false;
  const w = /^(\d\d)w(\d\d)/.exec(version); // came with snapshot 23w14a
  if (w) return Number(w[1]) * 100 + Number(w[2]) >= 2314;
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
  // How many are on a server is asked again after a minute.
  if (!force && jump.id === inst.id && Date.now() - (jump.at || 0) < 60_000) return renderJump();
  if (!force && jump.id !== inst.id) jump.data = null;
  const id = (jump.id = inst.id);
  jump.at = Date.now();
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
  const worlds = d && inst && quickWorlds(inst.version) ? d.worlds : [];
  const servers = d ? d.servers : [];
  if (!inst || (!worlds.length && !servers.length)) {
    box.hidden = true;
    return box.replaceChildren();
  }
  // Three at most: the newest worlds, with room kept for the server on top of your list.
  const fromWorlds = worlds.slice(0, servers.length ? 2 : 3);
  const fromServers = servers.slice(0, 3 - fromWorlds.length);
  box.hidden = false;
  const off = inst.running || (state.busy.has(inst.id) && !state.prefetching.has(inst.id));
  const pic = (src) => (src ? h("img", { class: "jt-pic", src, width: "42", height: "42", alt: "" }) : h("span", { class: "jt-pic jt-blank" }, icon("globe")));
  const tile = (picture, title, line, label, go, live) => h("button", { class: "jump-tile", type: "button", disabled: off, title: label, "aria-label": label, onclick: go },
    picture,
    h("span", { class: "jt-text" }, h("strong", {}, title), h("small", {}, live ? h("span", { class: "jt-live", "aria-hidden": "true" }) : null, line)),
    h("span", { class: "jt-go", "aria-hidden": "true" }, icon("play")));
  box.replaceChildren(
    h("h2", {}, "Jump back in"),
    h("div", { class: "jump-row" },
      ...fromWorlds.map((w) => tile(pic(w.icon), w.id, w.modified ? `Played ${whenAgo(w.modified)}` : "World", `Play ${w.id}`, () => play(inst.id, { world: w.id }))),
      ...fromServers.map((s) => {
        const p = jump.pings.get(s.address);
        const line = !p ? "Checking" : p.error ? "Offline right now" : `${p.online.toLocaleString()} online · ${p.ms} ms`;
        return tile(pic(s.icon), s.name, line, `Join ${s.name}`, () => play(inst.id, { server: s.address }), p && !p.error);
      })));
}

// ---------------------------------------------------------------- friends

const fr = { data: null, error: "", at: 0, busy: false, who: "", turn: 0 }; // turn: an answer from before a newer change is dropped
// The open conversation and who wrote to you (the messages section below).
const talk = { data: null, with: "", msgs: [], more: false, loading: false, older: "", error: "", timer: 0, reporting: false, seen: {}, drafts: {} };
const signedInAs = () => state.accounts?.find((a) => a.selected)?.uuid || "";

async function loadFriends(force) {
  const who = signedInAs();
  if (!who) {
    Object.assign(fr, { data: null, error: "", who: "", busy: false, turn: fr.turn + 1 });
    return renderFriends();
  }
  if (fr.who !== who) {
    Object.assign(fr, { data: null, error: "", at: 0, who, busy: false });
    if (talk.with) closeTalk();
    Object.assign(talk, { data: null, seen: {}, drafts: {} });
  }
  if (fr.busy || (!force && Date.now() - fr.at < 30_000)) return renderFriends();
  fr.busy = true;
  const turn = ++fr.turn;
  renderFriends();
  try {
    // Who wrote to you comes with the list; if only that fails, the counts wait for the next time.
    const [data, chats] = await Promise.all([invoke("friends_get"), invoke("chat_get").catch(() => null)]);
    if (fr.turn !== turn) return;
    Object.assign(fr, { data, error: "" });
    if (chats) gotChats(chats);
  } catch (err) {
    if (fr.turn !== turn) return;
    fr.error = String(err);
  }
  fr.busy = false;
  fr.at = Date.now();
  renderFriends();
  if ($("#dlg-friends").open) renderFriendsDialog();
  if (talk.with) {
    $("#fr-title").textContent = nameOf(talk.with);
    drawSay();
  }
}

/** "Fabric 1.21.11", the way friends' versions are written. */
/** The launcher's own version as people read it: 1.0.0 is "1", 1.2.0 is "1.2". */
const plainVersion = (v) => String(v || "").replace(/(\.0)+$/, "");
const versionLabel = (i) => `${i.loader === "vanilla" ? "Minecraft" : LOADER[i.loader]} ${i.version}`;

async function joinFriend(f) {
  const mine = state.instances.filter((i) => !i.dev), number = String(f.version || "").split(" ").at(-1);
  let inst = mine.find((i) => versionLabel(i) === f.version && !i.running) || mine.find((i) => versionLabel(i) === f.version) || mine.find((i) => i.version === number);
  if (!inst) {
    inst = current();
    if (!inst) return openNew();
    // Many servers let several versions in, so it's still worth a try, but not without saying so.
    if (!(await ask(`Join with ${inst.name}?`, `${f.name || "Your friend"} plays on ${f.version || "a version the launcher doesn't know"}, and you don't have that one. The server may not let ${inst.name} in.`, "Join anyway"))) return;
  }
  if (inst.running) return toast(`${inst.name} is already running.`);
  play(inst.id, { server: f.server });
}

const initial = (name) => h("span", { class: "fr-dot", "aria-hidden": "true" }, (name || "?").slice(0, 1).toUpperCase());

/** The Friends button under Play: how many are playing, and a count when someone asked. The drawer has the rest. */
function renderFriends() {
  drawBell();
  frSlot.hidden = !signedInAs();
  if (frSlot.hidden) return;
  const on = fr.data?.friends.filter((f) => f.online).length || 0;
  const asks = (fr.data?.incoming.length || 0) + (party.data?.party ? 0 : party.data?.invites?.length || 0);
  const unread = unreadAll();
  const text = party.data?.party ? "In a party" : on ? `${on} playing` : "Friends";
  const waiting = [asks && `${plural(asks, "request")} waiting`, unread && newLine(unread).toLowerCase()].filter(Boolean).join(", ");
  frSlot.title = waiting ? `Friends: ${waiting}` : "Friends";
  frSlot.setAttribute("aria-label", `Friends: ${text}${waiting ? `, ${waiting}` : ""}`);
  frSlot.replaceChildren(...[icon("users"), h("span", {}, text), asks + unread ? h("span", { class: "slot-tag" }, String(asks + unread)) : null].filter(Boolean));
}

function openFriends() {
  $("#fr-error").textContent = "";
  renderFriendsDialog();
  $("#dlg-friends").showModal();
  loadFriends(true);
}

/** Draws a part of the page again and puts the keyboard back where it was in it: the same field, or the same button on the same row. */
function keepPlace(box, draw) {
  const at = document.activeElement;
  if (!box || !at || at === box || !box.contains(at)) return draw();
  const row = (el) => el.closest(".fr-line")?.querySelector("strong")?.textContent;
  const name = (el) => el.dataset.talk || el.getAttribute("aria-label") || el.textContent;
  const id = at.id, was = [row(at), name(at)];
  const caret = at.matches("input:not([type=checkbox]):not([type=radio])") ? [at.selectionStart, at.selectionEnd] : null;
  const out = draw();
  if (at.isConnected) return out;
  const next = id ? document.getElementById(id) : [...box.querySelectorAll("button")].find((b) => row(b) === was[0] && name(b) === was[1]);
  next?.focus();
  if (next && caret && caret[0] != null) next.setSelectionRange(...caret);
  return out;
}

const renderFriendsDialog = () => keepPlace($("#fr-lists"), drawFriendsDialog);

function drawFriendsDialog() {
  const d = fr.data || { friends: [], incoming: [], outgoing: [] };
  const act = (label, run, gold) => h("button", { class: `btn btn-sm${gold ? " btn-gold" : ""}`, type: "button", onclick: run }, label);
  const row = (p, note, ...actions) => h("div", { class: `fr-line${p.online ? " is-on" : ""}${p.fresh ? " has-new" : ""}` }, initial(p.name),
    h("span", { class: "fr-text" }, h("strong", {}, p.name || "A player"), note ? h("small", {}, note) : null), ...actions);
  // A friend who wrote: the count in place of the usual line, and Chat in gold until it's read.
  const friend = (p, note, ...actions) => {
    const n = unreadOf(p.uuid), who = p.name || "this friend";
    const message = h("button", { class: `btn btn-sm${n ? " btn-gold" : ""}`, type: "button", "data-talk": p.uuid,
      "aria-label": n ? `Chat with ${who}: ${newLine(n).toLowerCase()}` : `Chat with ${who}`, onclick: () => openTalk(p.uuid) }, "Chat");
    return row({ ...p, fresh: n > 0 }, n ? newLine(n) : note, ...actions.slice(0, -1), message, actions.at(-1));
  };
  const part = (title, rows) => (rows.length ? [h("h3", { class: "fr-sec" }, title), ...rows] : []);
  const removing = (p) => h("button", { class: "tool tool-bad", type: "button", title: "Remove", "aria-label": `Remove ${p.name || "this friend"}`, onclick: async () => {
    if (await ask(`Remove ${p.name || "this friend"}?`, "You stop seeing each other's games. Either of you can add the other again.", "Remove")) {
      friendDo("friend_remove", { uuid: p.uuid });
    }
  } }, icon("close", "i-sm"));
  const away = (run) => () => { $("#dlg-friends").close(); run(); };
  // A party in progress, or invites to one, come before the friends who are playing.
  const pd = party.data;
  const together = pd?.party
    ? part("Your party", [row({ name: pd.party.label || "Your party", online: true }, `${pd.party.members.filter((x) => x.joined).length} in it${pd.party.server ? ` · ${pd.party.server}` : ""}`, act("Open", away(openParty)))])
    : part("Invited you to a party", (pd?.invites || []).slice(0, 2).map((i) => row({ name: i.leaderName || "A friend" }, [i.label, i.server].filter(Boolean).join(" · ") || "Play together", act("See it", away(openParty), true))));
  const on = d.friends.filter((p) => p.online), off = d.friends.filter((p) => !p.online);
  $("#fr-lists").replaceChildren(
    ...part("Want to be friends", d.incoming.map((p) => row(p, "", act("Accept", () => friendDo("friend_add", { name: p.uuid }), true), act("Decline", () => friendDo("friend_remove", { uuid: p.uuid }))))),
    ...together,
    ...part("Playing now", on.map((p) => friend(p, [p.version, p.server && `on ${p.server}`].filter(Boolean).join(" · ") || "In a world or a menu", p.server ? act("Join", away(() => joinFriend(p))) : null, removing(p)))),
    ...part("Offline", off.map((p) => friend(p, "", removing(p)))),
    ...part("Asked", d.outgoing.map((p) => row(p, "Waiting for them to add you back", act("Cancel", () => friendDo("friend_remove", { uuid: p.uuid }))))),
    ...part("Not friends any more", (talk.data?.past || []).filter((p) => !friendOf(p.uuid)).map((p) => row(p, "What they wrote can still be read and reported", h("button", { class: "btn btn-sm", type: "button", "data-talk": p.uuid, "aria-label": `Messages from ${p.name || "this player"}`, onclick: () => openTalk(p.uuid) }, "Messages")))),
    ...(d.friends.length && !pd?.party ? [h("button", { class: "btn fr-party", type: "button", onclick: away(openParty) }, icon("users"), "Start a party")] : []),
    ...(d.incoming.length || d.friends.length || d.outgoing.length ? [] : [h("p", { class: "fr-note" }, fr.busy && !fr.data ? "Looking for your friends" : fr.error || "Nobody here yet. Add someone who plays with Anti Horizon to see when they're on, and where.")]));
}

async function friendDo(cmd, args) {
  $("#fr-error").textContent = "";
  const who = signedInAs();
  try {
    const data = await invoke(cmd, args);
    // A list that was asked for before this change is older than this answer.
    if (signedInAs() === who) Object.assign(fr, { data, at: Date.now(), busy: false, turn: fr.turn + 1 });
    return true;
  } catch (err) {
    $("#fr-error").textContent = String(err);
    return false;
  } finally {
    renderFriendsDialog();
    renderFriends();
  }
}

// ---------------------------------------------------------------- messages

// The same conversations as the game's Friends page, through the same service. The launcher has no live line to the
// service, so an open conversation asks for news every few seconds; who wrote to you comes with the friends list.
const TALK_EVERY = 4000;
const REPORT_REASONS = [["bullying", "Bullying or hate"], ["threats", "Threats or danger"], ["sexual", "Sexual or private"], ["scam", "Scam or stolen accounts"], ["spam", "Spam"], ["other", "Something else"]];

const unreadOf = (uuid) => talk.data?.chats?.find((c) => c.uuid === uuid)?.unread || 0;
const unreadAll = () => (talk.data?.chats || []).reduce((n, c) => n + (c.unread || 0), 0);
const newLine = (n) => (n === 1 ? "A new message" : `${n} new messages`);
const friendOf = (uuid) => fr.data?.friends.find((f) => f.uuid === uuid);
const nameOf = (uuid) => friendOf(uuid)?.name || talk.data?.past?.find((p) => p.uuid === uuid)?.name || "Your friend";
/** What you were writing to someone, kept while the launcher is open. */
const keepDraft = () => { if (talk.with) talk.drafts[talk.with] = $("#fr-text").value; };
const newToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function dayOf(at) {
  const d = new Date(at), today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "long" });
}

/** The list of who wrote last arrived: a small card for anyone who wrote since the last look, unless you're reading them. */
function gotChats(data) {
  const before = talk.data;
  talk.data = data;
  if (!before) return;
  for (const c of data.chats || []) {
    const was = before.chats?.find((x) => x.uuid === c.uuid)?.unread || 0;
    const reading = $("#dlg-friends").open && talk.with === c.uuid;
    if (c.unread > was && !reading) toast(`${nameOf(c.uuid)} wrote to you`, "", { label: "Read", run: () => openTalk(c.uuid) });
  }
}

function openTalk(uuid) {
  keepDraft();
  const dlg = $("#dlg-friends");
  Object.assign(talk, { with: uuid, msgs: [], more: false, loading: true, older: "", error: "", reporting: false });
  dlg.classList.add("talking");
  $("#fr-title").textContent = nameOf(uuid);
  $("#fr-error").textContent = "";
  $("#fr-lists").hidden = true;
  $("#dlg-friends .fr-foot").hidden = true;
  $("#fr-talk").hidden = false;
  $("#fr-report-form").hidden = true;
  $("#fr-msgs").hidden = false;
  $("#fr-report").hidden = $("#fr-block").hidden = false;
  $("#fr-text").value = talk.drafts[uuid] || "";
  $("#fr-text-label").textContent = `Write to ${nameOf(uuid)}`;
  if (!dlg.open) {
    dlg.showModal();
    loadFriends(true);
  }
  drawTalk();
  fetchTalk(true);
  $("#fr-text").focus();
}

/** Back to the friends list (and the conversation stops asking for news). */
function closeTalk() {
  keepDraft();
  const was = talk.with;
  clearTimeout(talk.timer);
  Object.assign(talk, { with: "", msgs: [], reporting: false });
  $("#dlg-friends").classList.remove("talking");
  $("#fr-title").textContent = "Friends";
  $("#fr-lists").hidden = false;
  $("#dlg-friends .fr-foot").hidden = false;
  $("#fr-talk").hidden = true;
  return was;
}

function backToFriends() {
  const was = closeTalk();
  renderFriendsDialog();
  $(`#fr-lists [data-talk="${was}"]`)?.focus();
}

/** Sent messages in the order the service gave them, then any still on their way. */
function tidyTalk() {
  talk.msgs = [...talk.msgs.filter((m) => m.id).sort((a, b) => a.id - b.id), ...talk.msgs.filter((m) => !m.id)];
}

function mergeTalk(list, more) {
  const known = new Set(talk.msgs.filter((m) => m.id).map((m) => m.id));
  talk.msgs.push(...list.filter((m) => !known.has(m.id)));
  tidyTalk();
  if (more != null) talk.more = more;
}

async function fetchTalk(first) {
  clearTimeout(talk.timer);
  const uuid = talk.with;
  if (!uuid) return;
  if (!first && document.hidden) {
    talk.timer = setTimeout(() => fetchTalk(false), TALK_EVERY);
    return;
  }
  try {
    const d = await invoke("chat_history", { uuid });
    if (talk.with !== uuid) return;
    // More came in than one page holds (the window was hidden for a while): the ones between are fetched too.
    const newest = Math.max(0, ...talk.msgs.map((m) => m.id || 0));
    let more = d.more, list = d.messages || [];
    for (let i = 0; !first && newest && more && list.length && list[0].id > newest && i < 20; i++) {
      const page = await invoke("chat_history", { uuid, before: list[0].id });
      if (talk.with !== uuid) return;
      list = [...(page.messages || []), ...list];
      more = page.more && page.messages.length;
    }
    mergeTalk(list, first ? !!d.more : null);
    talk.error = "";
  } catch (err) {
    if (talk.with !== uuid) return;
    // A check that fails later keeps what's already showing; the next one tries again.
    if (!talk.msgs.length) talk.error = String(err);
  }
  talk.loading = false;
  drawTalk();
  markSeen();
  clearTimeout(talk.timer);
  talk.timer = setTimeout(() => fetchTalk(false), TALK_EVERY);
}

async function olderTalk() {
  const uuid = talk.with, first = talk.msgs.find((m) => m.id);
  if (!first || talk.older === "loading") return;
  const box = $("#fr-msgs"), from = box.scrollHeight - box.scrollTop;
  talk.older = "loading";
  drawTalk({ keep: from });
  try {
    const d = await invoke("chat_history", { uuid, before: first.id });
    if (talk.with !== uuid) return;
    mergeTalk(d.messages || [], !!d.more);
    talk.older = "";
  } catch (err) {
    if (talk.with !== uuid) return;
    talk.older = String(err);
  }
  drawTalk({ keep: from });
}

/** Tells the service you've read up to the newest message from them, and clears their count here. */
function markSeen() {
  const uuid = talk.with;
  const last = [...talk.msgs].reverse().find((m) => m.id && !m.mine);
  if (!uuid || !last || document.hidden || !document.hasFocus() || (talk.seen[uuid] || 0) >= last.id) return;
  talk.seen[uuid] = last.id;
  invoke("chat_seen", { uuid, upto: last.id }).catch(() => { talk.seen[uuid] = 0; });
  const c = talk.data?.chats?.find((x) => x.uuid === uuid);
  if (c) c.unread = 0;
  renderFriends();
}

function msgLine(m, who) {
  let foot;
  if (m.state === "sending") foot = h("small", {}, "Sending");
  else if (m.state === "failed") foot = h("small", {}, `Didn't send${m.trouble ? `: ${m.trouble}` : "."} `, h("button", { class: "btn-text", type: "button", onclick: () => sendTalk(m) }, "Try again"));
  else foot = h("small", {}, clock(m.at));
  return h("div", { class: `fr-msg${m.mine ? " mine" : ""}${m.state === "failed" ? " failed" : ""}` },
    h("p", {}, h("span", { class: "vh" }, m.mine ? "You: " : `${who}: `), m.text), foot);
}

function drawTalk(opts = {}) {
  if (!talk.with) return;
  const box = $("#fr-msgs");
  // The check every few seconds redraws only when there's something new, so text you're selecting stays selected.
  const now = JSON.stringify([talk.with, nameOf(talk.with), new Date().toDateString(), talk.loading, talk.error, talk.more, talk.older, talk.msgs.map((m) => [m.id, m.state, m.trouble, m.text])]);
  if (talk.drawn === now && opts.keep == null && !opts.end) return drawSay();
  talk.drawn = now;
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
  const who = nameOf(talk.with);
  const note = (title, text, ...acts) => h("div", { class: "fr-talk-note" }, h("strong", {}, title), text ? h("p", {}, text) : null, ...acts);
  const kids = [];
  if (talk.loading && !talk.msgs.length) kids.push(waitLine("Getting your messages"));
  else if (talk.error && !talk.msgs.length) {
    kids.push(note("Couldn't get your messages", talk.error, h("button", { class: "btn btn-sm", type: "button", onclick: () => {
      Object.assign(talk, { loading: true, error: "" });
      drawTalk();
      fetchTalk(true);
    } }, "Try again")));
  } else if (!talk.msgs.length) {
    kids.push(note(`No messages with ${who} yet`, "Our team only reads messages that are in a report. Messages are deleted after 30 days."));
  } else {
    if (!talk.more) kids.push(h("p", { class: "fr-day" }, `The start of your messages with ${who}`));
    else if (talk.older === "loading") kids.push(waitLine("Getting older messages"));
    else kids.push(h("div", { class: "fr-older" }, talk.older ? h("small", {}, `Couldn't get older messages: ${talk.older}`) : null,
      h("button", { class: "btn btn-sm", type: "button", onclick: olderTalk }, talk.older ? "Try again" : "Show older messages")));
    let day = "";
    for (const m of talk.msgs) {
      const d = dayOf(m.at);
      if (d !== day) kids.push(h("p", { class: "fr-day" }, (day = d)));
      kids.push(msgLine(m, who));
    }
  }
  box.replaceChildren(...kids);
  if (opts.keep != null) box.scrollTop = box.scrollHeight - opts.keep;
  else if (atEnd || opts.end) box.scrollTop = box.scrollHeight;
  drawSay();
}

/** The box you write in, or why you can't write right now. */
function drawSay() {
  const s = talk.data?.stopped, off = !!talk.data?.off;
  const until = s?.until ? new Date(s.until).toLocaleString([], { day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }) : "";
  const why = s ? (until ? `Our team stopped your messages until ${until}.` : "Our team stopped your messages for good.")
    : fr.data && !friendOf(talk.with) ? "You're not friends any more, so you can't write to them." : "";
  const stop = $("#fr-say-stop");
  if (off && !why) {
    stop.replaceChildren(h("p", {}, "Your messages are off: friends can't write to you, and you can't write to them."),
      h("button", { class: "btn btn-sm", type: "button", onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        try {
          await invoke("chat_off", { off: false });
          if (talk.data) talk.data.off = false;
        } catch (err) {
          $("#fr-error").textContent = String(err);
        }
        drawSay();
        if (!talk.data?.off) $("#fr-text").focus();
      } }, "Turn messages on"));
  } else {
    stop.replaceChildren(why ? h("p", {}, why) : "");
  }
  stop.hidden = talk.reporting || (!why && !off);
  $("#fr-say-box").hidden = talk.reporting || !!why || off;
}

async function sendTalk(again) {
  const uuid = talk.with;
  let m = again;
  if (!m) {
    const text = $("#fr-text").value.trim();
    if (!uuid || !text) return;
    m = { mine: true, text, at: Date.now(), token: newToken() };
    talk.msgs.push(m);
    $("#fr-text").value = "";
  }
  Object.assign(m, { state: "sending", trouble: "" });
  drawTalk({ end: true });
  try {
    const r = await invoke("chat_send", { uuid, text: m.text, token: m.token });
    Object.assign(m, { id: r.id, text: r.text, at: r.at, state: "" });
    // A check for news may have brought this message in already: keep one copy.
    if (talk.msgs.includes(m)) {
      talk.msgs = talk.msgs.filter((x) => x === m || x.id !== r.id);
      tidyTalk();
    }
  } catch (err) {
    Object.assign(m, { state: "failed", trouble: String(err) });
    // That conversation isn't open any more: say so, and give the text back.
    if (!talk.msgs.includes(m)) {
      toast(`Your message to ${nameOf(uuid)} didn't send. ${m.trouble}`, "bad", { label: "Write it again", run: () => { openTalk(uuid); $("#fr-text").value = [m.text, talk.drafts[uuid]].filter(Boolean).join(" "); } });
    }
  }
  if (talk.with === uuid) drawTalk({ end: true });
}

async function blockTalk() {
  const uuid = talk.with, who = nameOf(uuid);
  if (!uuid || !(await ask(`Block ${who}?`, "You stop being friends, and nothing they send reaches you.", "Block"))) return;
  try {
    await invoke("chat_block", { uuid });
    backToFriends();
    toast(`${who} is blocked.`);
    loadFriends(true);
  } catch (err) {
    $("#fr-error").textContent = String(err);
  }
}

function openReport() {
  talk.reporting = true;
  $("#fr-report-title").textContent = `Report ${nameOf(talk.with)}`;
  $("#fr-reasons").replaceChildren(...REPORT_REASONS.map(([key, label]) => h("label", { class: "check-line" },
    h("input", { type: "radio", name: "fr-reason", value: key, onchange: () => ($("#fr-report-send").disabled = false) }), label)));
  $("#fr-report-block").checked = false;
  Object.assign($("#fr-report-send"), { disabled: true, textContent: "Send report" });
  $("#fr-msgs").hidden = true;
  $("#fr-report").hidden = $("#fr-block").hidden = true;
  $("#fr-report-form").hidden = false;
  drawSay();
  $("#fr-reasons input").focus();
}

function closeReport() {
  talk.reporting = false;
  $("#fr-report-form").hidden = true;
  $("#fr-msgs").hidden = false;
  $("#fr-report").hidden = $("#fr-block").hidden = false;
  drawTalk({ end: true });
  $("#fr-report").focus();
}

async function sendReport(ev) {
  ev.preventDefault();
  const reason = $("#fr-reasons input:checked")?.value, uuid = talk.with, block = $("#fr-report-block").checked;
  if (!reason || !uuid) return;
  Object.assign($("#fr-report-send"), { disabled: true, textContent: "Sending your report" });
  $("#fr-error").textContent = "";
  try {
    await invoke("chat_report", { uuid, reason, block });
    toast(block ? "Thanks. Our team will look at your report, and they're blocked." : "Thanks. Our team will look at your report.");
    if (block) {
      backToFriends();
      loadFriends(true);
    } else {
      closeReport();
    }
  } catch (err) {
    $("#fr-error").textContent = String(err);
    Object.assign($("#fr-report-send"), { disabled: false, textContent: "Send report" });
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
        !problems.length ? "All fixed" : stops ? "This won't start yet" : problems.length === 1 ? "One thing to look at" : `${problems.length} things to look at`,
        [h("p", { class: "lede" }, !problems.length ? "Nothing left that would stop the game."
          : stops ? "Minecraft would stop while loading. Each one has a fix; you can also play anyway."
          : `Minecraft starts, but ${problems.length === 1 ? "this" : "these"} may cause trouble.`),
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
let versionsTurn = 0; // the window belongs to the mod asked about last

async function openVersions(inst, mod, crashed) {
  const id = "dlg-versions";
  const turn = ++versionsTurn;
  const v = { all: false, res: null, error: "", busy: "" };
  const draw = () => {
    if (turn !== versionsTurn) return;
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
    if (!r.fits && !(await ask(`Install ${r.number}?`, `It's made for ${r.games || "another Minecraft version"}, and this is ${inst.version}. Minecraft will probably stop while loading.`, "Install anyway"))) return;
    v.busy = r.id;
    v.error = "";
    draw();
    try {
      const { missed } = await invoke("install_mod", { instance: inst.id, source: mod.source, project: mod.project, kind: mod.kind || "mod", title: mod.title, icon: mod.icon || "", version: r.id });
      toast(`${mod.title} ${r.number} is installed.`, "good");
      if (missed?.length) toast(`${mod.title} also needs ${missed.join(", ")}, which couldn't be added. The game may not start without it.`, "bad");
      if (turn === versionsTurn) $(`#${id}`).close();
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
    renderInstalled();
    renderResults();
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

const imp = { list: null, looked: [], path: "", error: "", busy: "", lookError: "", choice: new Map() };

/** Folders you looked in yourself first, then what the scan found, each once. */
const importList = (found) => [...imp.looked, ...found.filter((x) => !imp.looked.some((f) => f.path.toLowerCase() === x.path.toLowerCase()))];

async function openImport() {
  Object.assign(imp, { list: null, looked: [], path: "", error: "", lookError: "" }); // a copy that's going on stays marked
  drawImport();
  let found = [];
  try {
    found = await invoke("import_scan");
  } catch (err) {
    imp.error = String(err);
  }
  imp.list = importList(found);
  drawImport();
}

function drawImport() {
  // Once the list is in, only an import panel that's still open is redrawn; a closed one stays closed.
  const dlg = $("#dlg-panel");
  if (imp.list !== null && !(dlg.open && dlg.dataset.owner === "import")) return;
  const was = $("#imp-path"), typing = was && document.activeElement === was ? [was.selectionStart, was.selectionEnd] : null;
  const field = h("input", { id: "imp-path", value: imp.path, oninput: (ev) => { imp.path = ev.target.value; }, placeholder: OS === "windows" ? "C:\\Users\\you\\AppData\\Roaming\\.minecraft" : "~/.minecraft", spellcheck: "false", autocomplete: "off" });
  const look = async (ev) => {
    ev.preventDefault();
    const path = field.value.trim();
    if (!path) return;
    imp.lookError = "";
    try {
      const f = await invoke("import_inspect", { path });
      imp.looked = [f, ...imp.looked.filter((x) => x.path.toLowerCase() !== f.path.toLowerCase())];
      if (imp.list) imp.list = importList(imp.list);
      if (imp.path.trim() === path) imp.path = "";
    } catch (err) {
      imp.lookError = String(err);
    }
    drawImport();
  };
  panel("dlg-panel", "Import", "From other launchers", [
    h("p", { class: "lede" }, "Copies your versions from the other launchers on this PC: mods, worlds, settings and all. The originals stay exactly as they are."),
    imp.list === null ? waitLine("Looking in the Modrinth App, Prism Launcher, CurseForge and the Minecraft Launcher")
      : imp.list.length ? h("div", { class: "ilist imp-list" }, ...imp.list.map(importRow))
      : h("p", { class: "fr-note" }, imp.error || "Nothing from another launcher turned up on this PC. If yours keeps its versions somewhere else, paste the folder below."),
    h("form", { class: "imp-look", onsubmit: look },
      h("label", { for: "imp-path" }, "Somewhere else? Paste the game folder (the one with mods and saves in it)"),
      h("div", { class: "opt-form" }, field, h("button", { class: "btn btn-line", type: "submit" }, "Look"))),
    imp.lookError ? h("p", { class: "form-error", role: "alert" }, imp.lookError) : null,
    h("p", { class: "opt-note" }, "Close the other launcher's game first, so its worlds are copied whole."),
  ], [], "import");
  if (typing) {
    field.focus();
    field.setSelectionRange(...typing);
  }
}

const impKey = (f) => `${f.path}|${f.version}|${f.name}`; // several versions can share one folder

function importRow(f) {
  const key = impKey(f);
  const pick = imp.choice.get(key) || { version: f.version, loader: f.loader || (f.mods ? "fabric" : "vanilla") };
  imp.choice.set(key, pick);
  const known = !!(f.version && f.loader);
  const what = known ? `${f.loader === "vanilla" ? "Minecraft" : LOADER[f.loader] || f.loader} ${f.version}` : "Version not known";
  const sub = [f.from, what, plural(f.mods, "mod"), f.worlds ? plural(f.worlds, "world") : ""].filter(Boolean).join("  ·  ");
  const busy = imp.busy === key;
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
  if (imp.busy) return;
  imp.busy = impKey(f);
  drawImport();
  try {
    const inst = await invoke("import_instance", {
      path: f.path, name: f.name, version: pick.version, loader: pick.loader,
      loaderVersion: pick.loader === f.loader && pick.version === f.version ? f.loader_version : "",
    });
    f.imported = true;
    await refresh();
    if (inst.missed.length) toast(`${plural(inst.missed.length, "file")} couldn't be copied, something has ${inst.missed.length === 1 ? "it" : "them"} open: ${inst.missed.slice(0, 3).join(", ")}${inst.missed.length > 3 ? " and more" : ""}.`, "bad");
    if (inst.links.length) toast(`Not copied, because they're links to somewhere else: ${inst.links.slice(0, 3).join(", ")}${inst.links.length > 3 ? " and more" : ""}.`, "bad");
    toast(`${inst.name} is copied in as its own version.`, "good", { label: "Show it", run: () => { $("#dlg-panel").close(); select(inst.id); show("play"); } });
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
  if (!state.versions && !mv.fetching && !mv.error) {
    mv.fetching = true;
    invoke("get_versions")
      .then((v) => { state.versions = v; })
      .catch((err) => { mv.error = `Couldn't get Minecraft's version list: ${err}`; })
      .finally(() => { mv.fetching = false; if (ins.tab === "options" && ins.id === inst.id) renderOptions(box); });
  }
  const releases = (state.versions?.versions || []).filter((v) => v.type === "release" && v.id !== inst.version).map((v) => v.id);
  if (!mv.target || !releases.includes(mv.target)) mv.target = releases[0] || "";
  const c = mv.check?.target === mv.target ? mv.check : null;
  const names = (list) => list.map((m) => m.title).join(", ");
  const total = c ? c.ready.length + c.missing.length + c.unknown.length : 0;
  const pick = h("select", { id: "mv-target", disabled: !!mv.busy, onchange: (ev) => { mv.target = ev.target.value; mv.error = ""; renderOptions(box); } },
    ...releases.map((id) => h("option", { value: id, selected: id === mv.target }, id)));
  // The answer goes with the version it was asked for; by then another one may be open.
  const done = (changes) => {
    if (mv.for !== inst.id) return;
    Object.assign(mv, changes, { busy: "" });
    if (ins.tab === "options" && ins.id === inst.id) renderOptions(box);
  };
  const check = async () => {
    mv.busy = "check";
    mv.error = "";
    renderOptions(box);
    const target = mv.target;
    try {
      const got = await invoke("move_check", { instance: inst.id, target });
      done(mv.target === target ? { check: got } : {});
    } catch (err) {
      done(mv.target === target ? { error: String(err) } : {});
    }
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
      done({ check: null });
    } catch (err) {
      if (mv.for !== inst.id) fail(err);
      done({ error: String(err) });
    }
  };
  return h("section", { class: "opt" },
    h("div", { class: "opt-head" }, h("h3", {}, "Move to another version")),
    h("p", { class: "opt-note" }, `Makes a copy of ${inst.name} on another Minecraft version, with its worlds, settings and packs, and each mod at its version for that Minecraft. This one stays as it is.`),
    releases.length ? h("div", { class: "opt-form mv-form" },
      h("label", { class: "mv-label", for: "mv-target" }, "Minecraft"), pick,
      h("button", { class: "btn btn-line", type: "button", disabled: !!mv.busy || !mv.target, onclick: check }, mv.busy === "check" ? "Checking" : "Check the mods"))
      : mv.fetching ? waitLine("Getting Minecraft's version list")
      : mv.error ? h("div", { class: "opt-form" }, h("button", { class: "btn btn-line", type: "button", onclick: () => { mv.error = ""; renderOptions(box); } }, "Try again")) : null,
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
  if (!now && Date.now() - at < 5.5 * 3600_000) return; // a little under the timer's six hours, or every other look is skipped
  let list;
  try {
    list = await invoke("waiting_check");
  } catch (err) {
    // Couldn't look, so it doesn't count as looked: the next try comes with the next one of these.
    if (now) fail(err);
    return;
  }
  remember("waiting-at", String(Date.now()));
  if (now && !list.length) toast("Nothing new yet. The launcher keeps looking.");
  bell.mods = list;
  drawBell();
  for (const a of list) toast(`${a.title} ${a.version} is out for ${a.instance_name}.`, "good", { label: "Add it", run: () => addWaited(a) });
}

async function addWaited(a) {
  bell.mods = bell.mods.filter((x) => x !== a);
  drawBell();
  try {
    await invoke("install_mod", { instance: a.instance, source: a.source, project: a.project, kind: "mod", title: a.title, icon: a.icon });
    await invoke("waiting_forget", { instance: a.instance, project: a.project });
    toast(`${a.title} is in ${a.instance_name}.`, "good");
    await afterModChange(a.instance);
  } catch (err) {
    fail(err);
    if (!bell.mods.some((x) => x.instance === a.instance && x.project === a.project)) bell.mods = [...bell.mods, a];
    drawBell();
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
  // A friends list that hasn't loaded says nothing about that, so a party is asked for then too.
  if (!signedInAs() || (fr.data && !fr.data.friends?.length)) {
    party.data = null;
    return partyLater(60_000);
  }
  const inOne = !!party.data?.party;
  if (!inOne && document.hidden) return partyLater(60_000);
  const before = JSON.stringify([party.data?.party, party.data?.invites, party.error]);
  const who = signedInAs();
  try {
    const d = await invoke("party_get");
    if (signedInAs() !== who) return;
    party.offset = d.now - Date.now();
    party.data = d;
    party.error = "";
  } catch (err) {
    if (signedInAs() !== who) return;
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

/** Leaving, or not being ready any more, calls off a start that hasn't happened yet. */
function stopCountdown() {
  if (!party.count) return;
  clearInterval(party.count.tick);
  clearTimeout(party.count.go);
  // Ready again before the time comes: it counts down again.
  party.started = party.count.at - 1;
  remember("party-started", String(party.started));
  party.count = null;
}

/** Starts this player's game when the leader's start time comes (once per start). */
function partyGo() {
  const p = party.data?.party;
  const me = p?.members.find((m) => m.uuid === signedInAs());
  if (party.count && (!me?.ready || p.startAt !== party.count.at)) stopCountdown();
  if (!p?.startAt || p.startAt <= party.started) return;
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
  const count = (party.count = { at: p.startAt, tick, go: 0 });
  count.go = setTimeout(() => {
    clearInterval(tick);
    party.count = null;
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

// ---------------------------------------------------------------- party voice (src-tauri/src/voice.rs)

// Talking with the friends in your party, through Discord. The launcher holds the call; the game shows it too.
const voice = { data: null, busy: "" };
listen("voice", ({ payload }) => { voice.data = payload; redrawParty(); });

async function voiceDo(what) {
  voice.busy = what;
  redrawParty();
  try {
    voice.data = await invoke("voice_do", { what });
  } catch (err) {
    voice.data = { ...(voice.data || {}), error: String(err) };
  }
  voice.busy = "";
  redrawParty();
}

function voiceSection(line) {
  if (!voice.data) invoke("voice_get").then((v) => { voice.data = v; redrawParty(); }).catch(() => {});
  const v = voice.data || { state: "off", linked: false, people: [] };
  const busy = !!voice.busy;
  const btn = (label, what, gold, pressed) => h("button", { class: `btn btn-sm ${gold ? "btn-gold" : "btn-line"}`, type: "button", disabled: busy, "aria-pressed": pressed == null ? null : String(pressed), onclick: () => voiceDo(what) }, label);
  const err = v.error ? h("p", { class: "form-error", role: "alert" }, v.error) : null;
  const head = h("p", { class: "fr-sec" }, "Voice");
  const waiting = { loading: "Getting voice chat ready", connecting: "Signing in to Discord", joining: "Joining the party's voice" }[v.state];
  if (waiting) return h("div", { class: "fr-lists" }, head, waitLine(waiting), err);
  if (v.state === "linking") {
    return h("div", { class: "fr-lists" }, head, h("p", { class: "fr-note" }, "Finish in Discord: it opened in the Discord app or your browser."), err);
  }
  if (v.state === "call") {
    const people = (v.people || []).map((p) => {
      const row = line(p.me ? `${p.name} (you)` : p.name, p.speaking ? "Talking" : p.deafened ? "Deafened" : p.muted ? "Muted" : "In voice");
      if (p.speaking) row.classList.add("talking");
      return row;
    });
    return h("div", { class: "fr-lists" }, head, ...people,
      h("div", { class: "voice-acts" },
        btn(v.muted ? "Unmute" : "Mute", v.muted ? "unmute" : "mute", false, v.muted),
        btn(v.deafened ? "Undeafen" : "Deafen", v.deafened ? "undeafen" : "deafen", false, v.deafened),
        btn("Leave voice", "leave")),
      err);
  }
  return h("div", { class: "fr-lists" }, head,
    h("p", { class: "fr-note" }, v.linked ? `Talk with your party while you play${v.me ? `, as ${v.me} on Discord` : ""}.` : "Talk with your party while you play. It goes through Discord, so everyone needs a Discord account."),
    h("div", { class: "voice-acts" },
      btn(v.linked ? "Join voice" : "Join voice with Discord", "join", true),
      v.linked ? btn("Unlink Discord", "unlink") : null),
    err);
}

const drawParty = () => keepPlace($("#dlg-party"), paintParty);

function paintParty() {
  const d = party.data;
  const p = d?.party;
  const busy = !!party.busy;
  const err = party.error ? h("p", { class: "form-error", role: "alert" }, party.error) : null;
  const line = (name, note, ...acts) => h("div", { class: "fr-line" }, initial(name), h("span", { class: "fr-text" }, h("strong", {}, name || "A player"), note ? h("small", {}, note) : null), ...acts);
  const small = (label, run, gold) => h("button", { class: `btn btn-sm ${gold ? "btn-gold" : "btn-line"}`, type: "button", disabled: busy, onclick: run }, label);
  const about = "Play on one mod setup with friends. They get your version's mods with a share code, and when you press Start, everyone's game opens at the same time, straight into the server.";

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
      mine.length ? form : h("p", { class: "fr-note" }, "Make a version first: the party plays on its mods."),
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
    voiceSection(line),
    canAsk.length ? h("div", { class: "fr-lists" }, h("p", { class: "fr-sec" }, "Invite friends"),
      ...canAsk.map((f) => line(f.name, f.online ? "Playing now" : "Offline", small("Invite", () => partyDo("party_invite", { uuid: f.uuid }))))) : null,
    p.leading && !inst ? h("p", { class: "opt-note" }, "The version this party started from isn't on this PC any more. End the party and start a new one.") : null,
    step,
    err,
  ], [
    h("button", { class: "btn btn-danger", type: "button", disabled: busy, onclick: async () => {
      if (await ask(p.leading ? "End the party?" : "Leave the party?", p.leading ? "Everyone leaves it. You can start a new one any time." : "You can join again if they invite you.", p.leading ? "End it" : "Leave")) partyDo("party_leave");
    } }, p.leading ? "End the party" : "Leave"),
    p.leading ? h("button", { class: "btn btn-gold", type: "button", disabled: busy || !inst || counting, onclick: () => partyDo("party_start") }, icon("play"), counting ? "Starting" : `Start everyone (${ready})`) : null,
  ]);
}

// ---------------------------------------------------------------- Stardust (the store's currency)

// The balance is a tab on the side of the main screen; its drawer has the daily reward. The service decides what day it is and what
// a claim pays. The tab stays hidden until the service has answered for this account (signed out or offline).
const sd = { data: null, next: 0, error: "", who: "", busy: "", turn: 0, at: 0, timer: 0 };
const amountOf = (n) => n.toLocaleString("en");
const loadStardust = () => stardustDo("stardust_get");

async function stardustDo(command) {
  const who = signedInAs();
  if (sd.who !== who) {
    clearTimeout(sd.timer);
    Object.assign(sd, { data: null, next: 0, error: "", busy: "", turn: sd.turn + 1, who });
  }
  if (!who || sd.busy === "stardust_claim" || sd.busy === "stardust_new_year") return drawStardust();
  // Only the newest question's answer counts: one asked before a claim, or for another account, is out of date.
  const turn = sd.turn + 1;
  Object.assign(sd, { busy: command, error: "", turn, at: Date.now() });
  drawStardust();
  let data = null;
  let error = "";
  try {
    data = await invoke(command);
  } catch (err) {
    error = String(err);
  }
  if (sd.turn !== turn) return;
  Object.assign(sd, { busy: "", error });
  if (data) {
    // Counted from the service's clock, so a PC clock that's wrong still shows the right wait.
    sd.data = data;
    sd.next = Date.now() + data.daily.next - data.now;
    clearTimeout(sd.timer);
    sd.timer = setTimeout(loadStardust, sd.next - Date.now() + 1500);
  }
  drawStardust();
  if (data) offerNewYear();
}

async function claimStardust() {
  await stardustDo("stardust_claim");
  if (sd.error) {
    // It may have gone through even so (claimed on another PC, or the answer got lost): what the service says now counts.
    const why = sd.error;
    await loadStardust();
    if (!sd.data?.daily.claimed) sd.error = why;
    drawStardust();
  } else if (!$("#dlg-stardust").open) {
    const wings = gotWings(sd.data);
    if (wings) toast(`${wings.name} are yours. Put them on in the Wardrobe.`, "good");
    else if (sd.data?.added) toast(`${sd.data.added} Stardust added. You have ${amountOf(sd.data.balance)}.`, "good");
  }
  // The button that had the keyboard was redrawn or is gone.
  ($("#sd-body .btn") || $("#dlg-stardust [data-close]")).focus();
}

// The New Year gift: the service says whether there's one for you, this PC's calendar when to offer it. It's offered once
// by itself on January 1; until it's claimed it waits in the notifications too.
const newYearGift = () => { const now = new Date(); return now.getMonth() === 0 && now.getDate() === 1 ? sd.data?.newYear || null : null; };

function offerNewYear() {
  const gift = newYearGift(), key = gift && `${gift.year}:${sd.who}`;
  if (!gift || remember("newyear-gift") === key) return;
  if (wl.on || document.querySelector("dialog[open]")) return void setTimeout(offerNewYear, 2000);
  remember("newyear-gift", key);
  openNewYear();
}

function openNewYear() {
  const gift = newYearGift();
  if (!gift) return;
  $("#nygift-say").textContent = `${amountOf(gift.amount)} Stardust for you, to spend on anything in the store. It's here today only.`;
  $("#nygift-error").hidden = true;
  $("#dlg-nygift").showModal();
}

async function claimNewYear() {
  const btn = $("#nygift-get"), err = $("#nygift-error");
  btn.disabled = true;
  err.hidden = true;
  await stardustDo("stardust_new_year");
  btn.disabled = false;
  if (sd.data?.got && !sd.error) {
    $("#dlg-nygift").close();
    toast(`${amountOf(sd.data.got)} Stardust added. You have ${amountOf(sd.data.balance)}.`, "good");
    delete sd.data.got;
    return;
  }
  err.textContent = sd.error || "That didn't work. Try again in a moment.";
  err.hidden = false;
}

function openStardust() {
  if (sd.data) delete sd.data.added; // last time's news
  drawStardust(true);
  $("#sd-body .btn")?.focus();
  loadStardust();
}

/** The wings a day of the seven gives this week (day 4 and day 7 can), or null when that day pays Stardust. */
function giftOn(d, at) {
  return (d?.daily.gifts || [d?.daily.gift]).find((g) => g?.day === at) || null;
}

/** The wings that came with today's claimed reward, or null. */
function gotWings(d) {
  return d?.daily.claimed ? giftOn(d, d.daily.day) : null;
}

/** Opens the website's store in the browser, signed in, on a piece if one is given ("wings-phoenix"). */
async function openStore(item, button) {
  if (button) button.disabled = true;
  sd.shopping = true;
  try {
    await invoke("store_open", { item: item || null });
  } catch (err) {
    toast(String(err), "bad");
  }
  if (button) button.disabled = false;
}

/** To the Wardrobe, trying something on: one Save away from wearing it in game. */
async function tryOn(slot, id) {
  $("#dlg-stardust").close();
  cos.tab = slot;
  cosSet[slot] = null;
  show("wardrobe");
  await cos.entering;
  if (cos.owned.some((o) => o.slot === slot && o.id === id)) cosPick(slot, id);
}

function nextStardust() {
  const min = Math.max(1, Math.ceil((sd.next - Date.now()) / 60_000));
  return min < 60 ? plural(min, "minute") : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** The button under Play, and the drawer when it's open (or being opened). */
function drawStardust(open) {
  const d = sd.data;
  const ready = !!d && !d.daily.claimed;
  const today = d ? d.daily.amounts[d.daily.day - 1] : 0;
  const wings = d ? giftOn(d, d.daily.day) : null; // today's reward, when it isn't Stardust
  const tab = sdSlot;
  tab.hidden = !d;
  drawBell();
  $("#stardust-wait").hidden = !ready;
  if (d) {
    $("#stardust-balance").textContent = amountOf(d.balance);
    $("#stardust-wait").textContent = wings ? "+ Wings" : `+${today}`;
    tab.title = !ready ? "Stardust" : wings ? `Stardust: today's ${wings.name} are ready` : `Stardust: today's ${today} is ready`;
    tab.setAttribute("aria-label", `Stardust: ${amountOf(d.balance)}${!ready ? "" : wings ? `, ${wings.name} ready to claim` : `, +${today} ready to claim`}`);
  }
  const dlg = $("#dlg-stardust");
  if (!open && !dlg.open) return;

  $("#sd-balance").textContent = d ? amountOf(d.balance) : "";
  $("#sd-added").replaceChildren(...(d?.added ? [`+${d.added}`, h("span", { class: "sr" }, " Stardust added")] : []));
  const box = $("#sd-body");
  const held = box.contains(document.activeElement);
  box.replaceChildren(...stardustBody(d).filter(Boolean));
  if (!dlg.open) dlg.showModal();
  if (held) (box.querySelector(".btn:enabled") || $("[data-close]", dlg)).focus();
}

function stardustBody(d) {
  const err = sd.error ? h("p", { class: "form-error", role: "alert" }, sd.error) : null;
  const plain = (...kids) => [h("div", { class: "sd-plain" }, ...kids)];
  if (!signedInAs()) {
    return plain(
      h("p", {}, "Sign in with your Minecraft account to collect Stardust. It's kept with your account, not on this PC."),
      h("button", { class: "btn btn-line", type: "button", onclick: () => { $("#dlg-stardust").close(); openAcctMenu(); } }, "Accounts"));
  }
  if (!d) {
    if (!err || sd.busy) return plain(waitLine("Looking up your Stardust"));
    return plain(h("p", {}, "Your Stardust couldn't be loaded."), err, h("button", { class: "btn btn-line", type: "button", onclick: loadStardust }, "Try again"));
  }

  const { amounts, day, claimed } = d.daily;
  const claiming = sd.busy === "stardust_claim";
  const steps = amounts.map((n, i) => {
    const at = i + 1;
    const now = at === day && !claimed;
    const done = at < day || (at === day && claimed);
    const wings = giftOn(d, at);
    const note = wings ? wings.name : now ? "Ready now" : at === day ? "Claimed today" : "";
    const picture = () => h("img", { class: "sd-wings", src: `cosmetics/thumb/${wings.slot}-${wings.id}.png`, width: "64", height: "50", alt: "" });
    const mark = !now ? h("span", { class: "sd-mark", "aria-hidden": "true" }, done ? icon("check") : null)
      : wings ? picture() : h("img", { src: "img/stardust-small.svg", width: "36", height: "36", alt: "" });
    const right = now ? h("button", { class: "btn btn-gold btn-sm", type: "button", disabled: claiming, onclick: claimStardust }, claiming ? "Claiming" : wings ? "Claim wings" : `Claim ${n}`)
      : !wings ? h("b", {}, String(n))
      : at === day ? h("button", { class: "btn btn-gold btn-sm", type: "button", onclick: () => tryOn(wings.slot, wings.id) }, "Try them on") : picture();
    return h("li", { class: ["sd-step", wings && "is-gift", done && "is-done", at === day && "is-today", now && "is-ready", done && at === day && "added" in d && "is-new"].filter(Boolean).join(" ") },
      mark,
      h("span", {}, `Day ${at}`, note ? h("small", {}, note) : null, done && (!note || wings) ? h("span", { class: "sr" }, ", claimed") : null),
      right);
  });
  const next = (day % amounts.length) + 1, nextGift = giftOn(d, next);
  return [
    h("ol", { class: "sd-trail", "aria-label": "Daily rewards" }, ...steps),
    h("div", { class: "sd-notes" },
      err,

      h("p", { class: "sd-when" }, !claimed ? "Claim it within " : nextGift ? `Next: ${nextGift.name} in ` : `Next: ${amounts[next - 1]} in `, h("span", { class: "sd-next" }, nextStardust())),
      h("p", {}, "Miss a day and you're back at day 1. Your Stardust stays."),
      // Christmas (the service says when): every day pays double, and the store's wings are a quarter off.
      d.festive ? h("p", { class: "sd-fest" }, `Christmas: every day pays double until the end of ${new Date(`${d.festive.until}T00:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "long", timeZone: "UTC" })}, and all wings are 25% off.`) : null,
      h("button", { class: "btn btn-line btn-sm sd-store", type: "button", onclick: (e) => openStore("", e.currentTarget) }, "Open the store")),
  ];
}

// The wait in the open window, and a fresh look when you come back to the launcher after a new day or while offline.
setInterval(() => {
  const el = $("#dlg-stardust[open] .sd-next");
  if (el) el.textContent = nextStardust();
}, 15_000);
window.addEventListener("focus", () => {
  markSeen();
  // Back from the store: what was bought there shows here.
  if (sd.shopping && signedInAs()) {
    sd.shopping = false;
    loadStardust();
    refreshOwned();
    return;
  }
  if (signedInAs() && (!sd.data || Date.now() >= sd.next) && Date.now() - sd.at > 60_000) loadStardust();
});

// ---------------------------------------------------------------- find (Ctrl+K)

// One box for everything: instances, worlds and servers, installed mods, friends, settings and actions. Arrow keys
// move, Enter opens, Escape closes.
const find = { items: [], shown: [], at: 0, recents: new Map(), mods: [] };

function findIndex() {
  const items = [];
  const add = (label, kind, sub, run) => items.push({ label, kind, sub, run, hay: `${label} ${sub} ${kind}`.toLowerCase() });
  for (const inst of state.instances) {
    add(inst.name, "Version", versionLine(inst), () => { select(inst.id); show("play"); openInstance(inst.id); });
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
  for (const row of $$("#view-settings .setting")) {
    const label = $("label:not(.switch), .label", row)?.textContent?.trim();
    if (!label || row.hidden) continue;
    add(label, "Setting", $("p", row)?.textContent?.trim().slice(0, 90) || "Settings", () => {
      show("settings");
      row.scrollIntoView({ block: "center" });
      $("input, button, select", row)?.focus();
    });
  }
  add("New version", "Action", "Pick a Minecraft version and a loader", openNew);
  add("From other launchers", "Action", "Copy versions from the Modrinth App, Prism, CurseForge or the Minecraft Launcher", openImport);
  add("Join with a code", "Action", "Get the version a friend shared", openCodeDialog);
  add("Party", "Action", "Start or join a party with friends", openParty);
  add("Stardust", "Action", "Your balance and today's reward", openStardust);
  add("Open the store", "Action", "Wings, hats, trails and pets for Stardust, on our website", () => openStore());
  add("Add a friend", "Action", "By their Minecraft name", openFriends);
  const here = current();
  if (here && !here.dev) add("Check for mod updates", "Action", `In ${here.name}`, () => showInstalled(here.id, "mod", ""));
  add("Open the launcher folder", "Action", "Versions, game files and Java", () => invoke("open_data_folder").catch(fail));
  find.items = items;
}

/** The Mods page for one version, searched for one name. */
function showInstalled(instance, kind, query) {
  const m = state.mods;
  modsFor(instance);
  Object.assign(m, { kind, category: "", filter: "all", query });
  $("#mods-q").value = query;
  const kb = $(`#mods-kind [data-k="${kind}"]`);
  if (kb) pressed("#mods-kind", kb);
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
  for (const d of $$("dialog[open]")) d.close();
  it.run();
}

async function openFind() {
  const dlg = $("#dlg-find");
  // Not over a sign-in or an update that's going on: picking something there closes what's open.
  if (dlg.open || $("#dlg-login").open || $("#dlg-update").open) return;
  find.at = 0;
  $("#find-q").value = "";
  findIndex();
  findDraw();
  dlg.showModal();
  $("#find-q").focus();
  // Worlds, servers and mods arrive a moment later; the list fills in as they do.
  const loads = state.instances.filter((i) => !i.dev).map(async (inst) => {
    const [r, mods] = await Promise.all([
      invoke("recents", { instance: inst.id }).catch(() => null),
      invoke("list_mods", { instance: inst.id }).catch(() => []),
    ]);
    if (r) find.recents.set(inst.id, r);
    return mods.map((x) => ({ ...x, instance: inst.id, instanceName: inst.name }));
  });
  find.mods = (await Promise.all(loads)).flat();
  if (dlg.open) {
    // What was marked stays marked, wherever it is in the longer list.
    const was = find.shown[find.at], same = (it) => it.kind === was?.kind && it.label === was.label && it.sub === was.sub;
    findIndex();
    findDraw();
    const at = was ? find.shown.findIndex(same) : -1;
    if (at >= 0) {
      find.at = at;
      findMark();
    }
  }
}

function wireFind() {
  const q = $("#find-q");
  q.setAttribute("role", "combobox");
  q.setAttribute("aria-expanded", "true");
  if (OS === "mac") $("#find-open").title = "Find anything (\u2318 K)";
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
  closeOutside($("#dlg-find"));
  document.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (!wl.on) openFind();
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
  // Play was pressed while the files came in.
  const wait = state.playAfter;
  if (wait?.id === id) {
    state.playAfter = null;
    play(id, wait.quick);
  }
}

// ---------------------------------------------------------------- presets (in the Wardrobe)

// A skin and cosmetics saved together, worn in one click here or from the Presets tab of the in-game menu.
function pngBytes(dataUrl) {
  const bin = atob(String(dataUrl).split(",")[1] || "");
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A look with only what the catalog still has: an old preset may name a cape that's gone. */
const presetLook = (p) => Object.fromEntries(["cape", "wings", "head", "trail", "pet"].map((k) => [k, !cos.catalog || k !== "cape" || cos.catalog[k]?.some((c) => c.id === p[k]) ? p[k] || null : null]));
/** A preset as this account can wear it: one saved on another account may have pieces this one doesn't own. */
function presetOn(p) {
  const look = presetLook(p);
  // Which pieces are free comes with the store; without it only a gift cape is known to be someone else's.
  return Object.fromEntries(Object.entries(look).map(([k, id]) => [k, (k === "cape" || cos.store) && !cosWearable(k, id) ? null : id]));
}
const lookWords = (p) => ["cape", "wings", "head", "trail", "pet"].map((k) => cos.catalog?.[k]?.find((c) => c.id === p[k])?.name).filter(Boolean).join(" · ") || "No cosmetics";

function presetsPane() {
  const list = cos.presets || [];
  const picked = list.find((p) => p.id === cos.preset);
  const form = h("form", { class: "pre-save", onsubmit: (ev) => { ev.preventDefault(); savePreset(ev.target.elements.name.value); } },
    h("input", { name: "name", maxlength: "32", value: cos.naming || "", "data-f": "preset name", oninput: (ev) => { cos.naming = ev.target.value; }, placeholder: "Name what you're wearing", autocomplete: "off", spellcheck: "false", "aria-label": "Preset name" }),
    h("button", { class: "btn btn-line", type: "submit", disabled: !cos.name || cos.busy }, icon("plus"), "Save as preset"));
  const cards = list.map((p) => h("div", { class: p.id === cos.preset ? "cos-card is-picked" : "cos-card" },
    h("button", { class: "cos-pick", type: "button", "data-f": `preset ${p.id}`, "aria-pressed": String(p.id === cos.preset), onclick: () => previewPreset(p) },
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
  const t = trying();
  you.viewer?.set(p.picture || t.url, p.picture ? p.variant === "slim" : t.slim, dressed(presetOn(p)));
  renderWardrobe();
}

async function savePreset(name) {
  if (!cos.name) return addAccount();
  if (cos.saving) return;
  cos.saving = true;
  cos.error = "";
  try {
    const t = trying();
    const p = await invoke("preset_save", { name, skin: String(t.url || "").startsWith("data:image/png") ? t.url : "", variant: t.slim ? "slim" : "classic", look: presetLook(cos.look) });
    cos.presets = [...(cos.presets || []), p];
    cos.preset = p.id;
    cos.naming = "";
    toast(`Saved ${p.name}. It's in the game's Presets tab too.`, "good");
  } catch (err) {
    cos.error = String(err);
  }
  cos.saving = false;
  renderWardrobe();
}

async function wearPreset(p) {
  cos.busy = true;
  cos.error = "";
  renderWardrobe();
  try {
    // The pieces first: if they're refused, the skin hasn't changed either.
    const all = presetLook(p), look = presetOn(p);
    const done = await invoke("cosmetics_set", { look });
    cos.saved = presetLook(done.look);
    cos.look = { ...cos.saved };
    if (p.picture) await wearing(await invoke("upload_skin", pngBytes(p.picture), { headers: { "x-variant": p.variant } }));
    mirror();
    const left = Object.keys(all).filter((k) => all[k] && !look[k]).map((k) => cos.catalog?.[k]?.find((c) => c.id === all[k])?.name || k);
    toast(left.length ? `You're wearing ${p.name}, without what this account doesn't own: ${left.join(", ")}.` : `You're wearing ${p.name}.`, "good");
  } catch (err) {
    cos.error = String(err);
  }
  cos.busy = false;
  renderWardrobe();
}

async function deletePreset(p) {
  if (!(await ask(`Delete ${p.name}?`, "The preset goes; your skin and cosmetics stay as they are.", "Delete"))) return;
  try {
    await invoke("preset_delete", { id: p.id });
    cos.presets = (cos.presets || []).filter((x) => x.id !== p.id);
    cos.preset = null;
    mirror();
  } catch (err) {
    cos.error = String(err);
  }
  renderWardrobe();
}

// ---------------------------------------------------------------- wiring

/** A press on the dimmed part beside a drawer closes it. The press has to start there too: selecting text and letting go outside doesn't count. */
function closeOutside(dlg) {
  // An empty spot in the drawer and the dimmed part are both the dialog itself, so where the press was decides.
  const beside = (ev) => {
    const r = dlg.getBoundingClientRect();
    return ev.target === dlg && (ev.clientX < r.left || ev.clientX >= r.right || ev.clientY < r.top || ev.clientY >= r.bottom);
  };
  let began = false;
  dlg.addEventListener("pointerdown", (ev) => { began = beside(ev); });
  dlg.addEventListener("click", (ev) => { if (began && beside(ev)) dlg.close(); });
}

/** Closing the window first writes what's still waiting to be written, for two seconds at most. */
async function leave(win) {
  await Promise.race([saveNow().then(keepNow), new Promise((r) => setTimeout(r, 2000))]);
  win.close().catch(fail);
}

function wire() {
  const win = window.__TAURI__.window.getCurrentWindow();
  $("#wc-min").addEventListener("click", () => win.minimize().catch(fail));
  $("#wc-max").addEventListener("click", () => win.toggleMaximize().catch(fail));
  $("#wc-close").addEventListener("click", () => leave(win));
  // Alt+F4 and the taskbar close it without that button; the window loses focus on the way there.
  window.addEventListener("blur", () => saveNow());
  wireDeck();
  wireYou();
  wireDrops();
  wireDrop("#who", "#acct-menu", renderAcctMenu);
  wireDrop("#bell", "#bell-menu", drawBell);
  wireDrop("#bring-in", "#bring-menu");
  $("#bring-menu").addEventListener("click", () => closeDrop());
  $("#to-settings").addEventListener("click", () => (state.view === "settings" ? goBack() : show("settings")));
  frSlot.addEventListener("click", openFriends);
  closeOutside($("#dlg-friends"));
  for (const b of $$("#v-tabs button")) b.addEventListener("click", () => versionsSide(b.dataset.t));
  $("#wd-store").addEventListener("click", (ev) => openStore("", ev.currentTarget));
  for (const b of $$("[data-back]")) b.addEventListener("click", goBack);
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !ev.defaultPrevented && deck.room && !document.querySelector("dialog[open]")) goBack();
  });
  $("#import-pack").addEventListener("click", () => $("#import-file").click());
  $("#join-code").addEventListener("click", openCodeDialog);
  $("#code-form").addEventListener("submit", lookUpCode);
  $("#import-file").addEventListener("change", importPack);
  $("#skin-file").addEventListener("change", pickSkin);
  $("#skin-pack-file").addEventListener("change", importSkinPack);
  for (const b of $$("#inst-tabs button")) b.addEventListener("click", () => { ins.tab = b.dataset.t; renderInst(); });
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
    const all = $$("button", ev.currentTarget);
    all[all.indexOf(document.activeElement) + step]?.focus();
  });
  $("#new-version").addEventListener("change", (ev) => makeVersion(ev.target.value));
  $("#new-loader").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b || b.dataset.l === draft.loader) return;
    remember("loader", b.dataset.l);
    makeType(b.dataset.l);
  });
  let typing;
  $("#mk-q").addEventListener("input", (ev) => {
    clearTimeout(typing);
    typing = setTimeout(() => { draft.q = ev.target.value.trim(); findMakeMods(); }, 250);
  });
  $("#new-create").addEventListener("click", () => createInstance(false));
  $("#new-name").addEventListener("keydown", (ev) => { if (ev.key === "Enter" && !$("#new-create").disabled) createInstance(false); });
  $("#new-play").addEventListener("click", () => createInstance(true));

  $("#mods-instance").addEventListener("change", (ev) => {
    modsFor(ev.target.value);
    enterMods();
  });
  $("#inst-filter").addEventListener("change", (ev) => {
    state.mods.filter = ev.target.value;
    renderInstalled();
  });
  $("#mods-cats").addEventListener("change", (ev) => {
    state.mods.category = ev.target.value;
    drawMods();
  });
  $("#mods-kind").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    state.mods.kind = b.dataset.k;
    state.mods.category = "";
    pressed("#mods-kind", b);
    drawMods();
  });
  $("#mods-source").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    state.mods.source = b.dataset.s;
    pressed("#mods-source", b);
    drawMods();
  });
  let queryTimer;
  $("#mods-q").addEventListener("input", (ev) => {
    state.mods.query = ev.target.value;
    clearTimeout(queryTimer);
    queryTimer = setTimeout(drawMods, 320);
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
    drawMods();
  });
  $("#mods-folder").addEventListener("click", () => {
    const inst = modsInstance();
    if (inst) openFolder(inst.id, FOLDER[state.mods.kind]);
  });

  $("#dlg-login").addEventListener("close", () => invoke("login_cancel").catch(() => {}));

  for (const id of ["s-mem", "s-java", "s-jvm"]) $(`#${id}`).addEventListener("input", saveSettings);
  for (const id of ["s-gc", "s-min", "s-tray", "s-check", "s-gpu", "s-jei", "s-client", "s-prefetch", "s-discord", "s-friends", "s-newyear"]) $(`#${id}`).addEventListener("change", saveSettings);
  $("#s-keep").addEventListener("change", async (ev) => {
    const box = ev.currentTarget;
    if (!box.checked) {
      // Unticked only after a yes: saving with it off deletes the copy.
      box.checked = true;
      if (!(await ask("Delete the copy of your setup?", "The saved copy of your versions, mods, settings and presets is deleted. What you have in the launcher stays.", "Delete the copy"))) return;
      box.checked = false;
    }
    saveSettings();
  });
  $("#import-other").addEventListener("click", openImport);
  wireFind();
  $("#fr-add").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = $("#fr-name").value.trim();
    if (!name) return;
    if (await friendDo("friend_add", { name })) $("#fr-name").value = "";
  });
  $("#fr-say").addEventListener("submit", (ev) => {
    ev.preventDefault();
    sendTalk();
  });
  $("#fr-back").addEventListener("click", backToFriends);
  $("#fr-block").addEventListener("click", blockTalk);
  $("#fr-report").addEventListener("click", openReport);
  $("#fr-report-cancel").addEventListener("click", closeReport);
  $("#fr-report-form").addEventListener("submit", sendReport);
  $("#dlg-friends").addEventListener("close", closeTalk);
  // Back from a hidden window: catch up on the open conversation straight away.
  document.addEventListener("visibilitychange", () => { if (!document.hidden && talk.with) fetchTalk(false); });
  $("#s-open").addEventListener("click", () => invoke("open_data_folder").catch(fail));
  // A per-PC preference, so it lives with the window rather than in the launcher's settings file.
  $("#s-console").addEventListener("change", (ev) => remember("console", ev.target.checked ? "on" : "off"));
  $("#s-intro").addEventListener("change", (ev) => remember("intro", ev.target.checked ? "on" : "off"));
  $("#s-keep-open").addEventListener("click", () => invoke("keep_open").catch(fail));
  $("#s-still").addEventListener("change", (ev) => { remember("still", ev.target.checked ? "off" : "on"); snowGo(); fireGo(); });
}

const askedFor = new Set(); // new ones the list was fetched for already
let fetchingNew = false;

listen("progress", ({ payload }) => {
  // A modpack's new instance reports progress before the list knows it; fetch the list once to show its name.
  if (!fetchingNew && !askedFor.has(payload.id) && !state.instances.some((i) => i.id === payload.id)) {
    fetchingNew = true;
    askedFor.add(payload.id);
    refresh().finally(() => (fetchingNew = false));
  }
  const before = state.busy.get(payload.id)?.stage;
  if (["Ready", "Stopped", "Playing"].includes(payload.stage)) state.busy.delete(payload.id);
  else state.busy.set(payload.id, payload);
  if (before !== state.busy.get(payload.id)?.stage) {
    renderPlay();
    renderTiles();
  }
  const go = $("#inst-head .btn-gold");
  if (go && $("#dlg-inst").open && ins.id === payload.id) {
    go.disabled = state.busy.has(payload.id);
    go.lastChild.textContent = busyWord(state.busy.get(payload.id));
  }
  status();
});

/** The Play button's word in a version's window: what is being done, and how far it is. */
const busyWord = (b) => (b ? `${b.stage || "Getting ready"}${b.total ? ` ${Math.floor((b.done / b.total) * 100)}%` : ""}` : "Play");

listen("trouble", ({ payload }) => toast(payload, "bad"));

listen("offline", ({ payload }) => toast(`No internet, so you're playing offline as ${payload.name}. Your worlds work; servers need a connection.`));

listen("game", async ({ payload }) => {
  await refresh();
  if (!payload.running) {
    loadJump(true);
    loadPictures();
  }
  if (state.view === "mods") renderInstalled(); // "Close Minecraft to update" comes and goes with the game
  if (!payload.running && payload.code && !payload.forced) explainCrash(payload.id, payload.code);
});

// ---------------------------------------------------------------- the console

// Each game's console is a window of its own (console.html), so it can sit beside the game or on another screen.
// Asking again brings the open one forward.
function openConsole(id) {
  const inst = state.instances.find((i) => i.id === id);
  invoke("console_window", { id, name: inst?.name || "" }).catch(fail);
}

// ---------------------------------------------------------------- the opening

// CSS plays the opening from the very first frame. This lets a click or key skip it, and tidies up.
function intro() {
  const body = document.body.classList;
  const over = () => {
    $("#opening")?.remove();
    body.remove("opening-on");
    removeEventListener("pointerdown", skip, true);
    removeEventListener("keydown", skip, true);
  };
  const skip = () => {
    over();
    if (wl.on) holdName(); // the welcome is about to begin
    else body.remove("booting");
  };
  if (remember("intro") === "off" || calm()) return skip();
  addEventListener("pointerdown", skip, true);
  addEventListener("keydown", skip, true);
  // performance.now() counts from when the page began, which is when the CSS animations started.
  const at = (ms) => Math.max(0, ms - performance.now());
  setTimeout(over, at(1700));
  setTimeout(() => { if (!wl.on) body.remove("booting"); }, at(2800));
}

async function init() {
  intro();
  document.body.dataset.view = "play";
  wire();
  measureDeck();
  await startWelcome();
  listen("keep", ({ payload }) => wlProgress(payload));
  setInterval(() => { if (!document.hidden) keepSoon(); }, 10 * 60_000);
  // One that fails doesn't take the others with it.
  const parts = { settings: invoke("get_settings"), accounts: invoke("list_accounts"), ram: invoke("system_memory_mb"), version: window.__TAURI__.app.getVersion(), features: invoke("features") };
  await Promise.all(Object.entries(parts).map(([key, asked]) => asked.then((v) => { state[key] = v; }, fail)));
  if (themeOver(themeOf(state.settings?.theme))) await endThemes();
  else {
    applyTheme(state.settings?.theme);
    endThemes();
  }
  // For a launcher left open past the end.
  setInterval(endThemes, 10 * 60_000);
  setTimeout(askTheme, 2500);
  // CurseForge appears once this version of the launcher carries its own CurseForge key; until then, Modrinth only.
  if (!state.features?.curseforge) {
    state.features = { curseforge: false };
    state.mods.source = "modrinth";
  }
  renderWho();
  loadFace();
  sdSlot.addEventListener("click", openStardust);
  $("#nygift-get").addEventListener("click", claimNewYear);
  for (const b of $$("[data-frame]")) b.addEventListener("click", () => { frame.on[b.dataset.frame] = !frame.on[b.dataset.frame]; drawFrame(); });
  $("#frame-save").addEventListener("click", () => shareFrame(true));
  $("#frame-copy").addEventListener("click", () => shareFrame(false));
  // A click beside the drawer closes it.
  closeOutside($("#dlg-stardust"));
  loadStardust();
  await refresh();
  if (!state.instances.length) versionsSide("all");
  loadWardrobe();
  loadPictures();
  // The other pages are laid out before they're thrown to, so there's never an empty one sliding in.
  enterMods();
  loadFriends(true).finally(() => partyLater(1500));
  setInterval(() => {
    if (document.hidden || minimised) return;
    loadFriends(true);
    if (state.view === "play") loadJump(false);
  }, 60_000);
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
  // While installing, the card can't be dismissed: the launcher is about to close for the installer.
  // On a Mac and on Linux it can, while it's still only downloading.
  $("#dlg-update").addEventListener("cancel", (ev) => { if (!update.closable) ev.preventDefault(); });
  updateOnOpen().then((leaving) => { if (!leaving) setTimeout(() => checkUpdate(false), 1500); });
  // Also with one downloaded already: a newer one takes its place.
  setInterval(() => checkUpdate(false), EVERY_FEW_HOURS);
}

// ---------------------------------------------------------------- launcher updates

// A newer version that's there when the launcher opens goes in right then, before anyone has started something. One that
// comes out later is downloaded in the background and waits: the bell says so, and pressing Update there shows a small
// Updating card while it installs, then the launcher reopens on it. So a game or a download is never cut off.
const update = { checking: false, ready: null, pct: 0 };
const EVERY_FEW_HOURS = 6 * 60 * 60 * 1000;

const inUse = () => wl.on || state.instances.some((i) => i.running) || !!(state.busy.size || state.mods.installing.size || state.mods.updating.size);

function updatingCard(version, notes, words) {
  $("#updating-version").textContent = `Version ${plainVersion(version)}`;
  $("#updating-notes").textContent = notes || "";
  $("#updating-state").textContent = words;
  const card = $("#dlg-update");
  if (!card.open) card.showModal();
  return card;
}

/** Once, as the launcher opens. True when it's closing for a newer version; if anything is in the way, it just stays open. */
async function updateOnOpen() {
  const asked = performance.now();
  const next = await invoke("update_waiting").catch(() => null);
  // After a slow answer someone may be in the middle of something. The bell offers it then.
  if (!next || inUse() || performance.now() - asked > 7000) return false;
  const card = updatingCard(next.version, next.notes, "Getting the new version. The launcher closes and opens again by itself.");
  await new Promise((r) => setTimeout(r, 1400));
  try {
    if (await invoke("update_now", { version: next.version })) return true;
    // On a Mac and on Linux the launcher downloads it and puts it in place itself.
    update.closable = true;
    $("#updating-state").textContent = "Getting the new version. Press Escape to go on without it; it's offered again later.";
    update.ready = await invoke("update_check");
    update.closable = false;
    if (update.ready && card.open && !inUse()) {
      await invoke("update_install");
      return true;
    }
  } catch {
    update.ready = null;
  }
  update.closable = false;
  card.close();
  return false;
}

function updateRow() {
  const text = $("#s-update-text");
  const button = $("#s-update");
  if (update.ready) {
    text.textContent = `Version ${plainVersion(update.ready.version)} is downloaded and ready.`;
    button.textContent = "Restart to update";
    button.classList.add("btn-gold");
    button.classList.remove("btn-line");
  } else if (update.checking) {
    text.textContent = update.pct ? `Downloading the new version: ${update.pct}%` : "Checking for a new version";
    button.textContent = "Checking";
  } else {
    text.textContent = update.note || `You're on ${plainVersion(state.version)}. New versions go in when you open the launcher. If one comes out while it's open, the bell tells you.`;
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
    update.note = update.ready ? "" : `You're on ${plainVersion(state.version)}, the newest version.`;
    if (!update.ready && manual) toast("The launcher is up to date.");
  } catch (err) {
    update.note = "Couldn't reach the update server. It tries again in a few hours.";
    if (manual) fail(err);
  }
  update.checking = false;
  updateRow();
  drawBell();
  if (update.ready && manual) toast(`Version ${plainVersion(update.ready.version)} is ready.`, "good", { label: "Update", run: installUpdate });
}

async function installUpdate() {
  if (!update.ready) return;
  if (state.instances.some((i) => i.running)) {
    const yes = await ask("Update while playing?", "The game keeps running, but the launcher closes for a moment, so its console stops showing this game's output.", "Update now");
    if (!yes) return;
  }
  if (state.busy.size || state.mods.installing.size || state.mods.updating.size) {
    const yes = await ask("Update during a download?", "Something is still downloading. The launcher closes for the update, so that download stops and you'd have to start it again.", "Update now");
    if (!yes || !update.ready) return;
  }
  const card = updatingCard(update.ready.version, update.ready.notes, "Installing. The launcher reopens in a moment.");
  // Long enough to read, then the installer takes over; the launcher closes for it and reopens when it's done.
  await new Promise((r) => setTimeout(r, 1400));
  try {
    await invoke("update_install");
  } catch (err) {
    card.close();
    update.ready = null;
    updateRow();
    drawBell();
    fail(err);
  }
}

listen("update", ({ payload }) => {
  update.pct = payload.total ? Math.floor((payload.done / payload.total) * 100) : 0;
  updateRow();
});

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
  if (n < 1073741824) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}

async function openInstance(id, tab = "content") {
  Object.assign(ins, { id, tab, kind: "all", query: "", page: 0, rel: "", items: [], pack: null, packUpdating: false, openWorld: "", shareCode: null, sharing: false, exporting: false, backingUp: "" });
  $("#dlg-inst").showModal();
  renderInst();
  loadPackStatus();
  await loadInstContent();
  if (ins.tab === "content") renderInst();
}

async function loadInstContent() {
  const id = ins.id;
  const [mods, packs] = await Promise.all([
    invoke("list_mods", { instance: id }).catch(() => []),
    invoke("list_datapacks", { instance: id }).catch(() => []),
  ]);
  if (ins.id !== id) return; // another version was opened meanwhile
  ins.items = [...mods, ...packs];
}

function renderInst() {
  const inst = insInst();
  if (!inst) return $("#dlg-inst").close();
  const busy = state.busy.get(inst.id);
  $("#inst-head").replaceChildren(
    h("div", { class: "inst-art", style: `background-image:url("${coverOf(inst) || starPiece()}")`, "aria-hidden": "true" }),
    h("div", { class: "inst-name" }, h("h2", { id: "inst-title" }, inst.name), h("p", {}, inst.play_seconds ? `${versionLine(inst)} · ${playtime(inst.play_seconds)}` : versionLine(inst))),
    h("div", { class: "inst-actions" },
      inst.running ? h("span", { class: "live" }, h("span", { class: "dot" }), "Playing")
        : h("button", { class: "btn btn-gold", disabled: !!busy, onclick: () => play(inst.id) }, icon("play"), busyWord(busy)),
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
      oninput: (ev) => {
        const at = ev.target.selectionStart;
        ins.query = ev.target.value;
        ins.page = 0;
        renderContent(box);
        const i = $("input[type=search]", box);
        i.focus();
        i.setSelectionRange(at, at);
      } }));
  const sort = h("label", { class: "inline glass sort" }, h("span", {}, "Sort"),
    h("select", { "aria-label": "Sort", onchange: (ev) => { ins.sort = ev.target.value; renderContent(box); } },
      ...[["az", "Name (A-Z)"], ["za", "Name (Z-A)"], ["on", "Switched on first"]].map(([v, t]) => h("option", { value: v, selected: ins.sort === v }, t))));
  const add = h("button", { class: "btn btn-line", onclick: () => { $("#dlg-inst").close(); modsFor(ins.id); show("mods"); } }, icon("plus"), "Add content");
  const chips = h("div", { class: "ichips", role: "group", "aria-label": "Show" },
    ...["all", "mod", "resourcepack", "shader", "datapack"].map((k) => h("button", {
      class: "chip", type: "button", "aria-pressed": String(ins.kind === k), onclick: () => { ins.kind = k; ins.page = 0; renderContent(box); },
    }, k === "all" ? "All" : IKIND[k], h("span", { class: "n" }, String(count(k))))));

  const rows = shown.length
    ? h("div", { class: "ilist" }, ...shown.map(contentRow))
    : empty(!ins.items.length ? "Nothing installed in this version yet." : q ? "Nothing matches." : `No ${(IKIND[ins.kind] || "content").toLowerCase()} in this version.`,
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
  if (!(await ask(`Remove ${x.title}?`, `The file goes to the ${BIN}. You can install it again any time.`, "Remove"))) return;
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
  const { rel, id } = ins;
  let list = [];
  try {
    list = await invoke("list_dir", { instance: id, rel });
  } catch (err) {
    if (ins.tab !== "files" || ins.id !== id || ins.rel !== rel) return;
    ins.rel = "";
    return box.replaceChildren(empty(String(err), "Back to the top", () => renderFiles(box)));
  }
  if (ins.tab !== "files" || ins.id !== id || ins.rel !== rel) return;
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
      }, icon(f.dir ? "folder" : "file"), h("span", { class: "fname" }, f.dir ? h("button", { class: "linkish", type: "button" }, f.name) : f.name),
        h("span", { class: "fmeta" }, f.dir ? "" : size(f.size)), h("span", { class: "fmeta" }, whenAgo(f.modified)))))
    : empty("This folder is empty.");
  box.replaceChildren(h("div", { class: "ibar" }, crumbs, open), rows);
}

// ---- Worlds: the instance's saves

async function renderWorlds(box) {
  let list = [];
  const id = ins.id;
  try {
    list = await invoke("list_worlds", { instance: id });
  } catch (err) {
    return box.replaceChildren(empty(String(err)));
  }
  if (ins.tab !== "worlds" || ins.id !== id) return;
  if (!list.length) return box.replaceChildren(empty("No worlds yet. Make one in Singleplayer and it shows up here."));
  const open = list.find((w) => w.id === ins.openWorld);
  const backups = open ? await backupList(open, box) : null;
  if (ins.tab !== "worlds" || ins.id !== id) return;
  box.replaceChildren(h("div", { class: "wgrid" }, ...list.map((w) => h("article", { class: w === open ? "world is-open" : "world" },
    thumb(w.icon, w.name, "thumb-lg"),
    h("div", { class: "world-main" }, h("h3", { title: `Folder: ${w.id}` }, w.name),
      h("p", {}, w.gone ? "Deleted. Its backups are still here." : [w.modified ? `Played ${whenAgo(w.modified)}` : "", w.packs ? `${w.packs} data pack${w.packs === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "))),
    h("div", { class: "world-tools" },
      h("button", { class: w === open ? "tool is-on" : "tool", title: "Backups", "aria-label": `Backups of ${w.name}`, "aria-expanded": String(w === open), onclick: () => toggleBackups(w, box) }, icon("history")),
      w.gone ? null : h("button", { class: "tool", title: "Open folder", "aria-label": `Open ${w.name}'s folder`, onclick: () => invoke("open_world", { instance: ins.id, id: w.id }).catch(fail) }, icon("folder")),
      w.gone ? null : h("button", { class: "tool tool-bad", title: "Delete", "aria-label": `Delete ${w.name}`, onclick: () => deleteWorld(w, box) }, icon("trash"))),
    w === open ? backups : null))));
}

async function deleteWorld(w, box) {
  if (!(await ask(`Delete ${w.name}?`, `The world goes to the ${BIN}, so you can still get it back from there.`, "Delete"))) return;
  try {
    await invoke("delete_world", { instance: ins.id, id: w.id });
    toast(`${w.name} is in the ${BIN}.`);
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
    h("p", { class: "lede" }, `Saves this version as a .mrpack file in your Downloads: ${versionLine(inst)}${mods ? `, with its ${mods} mod${mods === 1 ? "" : "s"}` : ""}. Send the file to a friend; in the Anti Horizon Launcher they open it under Versions, Bring one in (the Modrinth app opens it too) and get the same game.`),
    h("label", { class: "check" }, h("input", { type: "checkbox", checked: ins.exportConfig, onchange: (ev) => (ins.exportConfig = ev.target.checked) }),
      h("span", {}, "Include settings: the config folder, video options and server list")),
    h("p", { class: "share-note" }, "Some mods keep passwords or sign-ins in the config folder, and your friend would see your servers. Untick it if you're not sure."),
    h("button", { class: "btn btn-gold btn-lg", disabled: ins.exporting, onclick: () => exportPack(box) }, icon("download"), ins.exporting ? "Saving" : "Export .mrpack"),
    h("p", { class: "share-note" }, "Worlds aren't included. Mods from Modrinth are listed by their download link, so this needs the internet; anything else goes inside the file."),
    shareCodeBox(box)));
}

async function exportPack(box) {
  const id = ins.id;
  ins.exporting = true;
  renderShare(box);
  try {
    const path = await invoke("export_mrpack", { instance: ins.id, withConfig: ins.exportConfig });
    toast(`Saved ${path.split(/[\\/]/).pop()} in Downloads.`, "good");
  } catch (err) {
    fail(err);
  }
  if (ins.id !== id) return; // another version's window is open now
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

// ---------------------------------------------------------------- the Wardrobe

// One room for everything you wear: skin, capes, wings, hats, emotes and presets. The character from the Play page is the
// mirror, so what you try on is tried on you. Nothing changes for other players until Save.
const cos = {
  catalog: null, saved: {}, look: {}, name: null, who: "", tab: "skin", busy: false, error: "", skin: "", slim: false,
  owned: [], store: null, loaded: false, blind: false,
};
const COS_TABS = [["skin", "Skin"], ["cape", "Capes"], ["wings", "Wings"], ["head", "Hats"], ["trail", "Trails"], ["pet", "Pets"], ["emotes", "Emotes"], ["presets", "Presets"]];
// Collection names come with the catalog; cos.set picks one per tab.
const cosSet = {};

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
  "clip-wylor-mace": "Given, never sold. The mace swings, rests 5 seconds, and swings again",
};
/** Whether this account may wear it: a gift only if it was given to this account; others if free or owned. */
function cosWearable(kind, id) {
  if (!id) return true;
  if (kind === "cape" && !cos.catalog?.cape.find((c) => c.id === id)?.gift) return true;
  if (cos.owned.some((o) => o.slot === kind && o.id === id)) return true;
  return cos.store?.items?.[kind]?.find((x) => x.id === id)?.status === "free";
}
function cosTag(kind, id) {
  if (kind === "cape" || cosWearable(kind, id)) return null;
  const st = cos.store?.items?.[kind]?.find((x) => x.id === id);
  // A service from before Stardust answers in dollars; those aren't shown as Stardust.
  if (!st || (st.status === "sale" && cos.store.currency !== "STARDUST")) return h("span", { class: "cos-lock" }, "Store");
  return h("span", { class: "cos-lock" }, ...(st.status === "sale"
    ? [h("img", { src: "img/stardust-small.svg", width: "15", height: "15", alt: "" }),
      // In a sale (Christmas: wings 25% off) the old price stands crossed out first.
      st.was ? h("s", { class: "cos-was" }, h("span", { class: "sr" }, "was "), amountOf(st.was), h("span", { class: "sr" }, ", now ")) : null,
      amountOf(st.price), h("span", { class: "sr" }, " Stardust")]
    : [st.status === "reward" ? `Day ${st.day}` : "Locked"]));
}
const sameLook = (a, b) => ["cape", "wings", "head", "trail", "pet"].every((k) => (a[k] || null) === (b[k] || null));

const skinChanged = () => !!skin.profile && (!!skin.bytes || skin.variant !== skin.profile.variant);
const lookChanged = () => !sameLook(cos.look, cos.saved);

// The account's own Minecraft capes. skin.cape is the one picked here ("" for none); it's on the account after Save.
const activeCape = (p) => p?.capes.find((c) => c.active)?.id || "";
const capeChanged = () => !!skin.profile && skin.cape !== activeCape(skin.profile);
const mcCape = () => skin.profile?.capes.find((c) => c.id === skin.cape);
/** A look for the 3D character: with no Anti Horizon cape on, your Minecraft cape shows, as it does in game. */
/** For the character: a piece this launcher doesn't know yet can't be drawn, but it stays in what's saved. */
const known = (look) => Object.fromEntries(Object.entries(look).map(([k, id]) => [k, !cos.catalog?.[k] || cos.catalog[k].some((c) => c.id === id) ? id : null]));
const dressed = (look) => ({ ...known(look), minecraft: look.cape ? "" : mcCape()?.picture || "" });

/** What you're trying on (or have on already): the skin, its arms, and the cosmetics. */
const trying = () => ({ url: skin.url || cos.skin, slim: skin.url ? skin.variant === "slim" : cos.slim });
function mirror() {
  const t = trying();
  you.viewer?.set(t.url, t.slim, dressed(cos.look));
}

/** What this account owns and the prices, asked again after a visit to the store. What's picked stays picked. */
async function refreshOwned() {
  const mine = await invoke("cosmetics_get").catch(() => null);
  if (!mine || mine.problem) return;
  cos.owned = Array.isArray(mine.owned) ? mine.owned : [];
  cos.store = mine.store || cos.store;
  renderWardrobe();
}

/** Everything the character needs: your skin, what you own and wear, and the shelves. Asked when the launcher opens (for the
    Play page) and each time the wardrobe opens, since any of it may have changed elsewhere. */
async function loadWardrobe() {
  const who = signedInAs();
  const same = cos.who === who;
  if (!same) {
    Object.assign(cos, { who, name: null, saved: {}, look: {}, owned: [], error: "", skin: "", preset: null });
    Object.assign(skin, { profile: null, url: "", bytes: null, picked: "", fromUpload: false, error: "", cape: "" });
  }
  const json = (path) => fetch(path).then((r) => r.json());
  const [catalog, mine, profile, defaults, packs, presets, emotes] = await Promise.allSettled([
    cos.catalog || json("cosmetics/catalog.json"),
    invoke("cosmetics_get"),
    who ? invoke("get_profile") : Promise.reject(new Error("signed out")),
    skin.defaults?.length ? skin.defaults : invoke("default_skins"),
    invoke("skin_packs"),
    invoke("presets_list"),
    cos.emotes?.length ? cos.emotes : json("cosmetics/emotes.json").then((j) => j.emotes),
  ]);
  if (who !== signedInAs()) return; // another account was picked while this was on its way
  const got = (r, or) => (r.status === "fulfilled" && r.value) || or;
  cos.catalog = got(catalog, { cape: [], wings: [], head: [], trail: [], pet: [] });
  cos.emotes = got(emotes, []);
  cos.presets = got(presets, cos.presets || []);
  skin.defaults = got(defaults, []);
  skin.packs = got(packs, []);
  // Something already being tried on stays on.
  const held = lookChanged();
  if (mine.status === "fulfilled") {
    const l = mine.value.look;
    Object.assign(cos, { name: mine.value.name, saved: presetLook(l), owned: Array.isArray(mine.value.owned) ? mine.value.owned : [], store: mine.value.store || null });
    cos.error = mine.value.problem || "";
  } else {
    cos.name = state.accounts.find((a) => a.selected)?.name || null;
    cos.error = who ? String(mine.reason) : "";
  }
  if (!held) cos.look = { ...cos.saved };
  if (profile.status === "fulfilled") {
    const p = profile.value;
    if (!skinChanged()) Object.assign(skin, { url: p.skin, variant: p.variant, bytes: null, picked: "", fromUpload: false });
    newProfile(p);
    skin.error = "";
    cos.skin = p.skin;
    cos.slim = p.variant === "slim";
  } else {
    skin.error = who ? String(profile.reason) : "";
    if (!cos.skin) {
      const steve = skin.defaults.find((d) => d.name === "Steve" && d.variant === "classic") || skin.defaults[0];
      cos.skin = steve?.data || Preview3D.mannequin();
      cos.slim = steve?.variant === "slim";
    }
  }
  cos.loaded = true;
  try {
    youStart(cos.catalog).onEmoteEnd = () => { if (cos.tab === "emotes") renderWardrobe(); };
  } catch {
    cos.blind = true; // no WebGL on this PC
  }
  mirror();
  renderWardrobe();
}

function enterWardrobe() {
  turnAround();
  renderWardrobe();
  return (cos.entering = loadWardrobe());
}

/** What wasn't saved comes off on the way out. */
function leaveWardrobe() {
  takeOff();
  const v = you.viewer;
  if (!v) return;
  v.flying = false;
  if (v.playing()) v.play(v.playing());
  youFace(28);
}

function takeOff() {
  cos.look = { ...cos.saved };
  cos.preset = null;
  if (skin.profile) Object.assign(skin, { url: skin.profile.skin, variant: skin.profile.variant, bytes: null, picked: "", fromUpload: false, cape: activeCape(skin.profile) });
  mirror();
}

/** Capes and wings are on your back, so that's what you see while picking one. */
const turnAround = () => youFace(cos.tab === "cape" || cos.tab === "wings" ? 205 : 28);

function cosPick(kind, id) {
  cos.look = { ...cos.look, [kind]: id || null };
  mirror();
  renderWardrobe();
}

/** One of the account's Minecraft capes, or none: an Anti Horizon cape would cover it, so that comes off. */
function pickCape(id) {
  skin.cape = id;
  cosPick("cape", null);
}

async function saveWardrobe() {
  // Only a skin or cape that fails now holds the rest back, not an old message (a profile that couldn't be looked up).
  skin.error = "";
  await saveAccount();
  if (lookChanged() && !skin.error) await saveCosmetics();
}

async function saveCosmetics() {
  if (!cos.name) return addAccount();
  cos.busy = true;
  cos.error = "";
  renderWardrobe();
  try {
    const done = await invoke("cosmetics_set", { look: presetLook(cos.look) });
    cos.saved = presetLook(done.look);
    cos.look = { ...cos.saved };
    if (Array.isArray(done.owned) && done.owned.length) cos.owned = done.owned;
    toast(done.shared ? "Saved. Everyone with the Anti-Horizon client sees it on you now." : "Saved. It's on you in your game now.", "good");
  } catch (err) {
    cos.error = String(err);
  }
  cos.busy = false;
  mirror();
  renderWardrobe();
}

/** The whole room, redrawn from what's picked. The button that had the keyboard gets it back. */
function renderWardrobe() {
  if (state.view !== "wardrobe") return;
  const held = document.activeElement?.dataset?.f;
  drawWorn();
  $("#wd-tabs").replaceChildren(...COS_TABS.map(([k, t]) => h("button", { type: "button", "data-f": `tab ${k}`, "aria-current": cos.tab === k ? "true" : null, onclick: () => {
    if (cos.tab === k) return;
    // Leaving Presets puts back what's actually picked.
    if (cos.tab === "presets") { cos.preset = null; mirror(); }
    cos.tab = k;
    turnAround();
    renderWardrobe();
    $("#wd-pane").scrollTop = 0;
  } }, t)));
  const pane = $("#wd-pane");
  if (!cos.loaded) pane.replaceChildren(waitLine("Getting your wardrobe"));
  else pane.replaceChildren(...(cos.tab === "skin" ? skinPane() : cos.tab === "presets" ? [presetsPane()] : cos.tab === "emotes" ? emotesPane() : cos.tab === "cape" ? capesPane() : shelfPane()));
  if (held) $(`#view-wardrobe [data-f="${CSS.escape(held)}"]`)?.focus();
}

/** The panel under the character: who it is, what's on, and the one button that saves it all. */
function drawWorn() {
  const changed = skinChanged() || capeChanged() || lookChanged();
  const busy = cos.busy || skin.busy;
  // Something picked that this account doesn't own yet: it can be tried on here, and bought in the store.
  const locked = ["wings", "head", "trail", "pet"].map((k) => [k, cos.look[k]]).filter(([k, id]) => id && !cosWearable(k, id))
    .map(([k, id]) => ({ item: `${k}-${id}`, day: cos.store?.items?.[k]?.find((x) => x.id === id && x.status === "reward")?.day }));
  const forSale = locked.find((x) => !x.day);
  const on = [skin.picked, !cos.look.cape && mcCape() ? capeName(mcCape()) : "", ...["cape", "wings", "head", "trail", "pet"].map((k) => cos.catalog?.[k]?.find((c) => c.id === cos.look[k])?.name)].filter(Boolean);
  const v = you.viewer;
  const canFly = v && cos.look.wings && v.rigged.has(cos.look.wings);
  const main = !cos.name
    ? h("button", { class: "btn btn-gold", type: "button", "data-f": "save", onclick: addAccount }, "Sign in")
    : locked.length
      ? forSale ? h("button", { class: "btn btn-gold", type: "button", "data-f": "save", onclick: (e) => openStore(forSale.item, e.currentTarget) }, "Get it in the store")
        : h("button", { class: "btn btn-gold", type: "button", "data-f": "save", "aria-haspopup": "dialog", onclick: openStardust }, "See your daily rewards")
      : h("button", { class: "btn btn-gold", type: "button", "data-f": "save", disabled: !changed || busy, onclick: saveWardrobe }, busy ? "Saving" : changed ? "Save" : "Saved");
  $("#wd-you").replaceChildren(...[
    h("p", { class: "wd-name" }, h("strong", {}, cos.name || "Try things on"), h("small", {}, !cos.loaded ? "Loading" : !cos.name ? "Sign in to wear them" : changed ? "Not saved yet" : "Wearing now")),
    h("p", { class: "wd-on" }, cos.blind ? "The character needs WebGL, which this PC's graphics driver turned off." : on.length ? on.join(" · ") : "No cosmetics on"),
    locked.length ? h("p", { class: "wd-on" }, forSale ? "You're trying on something you don't own yet." : `These come on day ${locked[0].day} of your daily rewards.`) : null,
    skin.error || cos.error ? h("p", { class: "form-error", role: "alert" }, skin.error || cos.error) : null,
    h("div", { class: "wd-acts" }, main,
      locked.length && (skinChanged() || capeChanged()) ? h("button", { class: "btn btn-line", type: "button", disabled: busy, onclick: saveAccount },
        !capeChanged() ? "Save the skin" : skinChanged() ? "Save skin and cape" : "Save the cape") : null,
      canFly ? h("button", { class: "btn btn-line", type: "button", "data-f": "fly", "aria-pressed": String(v.flying), onclick: () => { v.flying = !v.flying; renderWardrobe(); } }, v.flying ? "Stop flying" : "Fly") : null,
      changed && !busy ? h("button", { class: "btn btn-line", type: "button", "data-f": "undo", onclick: () => { takeOff(); renderWardrobe(); } }, "Undo") : null),
  ].filter(Boolean));
}

/** One thing to wear, on any shelf. */
const wearCard = (kind, key, picked, name, about, picture, run, tag) => h("div", { class: picked ? "cos-card is-picked" : "cos-card" },
  h("button", { class: "cos-pick", type: "button", "data-f": `${kind} ${key}`, "aria-pressed": String(picked), onclick: run },
    h("span", { class: `cos-pic cos-pic-${kind}` }, picture, tag),
    h("strong", {}, name),
    about ? h("small", {}, about) : null));
const nothingOn = () => h("span", { class: "cos-none", "aria-hidden": "true" }, icon("close"));
const capeName = (c) => (/cape$/i.test(c.alias) ? c.alias : `${c.alias} cape`);

/** The capes Mojang gave this account, and any Anti Horizon cape given to it. */
function capesPane() {
  if (!signedInAs()) return [empty("Capes belong to your Minecraft account. Sign in to see yours.", "Sign in", addAccount)];
  const given = (cos.catalog.cape || []).filter((c) => cosWearable("cape", c.id));
  const mine = skin.profile?.capes || [];
  const ours = cos.look.cape || "";
  const failed = skin.profile ? null : empty(skin.error ? "Your Minecraft capes couldn't be loaded. The reason is under your character." : "Your Minecraft capes couldn't be loaded.", "Try again", enterWardrobe);
  if (!given.length && failed) return [failed];
  if (!given.length && !mine.length) return [empty("This account has no Minecraft cape yet. Mojang gives them out at events and in promotions. When you get one, it shows up here.", "Check again", enterWardrobe)];
  return [
    h("p", { class: "cos-note" }, [
      mine.length ? "The capes Mojang gave this account. Every player sees the one you wear." : "",
      given.length ? `${given.map((c) => c.name).join(" and ")} ${given.length === 1 ? "shows" : "show"} to everyone with the Anti Horizon client.` : "",
    ].filter(Boolean).join(" ")),
    h("div", { class: "cos-grid" },
      wearCard("cape", "none", !ours && !skin.cape, "None", "", nothingOn(), () => pickCape("")),
      ...given.map((c) => wearCard("cape", c.id, ours === c.id, c.name, COS_ABOUT[c.id] || "",
        h("img", { src: `cosmetics/cape/${c.id}-face-far.png`, width: "80", height: "128", alt: "" }), () => cosPick("cape", c.id))),
      ...mine.map((c) => wearCard("cape", c.id, !ours && skin.cape === c.id, c.alias, "",
        c.picture ? h("span", { class: "mc-cape", style: `background-image:url("${c.picture}")`, "aria-hidden": "true" }) : thumb("", c.alias), () => pickCape(c.id)))),
    failed,
  ].filter(Boolean);
}

/** Wings or hats: a card each, grouped by collection. */
function shelfPane() {
  const kind = cos.tab;
  // A piece made for someone (Mini Wylor) is only shown to who has it.
  const all = (cos.catalog[kind] || []).filter((c) => !c.gift || cosWearable(kind, c.id));
  if (!all.length) return [empty("This shelf couldn't be loaded. Restarting the launcher usually fixes it.")];
  const sets = [...new Set(all.map((c) => c.set).filter(Boolean))];
  if (cosSet[kind] && !sets.includes(cosSet[kind])) cosSet[kind] = null;
  const items = all.filter((c) => !cosSet[kind] || c.set === cosSet[kind]);
  const setName = (id) => (cos.catalog.sets || {})[id] || id;
  const picked = cos.look[kind] || null;
  const card = (id, name, about, picture) => wearCard(kind, id, picked === id, name, about, picture, () => cosPick(kind, id), id ? cosTag(kind, id) : null);
  const picture = (c) => h("img", { src: `cosmetics/thumb/${kind}-${c.id}.png`, alt: "", loading: "lazy" });
  const filter = sets.length > 1 ? h("div", { class: "seg wd-sub", role: "group", "aria-label": "Collections" },
    [[null, "All"], ...sets.map((id) => [id, setName(id)])].map(([id, text]) =>
      h("button", { type: "button", "data-f": `set ${id}`, "aria-pressed": String((cosSet[kind] || null) === id), onclick: () => { cosSet[kind] = id; renderWardrobe(); } }, text))) : null;
  return [
    h("p", { class: "cos-note" }, "Everyone who plays with the Anti-Horizon client sees them. The ones with a price are bought with Stardust, on our website."),
    filter,
    h("div", { class: "cos-grid" },
      card(null, "None", "", nothingOn()),
      ...items.flatMap((c, i) => {
        const one = card(c.id, c.name, COS_ABOUT[c.id] || c.about || "", picture(c));
        if (!c.set || c.set === items[i - 1]?.set) return [one];
        return [h("div", { class: "cos-set" }, h("strong", {}, setName(c.set))), one];
      })),
  ].filter(Boolean);
}

/** Each emote plays on the character, as it does in game. */
function emotesPane() {
  const now = you.viewer?.playing();
  return [
    h("p", { class: "cos-note" }, "Free for everyone. In game, hold the emote key and point at one; others with the Anti-Horizon client on the server see it."),
    h("div", { class: "emote-grid" }, ...(cos.emotes || []).map((e) => h("button", {
      class: now === e ? "emote-card is-playing" : "emote-card", type: "button", "data-f": `emote ${e.id || e.name}`, "aria-pressed": String(now === e),
      onclick: () => { you.viewer?.play(e); renderWardrobe(); },
    }, h("strong", {}, e.name), h("small", {}, now === e && e.loop ? "Click to stop" : e.loop ? "Keeps going" : `${e.length} s`)))),
  ];
}

// ---- the Skin shelf

// Minecraft's default skins, your skin packs, or a PNG of your own. Nothing changes on the account until Save.
const skin = {
  profile: null, url: "", bytes: null, variant: "classic", cape: "", busy: false, error: "",
  tab: "default", defaults: null, packs: [], picked: "", fromUpload: false, keep: true,
};

// A name travels in a header, which only takes plain letters: the rest goes as %-codes, and the Rust side turns it back.
const inHeader = (s) => encodeURIComponent(s.toWellFormed());

function skinPane() {
  if (!signedInAs()) return [empty("Skins belong to your Microsoft account. Sign in to change yours.", "Sign in", addAccount)];
  if (!skin.profile) return [empty(skin.error || "Your skin couldn't be loaded.", "Try again", enterWardrobe)];
  const set = h("div", { class: "wd-set" },
    h("span", {}, "Arms"),
    h("div", { class: "seg", role: "group", "aria-label": "Arms" },
      ...[["classic", "Classic"], ["slim", "Slim"]].map(([v, t]) => h("button", { type: "button", "data-f": `arms ${v}`, "aria-pressed": String(skin.variant === v), onclick: () => setArms(v) }, t))));
  const from = h("div", { class: "wd-from" },
    h("div", { class: "seg", role: "group", "aria-label": "Where from" },
      ...[["default", "Minecraft's own"], ["packs", "My skins"], ["upload", "From a file"]].map(([k, t]) =>
        h("button", { type: "button", "data-f": `from ${k}`, "aria-pressed": String(skin.tab === k), onclick: () => { skin.tab = k; renderWardrobe(); } }, t))),
    h("button", { class: "btn-text", type: "button", disabled: skin.busy, onclick: resetSkin }, "Reset my skin"));
  let shelf;
  if (skin.tab === "default") {
    const style = skin.variant === "slim" ? "slim" : "classic";
    const list = (skin.defaults || []).filter((d) => d.variant === style);
    shelf = list.length
      ? h("div", { class: "skin-grid" }, ...list.map((d) => skinCard(d, () => choose(d.data, d.variant, d.name))))
      : empty("The default skins come from Minecraft itself. Press Play once and they show up here.");
  } else if (skin.tab === "packs") {
    shelf = h("div", { class: "packs" },
      h("button", { class: "btn btn-line", type: "button", onclick: () => $("#skin-pack-file").click() }, icon("plus"), "Import a skin pack (.zip)"),
      ...(skin.packs.length ? skin.packs.map((p) => h("section", { class: "pack" },
        h("div", { class: "pack-head" }, h("h3", {}, p.name), h("span", { class: "count" }, String(p.skins.length)),
          h("button", { class: "tool tool-bad", type: "button", title: "Delete pack", "aria-label": `Delete ${p.name}`, onclick: () => deletePack(p) }, icon("trash"))),
        h("div", { class: "skin-grid" }, ...p.skins.map((s) => skinCard(s, () => choose(s.data, "", s.name), () => deleteLibSkin(p, s))))))
        : [h("p", { class: "cos-note" }, "Nothing here yet. Import a .zip of skins, or add one from a file: those are kept here too.")]));
  } else {
    shelf = h("div", { class: "upload" },
      h("button", { class: "pick-file", type: "button", onclick: () => $("#skin-file").click() },
        icon("download"), h("strong", {}, "Choose a skin"), h("span", {}, "A PNG, 64 by 64 pixels: the kind every skin site gives you")),
      h("label", { class: "check-line" }, h("input", { type: "checkbox", checked: skin.keep, onchange: (ev) => (skin.keep = ev.target.checked) }),
        h("span", {}, "Keep it in My skins, so it's one click away next time")));
  }
  return [set, from, shelf];
}

function skinCard(s, onPick, onDelete) {
  const c = h("canvas", { class: "skin-thumb", width: "64", height: "128", "aria-hidden": "true" });
  (s.variant ? Promise.resolve(s.variant === "slim") : slimOf(s.data)).then((slim) => drawSkin(c, s.data, slim));
  return h("div", { class: skin.url === s.data ? "skin-card is-picked" : "skin-card" },
    h("button", { class: "skin-pick", type: "button", "data-f": `skin ${s.name}`, "aria-pressed": String(skin.url === s.data), title: s.name, onclick: onPick }, c, h("span", {}, s.name)),
    onDelete ? h("button", { class: "skin-x", type: "button", title: "Remove", "aria-label": `Remove ${s.name}`, onclick: onDelete }, icon("close", "i-sm")) : null);
}

async function choose(dataUrl, variant, name, fromUpload = false) {
  skin.url = dataUrl;
  skin.bytes = dataUrlBytes(dataUrl);
  skin.picked = name;
  skin.fromUpload = fromUpload;
  const arms = variant || ((await slimOf(dataUrl)) ? "slim" : "classic");
  if (skin.url !== dataUrl) return; // another one was picked meanwhile
  skin.variant = arms;
  skin.error = "";
  mirror();
  renderWardrobe();
}

/** Switching arms on a default skin switches to that character's other version. */
function setArms(v) {
  skin.variant = v;
  const d = (skin.defaults || []).find((x) => x.data === skin.url);
  const twin = d && (skin.defaults || []).find((x) => x.name === d.name && x.variant === v);
  if (twin) return choose(twin.data, twin.variant, twin.name);
  mirror();
  renderWardrobe();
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
  const img = await loadImage(url).catch(() => null);
  if (!img || file.type !== "image/png") return toast("That isn't a PNG picture.", "bad");
  if (img.width !== 64 || (img.height !== 64 && img.height !== 32)) return toast(`That picture is ${img.width} by ${img.height}. A skin is 64 by 64 pixels.`, "bad");
  await choose(url, "", file.name.replace(/\.png$/i, ""), true);
}

function dataUrlBytes(url) {
  const bin = atob(url.split(",")[1] || "");
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** What Minecraft says about the account now. A cape picked but not saved stays picked. */
function newProfile(p) {
  const held = capeChanged() && (!skin.cape || p.capes.some((c) => c.id === skin.cape));
  skin.profile = p;
  if (!held) skin.cape = activeCape(p);
}

/** The account's skin is now what `p` says: the mirror, the account button and the Play page follow. */
async function wearing(p) {
  newProfile(p);
  Object.assign(skin, { url: p.skin, variant: p.variant, bytes: null, picked: "", fromUpload: false });
  cos.skin = p.skin;
  cos.slim = p.variant === "slim";
  mirror();
  state.face = p.skin ? await faceOf(p.skin) : "";
  renderWho();
  renderAcctMenu();
}

/** Runs something that changes the account's skin or cape, with the buttons held meanwhile. */
async function skinDo(run) {
  skin.busy = true;
  skin.error = "";
  renderWardrobe();
  try {
    await run();
  } catch (err) {
    skin.error = String(err);
  }
  skin.busy = false;
  renderWardrobe();
}

async function saveSkin() {
  const bytes = skin.bytes || (skin.url.startsWith("data:") ? dataUrlBytes(skin.url) : null);
  if (!bytes) return;
  await skinDo(async () => {
    const keep = skin.fromUpload && skin.keep ? { pack: "My skins", name: skin.picked || "Skin" } : null;
    const p = await invoke("upload_skin", bytes, { headers: { "x-variant": skin.variant } });
    if (keep) skin.packs = await invoke("add_to_library", bytes, { headers: { "x-pack": inHeader(keep.pack), "x-name": inHeader(keep.name) } }).catch(() => skin.packs);
    await wearing(p);
    toast("Skin saved. It shows in game the next time you join a world or server.", "good");
  });
}

async function resetSkin() {
  if (!(await ask("Go back to the default skin?", "Your current skin is replaced by one of Minecraft's default skins.", "Reset"))) return;
  await skinDo(async () => wearing(await invoke("reset_skin")));
}

const saveCape = () => skinDo(async () => {
  const p = await invoke("set_cape", { id: skin.cape });
  skin.profile = p;
  skin.cape = activeCape(p);
  mirror();
  toast(skin.cape ? "Cape saved. It shows in game the next time you join a world or server." : "Cape taken off. It's gone in game the next time you join a world or server.", "good");
});

/** What belongs to the Microsoft account itself: the skin and the Minecraft cape. */
async function saveAccount() {
  if (skinChanged()) await saveSkin();
  if (capeChanged() && !skin.error) await saveCape();
}

async function importSkinPack(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  try {
    skin.packs = await invoke("import_skin_pack", new Uint8Array(await file.arrayBuffer()), { headers: { "x-name": inHeader(file.name.replace(/\.zip$/i, "")) } });
    toast(`Added ${file.name.replace(/\.zip$/i, "")} to your skin packs.`, "good");
  } catch (err) {
    fail(err);
  }
  renderWardrobe();
}

async function deleteLibSkin(p, s) {
  if (!(await ask(`Remove ${s.name}?`, `The picture goes to the ${BIN}. If you're wearing it, it stays on your account.`, "Remove"))) return;
  try {
    skin.packs = await invoke("delete_library_skin", { pack: p.name, id: s.id });
  } catch (err) {
    fail(err);
  }
  renderWardrobe();
}

async function deletePack(p) {
  if (!(await ask(`Delete ${p.name}?`, `The pack's skins go to the ${BIN}. Skins you're wearing stay on your account.`, "Delete"))) return;
  try {
    skin.packs = await invoke("delete_skin_pack", { pack: p.name });
  } catch (err) {
    fail(err);
  }
  renderWardrobe();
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
  if (hatOn(img)) part(40, 8, 8, 8, 4, 0);
}

/** The head of a skin (face and hat), as a small picture for the account button. */
/** Old skins (64 by 32) often have their whole hat part painted over, black mostly. The game then leaves the hat off. */
function hatOn(img) {
  if (img.height !== 32) return true;
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const g = c.getContext("2d");
  g.drawImage(img, 32, 0, 32, 32, 0, 0, 32, 32);
  return g.getImageData(0, 0, 32, 32).data.some((v, i) => i % 4 === 3 && v < 128);
}

async function faceOf(url) {
  try {
    const img = await loadImage(url);
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = false;
    g.drawImage(img, 8, 8, 8, 8, 0, 0, 64, 64);
    if (hatOn(img)) g.drawImage(img, 40, 8, 8, 8, 0, 0, 64, 64);
    return c.toDataURL();
  } catch {
    return "";
  }
}

// ---- Options: its name and picture, its memory, its mod sets, and its modpack

/** Its name, and the picture on its card and behind Play. */
function lookSection(inst) {
  const name = h("input", { id: "opt-name", value: inst.name, placeholder: inst.version, maxlength: "48", autocomplete: "off", spellcheck: "false" });
  const change = async (cmd, args) => {
    try {
      await invoke(cmd, { instance: inst.id, ...args });
    } catch (err) {
      fail(err);
    }
    await refresh();
    renderInst();
  };
  return h("section", { class: "opt" },
    h("div", { class: "opt-head" }, h("h3", {}, "Name and picture")),
    h("div", { class: "opt-look" },
      h("div", { class: "tile-cover" }, cover(inst)),
      h("div", { class: "opt-look-acts" },
        h("label", { class: "opt-note", for: "opt-name" }, "Name. Leave it empty to call it by its version."),
        h("form", { class: "opt-form", onsubmit: (ev) => { ev.preventDefault(); change("rename_instance", { name: name.value }); } }, name, h("button", { class: "btn", type: "submit" }, "Rename")),
        h("div", { class: "row" },
          h("button", { class: "btn", type: "button", onclick: async () => { const p = await pickPicture(); if (p) change("set_instance_picture", { data: p.data }); } }, icon("image"), inst.picture ? "Change picture" : "Use your own picture"),
          inst.picture ? h("button", { class: "btn", type: "button", onclick: () => change("set_instance_picture", { data: "" }) }, "Take it off") : null))));
}

async function renderOptions(box) {
  const inst = insInst();
  const [advice, sets, waiting] = await Promise.all([
    invoke("memory_advice", { instance: ins.id }).catch(() => null),
    invoke("list_sets", { instance: ins.id }).catch(() => []),
    invoke("waiting_list", { instance: ins.id }).catch(() => []),
  ]);
  if (ins.tab !== "options" || !inst || ins.id !== inst.id) return;
  const parts = [lookSection(inst)];

  // Memory: the instance's own amount, or the Settings one, with a suggestion from its mods.
  if (advice) {
    const own = advice.current > 0;
    const max = Math.min(32768, Math.max(2048, Math.floor(((advice.system || 8192) - 2048) / 512) * 512));
    const gb = (mb) => `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB`;
    const out = h("output", {}, gb(own ? advice.current : advice.default));
    const slider = h("input", {
      type: "range", min: "1024", max: String(max), step: "512", value: String(own ? advice.current : advice.default), disabled: !own, "aria-label": "Memory for this version",
      oninput: (ev) => {
        out.textContent = gb(Number(ev.target.value));
        use.disabled = Number(ev.target.value) === advice.recommended;
      },
      onchange: (ev) => invoke("set_instance_memory", { instance: ins.id, memoryMb: Number(ev.target.value) }).then(() => toast(`${inst.name} gets ${gb(Number(ev.target.value))}.`)).catch(fail),
    });
    const why = [`${advice.mods} mod${advice.mods === 1 ? "" : "s"}`, advice.shaders ? "shader packs" : "", advice.system ? `${Math.round(advice.system / 1024)} GB in this PC` : ""].filter(Boolean).join(", ");
    const use = h("button", { class: "btn-text", type: "button", disabled: own && advice.current === advice.recommended,
      onclick: async () => {
        try { await invoke("set_instance_memory", { instance: ins.id, memoryMb: advice.recommended }); toast(`${inst.name} gets ${gb(advice.recommended)}.`); } catch (err) { fail(err); }
        renderOptions(box);
      } }, "Use this");
    parts.push(h("section", { class: "opt" },
      h("div", { class: "opt-head" }, h("h3", {}, "Memory"),
        h("label", { class: "switch", title: "Its own amount" },
          h("input", { type: "checkbox", checked: own, "aria-label": "Give this version its own amount",
            onchange: async (ev) => {
              const mb = ev.target.checked ? advice.recommended : 0;
              try { await invoke("set_instance_memory", { instance: ins.id, memoryMb: mb }); } catch (err) { fail(err); }
              renderOptions(box);
            } }), h("span"))),
      h("p", { class: "opt-note" }, own ? "This version has its own amount." : `Uses the amount in Settings (${gb(advice.default)}). Switch on to give it its own.`),
      h("div", { class: "range" }, slider, out),
      h("div", { class: "opt-tip" },
        h("span", {}, `Suggested: ${gb(advice.recommended)}`, h("small", {}, ` for ${why}`)),
        use)));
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
  const nameInput = h("input", { id: "opt-set", placeholder: "PvP, Building, Recording...", maxlength: "32", "aria-label": "New set name" });
  parts.push(h("section", { class: "opt" },
    h("div", { class: "opt-head" }, h("h3", {}, "Mod sets")),
    h("p", { class: "opt-note" }, "Save the mods switched on now as a set, then switch between sets in one click: the set's mods go on and the rest go off. Nothing is deleted."),
    setRows.length ? h("div", { class: "ilist" }, ...setRows) : null,
    h("form", { class: "opt-form", onsubmit: (ev) => { ev.preventDefault(); const name = nameInput.value.trim(); nameInput.value = ""; if (name) saveSet(name, box); } },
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
  // A name you're in the middle of typing stays when something else on the tab changes.
  const typed = box.dataset.options === inst.id ? ["opt-name", "opt-set"].map((id) => $(`#${id}`, box)).filter((i) => i && (i.value !== i.defaultValue || i === document.activeElement))
    .map((i) => ({ id: i.id, value: i.value, at: i === document.activeElement ? [i.selectionStart, i.selectionEnd] : null })) : [];
  box.dataset.options = inst.id;
  box.replaceChildren(h("div", { class: "opts" }, ...parts));
  for (const t of typed) {
    const i = $(`#${t.id}`, box);
    i.value = t.value;
    if (t.at) {
      i.focus();
      i.setSelectionRange(...t.at);
    }
  }
}

async function saveSet(name, box) {
  const sets = await invoke("list_sets", { instance: ins.id }).catch(() => []);
  if (sets.some((s) => s.name === name.trim()) && !(await ask(`Replace ${name.trim()}?`, "There's a set with that name already. It's changed to the mods that are on now.", "Replace"))) return;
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
  const id = ins.id;
  ins.packUpdating = true;
  renderInst();
  try {
    const result = await invoke("pack_update", { instance: id });
    toast(`${result.instance.name} is on the newest version. Your mod settings from before are in its config-before-update folder.`, "good");
    if (result.skipped?.length) toast(`Couldn't download ${result.skipped.length} file${result.skipped.length === 1 ? "" : "s"} (the authors only allow CurseForge's own app).`);
    await refresh();
  } catch (err) {
    fail(err);
  }
  if (ins.id !== id) return;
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
    rows.length ? h("div", { class: "blist" }, ...rows) : h("p", { class: "opt-note" }, "No backups of this world yet. The launcher makes one on its own before mods change, for worlds you've played since. Worlds over 3 GB only when you press the button."),
    w.gone ? null : h("button", { class: "btn btn-line", disabled: !!ins.backingUp, onclick: () => backupNow(w, box) }, icon("history"), ins.backingUp ? "Backing up" : "Back up now"));
}

async function backupNow(w, box) {
  const id = ins.id;
  ins.backingUp = true;
  renderWorlds(box);
  try {
    const made = await invoke("backup_world", { instance: id, world: w.id });
    if (made.skipped) toast(`Backed up ${w.name}, but ${plural(made.skipped, "file")} couldn't be read and ${made.skipped === 1 ? "isn't" : "aren't"} in it. Close anything using the world and back it up again.`, "bad");
    else toast(`Backed up ${w.name}.`, "good");
  } catch (err) {
    fail(err);
  }
  if (ins.id !== id) return;
  ins.backingUp = false;
  renderWorlds(box);
}

async function restoreBackup(w, b, box) {
  if (!(await ask(`Restore ${w.name}?`, w.gone ? "The deleted world comes back as it was in this backup." : `The world goes back to how it was ${whenAgo(b.created)}. The world as it is now is backed up first, so you can undo this.`, "Restore"))) return;
  try {
    await invoke("restore_backup", { instance: ins.id, world: w.id, file: b.file });
    toast(`${w.name} is back to ${whenAgo(b.created)}.`, "good");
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

/** What a share code would have in it now: after a change, the old code isn't shown any more. */
const shareSig = () => ins.items.map((x) => `${x.kind}/${x.file}`).sort().join("|");

function shareCodeBox(box) {
  if (ins.shareCode && ins.shareCode.sig !== shareSig()) ins.shareCode = null;
  const made = ins.shareCode;
  return h("div", { class: "share-code" },
    h("h4", {}, "Or share a code"),
    h("p", { class: "lede" }, "Makes a 6-letter code your friend types under Versions, Bring one in. They get the same version, loader and the mods, resource packs and shaders Modrinth has. It works for 7 days."),
    made
      ? h("div", { class: "code-made" },
          h("span", { class: "code" }, `${made.code.slice(0, 3)} ${made.code.slice(3)}`),
          h("button", { class: "btn btn-line", onclick: () => navigator.clipboard.writeText(made.code).then(() => toast("Code copied."), () => toast("It couldn't be copied. Type it over instead.", "bad")) }, icon("copy"), "Copy"),
          made.leftOut?.length ? h("p", { class: "share-note" }, `Not in the code: ${made.leftOut.join(", ")}. Files Modrinth doesn't have can be shared with Export .mrpack.`) : null)
      : h("button", { class: "btn btn-line", disabled: !!ins.sharing, onclick: () => makeCode(box) }, icon("key"), ins.sharing ? "Making a code" : "Get a share code"));
}

async function makeCode(box) {
  const id = ins.id;
  ins.sharing = true;
  const sig = shareSig();
  renderShare(box);
  let made = null;
  try {
    made = await invoke("share_create", { instance: id });
  } catch (err) {
    fail(err);
  }
  if (ins.id !== id) return; // the code belongs to the version it was made from
  if (made) ins.shareCode = { ...made, sig };
  ins.sharing = false;
  if (ins.tab === "share") renderShare(box);
}

function openCodeDialog() {
  $("#code-input").value = "";
  $("#code-found").replaceChildren();
  $("#dlg-code").showModal();
}

let codeTurn = 0; // only the code typed last is answered

async function lookUpCode(ev) {
  ev.preventDefault();
  const turn = ++codeTurn;
  const code = $("#code-input").value.replace(/[^a-z0-9]/gi, "").toUpperCase();
  const out = $("#code-found");
  if (code.length !== 6) return out.replaceChildren(h("p", { class: "form-error" }, "A code has 6 letters and numbers."));
  out.replaceChildren(h("p", { class: "wait" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Looking it up"));
  try {
    const s = await invoke("share_lookup", { code });
    if (turn !== codeTurn) return;
    const loader = { fabric: "Fabric", quilt: "Quilt", forge: "Forge", neoforge: "NeoForge", vanilla: "Vanilla" }[s.loader] || s.loader;
    out.replaceChildren(
      h("div", { class: "code-preview" },
        h("strong", {}, s.name || "Shared version"),
        h("span", {}, `Minecraft ${s.version}, ${loader}, ${s.files} file${s.files === 1 ? "" : "s"} from Modrinth${s.from ? `, shared by ${s.from}` : ""}`)),
      h("button", { class: "btn btn-gold", onclick: () => joinCode(code) }, icon("plus"), "Add this version"));
  } catch (err) {
    if (turn === codeTurn) out.replaceChildren(h("p", { class: "form-error" }, String(err)));
  }
}

async function joinCode(code) {
  $("#dlg-code").close();
  toast("Setting up the shared version");
  try {
    const result = await invoke("share_import", { code });
    state.selected = result.instance.id;
    remember("selected", result.instance.id);
    await refresh();
    toast(`${result.instance.name} is ready. Press Play.`, "good");
  } catch (err) {
    fail(err);
    // The code is still there to try again.
    if (!document.querySelector("dialog[open]")) {
      openCodeDialog();
      $("#code-input").value = code;
    }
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
    if (state.view === "shots") $("#shots").replaceChildren(empty(`Your screenshots couldn't be read: ${err}`, "Try again", renderShots));
    return;
  }
  if (state.view !== "shots") return;
  const box = $("#shots");
  const names = [...new Map(shots.list.map((s) => [s.instance, s.instance_name])).entries()];
  if (shots.filter !== "all" && !names.some(([id]) => id === shots.filter)) shots.filter = "all";
  const shown = shots.list.filter((s) => shots.filter === "all" || s.instance === shots.filter);
  $("#shots-count").textContent = shots.list.length ? String(shots.list.length) : "";
  if (!shots.list.length) {
    return box.replaceChildren(empty("No screenshots yet. Press F2 in game and they show up here, from every version."));
  }
  const chips = names.length > 1
    ? h("div", { class: "ichips", role: "group", "aria-label": "Version" },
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
        h("button", { class: "tool", title: "Frame it to share", "aria-label": "Frame it to share", onclick: () => openFrame(s) }, icon("frame")),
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

// A frame to share a screenshot in: a dark strip under it with your name and pet on the left, the logo on the right.
// The picture itself is never covered. Saving makes a new file next to the screenshot.
const frame = { shot: null, picture: null, pet: null, petName: "", logo: null, ticket: 0, on: { name: true, pet: true, logo: true } };

async function openFrame(s) {
  const ticket = ++frame.ticket, err = $("#frame-error");
  frame.picture?.close();
  Object.assign(frame, { shot: s, picture: null, pet: null, petName: "" });
  err.hidden = true;
  drawFrame();
  $("#dlg-frame").showModal();
  try {
    const picture = await createImageBitmap(await (await fetch(shotUrl(s))).blob());
    if (ticket !== frame.ticket) return picture.close();
    frame.picture = picture;
    frame.logo ||= await loadImage("img/logo-white.svg").catch(() => null);
    await document.fonts.load('600 40px "AH Title"');
    drawFrame();
    // The pet you wear: the wardrobe knows it once it has loaded.
    const known = cos.loaded && cos.who === signedInAs();
    const [catalog, id] = await Promise.all([
      cos.catalog || fetch("cosmetics/catalog.json").then((r) => r.json()),
      known ? cos.saved?.pet : invoke("cosmetics_get").then((m) => m.look?.pet, () => null),
    ]);
    const pet = catalog.pet?.find((c) => c.id === id);
    const img = pet ? await loadImage(`cosmetics/thumb/pet-${id}.png`).catch(() => null) : null;
    if (ticket !== frame.ticket) return;
    frame.pet = img;
    frame.petName = img ? pet.name : "";
  } catch (e) {
    if (ticket !== frame.ticket) return;
    if (!frame.picture) {
      err.textContent = `That screenshot couldn't be opened (${e.message || e}).`;
      err.hidden = false;
    }
  }
  drawFrame();
}

function drawFrame() {
  const c = $("#frame-canvas"), g = c.getContext("2d"), pic = frame.picture;
  const name = state.accounts?.find((a) => a.selected)?.name || "";
  const has = { name: !!name, pet: !!frame.pet, logo: !!frame.logo };
  for (const b of $$("[data-frame]")) {
    const k = b.dataset.frame;
    b.disabled = !has[k];
    b.setAttribute("aria-pressed", String(has[k] && frame.on[k]));
    b.title = has[k] || !pic ? "" : k === "name" ? "Sign in to put your name on it" : k === "pet" ? "Wear a pet to put it on the frame" : "";
  }
  $("#frame-save").disabled = $("#frame-copy").disabled = !pic;
  if (!pic) {
    c.width = 1280;
    c.height = 720;
    g.fillStyle = "#c9c2b4";
    g.font = '500 28px "AH Sans", sans-serif';
    g.textAlign = "center";
    return g.fillText("Opening your screenshot", 640, 360);
  }
  // Everything is measured from the picture, so a 4K screenshot and a small window's look the same.
  const u = Math.max(360, Math.min(pic.width, pic.height * 16 / 9)) / 100, edge = Math.round(u * 1.2);
  const show = { name: has.name && frame.on.name, pet: has.pet && frame.on.pet, logo: has.logo && frame.on.logo };
  const strip = show.name || show.pet || show.logo ? Math.round(u * 9) : edge;
  c.width = pic.width + edge * 2;
  c.height = pic.height + edge + strip;
  g.fillStyle = "#0b0c12";
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  g.drawImage(pic, edge, edge);
  const mid = edge + pic.height + strip / 2, room = c.width - edge * 2;
  g.textBaseline = "middle";
  let right = c.width - edge - u;
  if (show.logo) {
    const size = u * 5;
    g.font = `600 ${u * 2.5}px "AH Title", sans-serif`;
    const word = "Anti Horizon", w = g.measureText(word).width, narrow = room < w + size + u * 34;
    g.fillStyle = "#f3efe6";
    g.textAlign = "right";
    if (!narrow) g.fillText(word, right, mid);
    right -= (narrow ? 0 : w + u) + size;
    g.drawImage(frame.logo, right, mid - size / 2, size, size);
  }
  let x = edge + u;
  if (show.pet) {
    const size = u * 7.6;
    g.drawImage(frame.pet, x, mid - size / 2, size, size);
    x += size + u;
  }
  g.textAlign = "left";
  const space = right - x - u * 2, two = show.name && show.pet;
  if (show.name) {
    g.fillStyle = "#f3efe6";
    g.font = `600 ${u * 3}px "AH Title", sans-serif`;
    g.fillText(name, x, two ? mid - u * 1.3 : mid, space);
  }
  if (show.pet) {
    g.fillStyle = "#c9c2b4";
    g.font = `400 ${u * 1.8}px "AH Sans", sans-serif`;
    g.fillText(two ? `with ${frame.petName}` : frame.petName, x, two ? mid + u * 1.9 : mid, space);
  }
}

async function shareFrame(save) {
  const btn = $(save ? "#frame-save" : "#frame-copy"), err = $("#frame-error"), c = $("#frame-canvas"), s = frame.shot;
  btn.disabled = true;
  err.hidden = true;
  try {
    if (save) {
      const src = c.toDataURL("image/jpeg", 0.93);
      const file = await invoke("save_framed_screenshot", { instance: s.instance, file: s.file, data: src.slice(src.indexOf(",") + 1) });
      $("#dlg-frame").close();
      toast(`Saved as ${file}`, "good");
      renderShots();
    } else {
      const png = await new Promise((done) => c.toBlob(done, "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast("Copied. Paste it into Discord or anywhere.");
    }
  } catch (e) {
    err.textContent = `That didn't work (${e.message || e}).`;
    err.hidden = false;
  }
  btn.disabled = false;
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
  const top = state.allStorage ? u.instances : u.instances.slice(0, 8);
  const most = Math.max(1, ...top.map((i) => i.total), shared);
  const bar = (n) => h("span", { class: "sbar" }, h("i", { style: `width:${Math.max(1, Math.round((n / most) * 100))}%` }));
  const detail = (i) => [["mods", i.mods], ["worlds", i.worlds], ["backups", i.backups], ["screenshots", i.screenshots], ["logs", i.logs]]
    .filter(([, n]) => n > 1048576).map(([k, n]) => `${k} ${size(n)}`).join(", ");
  const clean = (what, label, n, note) => h("div", { class: "setting" },
    h("div", {}, h("span", { class: "label" }, `${label}: ${size(n)}`), h("p", {}, note)),
    h("button", { class: "btn btn-line", disabled: n === 0, onclick: async () => {
      try {
        const { freed, left } = await invoke("storage_clean", { what });
        if (freed || !left) toast(`Freed ${size(freed)}. It's in the ${BIN}.`, "good");
        if (left) toast(`${left} ${left === 1 ? "item" : "items"} couldn't be cleared. Something may still be using ${left === 1 ? "it" : "them"}.`, "bad");
      } catch (err) {
        fail(err);
      }
      renderStorage();
    } }, icon("trash"), "Clear"));
  box.replaceChildren(
    h("div", { class: "sused" },
      ...top.map((i) => h("div", { class: "srow" }, h("span", { class: "sname" }, i.name), bar(i.total), h("span", { class: "ssize" }, size(i.total)),
        h("span", { class: "sdetail" }, detail(i)))),
      top.length < u.instances.length ? h("button", { class: "btn-text", type: "button", onclick: () => { state.allStorage = true; renderStorage(); } }, `Show all ${u.instances.length} versions`) : null,
      h("div", { class: "srow" }, h("span", { class: "sname" }, "Shared game files"), bar(shared), h("span", { class: "ssize" }, size(shared)),
        h("span", { class: "sdetail" }, `versions ${size(u.versions)}, libraries ${size(u.libraries)}, sounds and textures ${size(u.assets)}, Java ${size(u.java)}`))),
    clean("logs", "Old logs and crash reports", u.logs, "Every version's logs except the newest one. Crash reports go too."),
    clean("cache", "Download cache", u.cache, "Modpack downloads and lists the launcher fetches again when it needs them."),
    clean("versions", `Game files you don't use any more${u.unused.length ? ` (${u.unused.length})` : ""}`, u.unusedSize, u.unused.length ? u.unused.slice(0, 6).join(", ") + (u.unused.length > 6 ? "..." : "") : u.unusedSize ? "Sounds, textures and Java from versions you had before." : "Everything here is in use."));
}

init();
