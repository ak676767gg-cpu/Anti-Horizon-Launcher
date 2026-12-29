// Anti-Horizon Launcher: one game's console in a window of its own. The launcher opens it (console_window in
// console.rs) with the instance id set before this runs; lines arrive as the same "game-log" events the main window gets.
"use strict";

// The main window keeps the theme in localStorage, which this window shares, so its accents match, also after a change.
function matchTheme() {
  try {
    const theme = localStorage.getItem("ah.theme");
    document.documentElement.dataset.theme = ["christmas", "newyear"].includes(theme) ? theme : "";
  } catch {
    // Without storage the console keeps the usual gold.
  }
}
matchTheme();
addEventListener("storage", matchTheme);

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const ID = window.__AH_CONSOLE__;
const KEEP_LINES = 5000;
const view = { filter: "all", query: "", lines: [], inst: null, busy: null };

const $ = (sel) => document.querySelector(sel);

// Built from text nodes, never innerHTML: a game's output can hold anything.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === "class") el.className = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

function toast(message, tone) {
  const box = $("#toasts");
  if (box.showPopover && !box.matches(":popover-open")) box.showPopover();
  const el = h("div", { class: tone ? `toast ${tone}` : "toast", role: tone === "bad" ? "alert" : "status" }, h("span", {}, message));
  box.append(el);
  const life = tone === "bad" ? 7000 : 4200;
  setTimeout(() => el.classList.add("out"), life);
  setTimeout(() => el.remove(), life + 400);
}

function levelOf(line) {
  if (/\/(ERROR|FATAL)\]|^\s+at |^Caused by:|^[\w.$]+(Exception|Error)\b|BUILD FAILED|^FAILURE:|^> Task .*FAILED/.test(line)) return "error";
  if (/\/WARN\]|^warning:/i.test(line)) return "warn";
  if (/^\[[\d:]+\] \[Launcher\] /.test(line)) return "launcher";
  if (/^> Task |^> Configure|^BUILD SUCCESSFUL|actionable task/.test(line)) return "quiet";
  return "";
}

function shows(line) {
  const level = levelOf(line);
  if (view.filter === "error" && level !== "error") return false;
  if (view.filter === "warn" && level !== "error" && level !== "warn") return false;
  return !view.query || line.toLowerCase().includes(view.query);
}

function lineEl(line) {
  const level = levelOf(line);
  return h("div", level ? { class: `ln-${level}` } : {}, line);
}

function head() {
  const inst = view.inst;
  $("#console-of").textContent = inst ? inst.name : "";
  const el = $("#console-state");
  const busy = view.busy;
  el.className = inst?.running ? "live" : busy ? "live live-gold" : "live live-off";
  el.replaceChildren(...(inst?.running || busy ? [h("span", { class: "dot" })] : []), inst?.running ? "Running" : busy ? busy : "Not running");
}

function render() {
  const box = $("#console-lines");
  const lines = view.lines.filter(shows);
  if (!lines.length) {
    box.replaceChildren(h("div", { class: "console-empty" }, view.lines.length ? "Nothing matches." : "Nothing yet. Press Play and the game's output shows up here as it happens."));
  } else {
    box.replaceChildren(...lines.map(lineEl));
  }
  box.scrollTop = box.scrollHeight;
  $("#console-latest").hidden = true;
}

async function instance() {
  try {
    view.inst = (await invoke("list_instances")).find((i) => i.id === ID) || null;
  } catch {
    // The header just shows less; the lines still come.
  }
  head();
}

function wire() {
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
    for (const x of document.querySelectorAll("#console-filter button")) x.setAttribute("aria-pressed", String(x === b));
    view.filter = b.dataset.f;
    render();
  });
  let timer;
  $("#console-search").addEventListener("input", (ev) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      view.query = ev.target.value.trim().toLowerCase();
      render();
    }, 120);
  });
  $("#console-copy").addEventListener("click", async () => {
    const lines = view.lines.filter(shows);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast(`Copied ${lines.length.toLocaleString()} ${lines.length === 1 ? "line" : "lines"}.`);
    } catch (err) {
      toast(String(err), "bad");
    }
  });
  $("#console-folder").addEventListener("click", () => invoke("open_instance_folder", { id: ID, sub: "logs" }).catch((err) => toast(String(err), "bad")));
}

async function start() {
  wire();
  if (!ID) {
    $("#console-lines").replaceChildren(h("div", { class: "console-empty" }, "This window lost track of which game it shows. Close it and open the console again."));
    return;
  }
  // Listen first, then fetch, so nothing printed in between is lost; a line already in the fetched copy isn't added twice.
  const early = [];
  let ready = false;
  await listen("game-log", ({ payload }) => {
    if (payload.id !== ID) return;
    if (!ready) return early.push(payload);
    take(payload);
  });
  await listen("game", ({ payload }) => {
    if (payload.id === ID) instance();
  });
  await listen("progress", ({ payload }) => {
    if (payload.id !== ID) return;
    view.busy = ["Ready", "Stopped", "Playing"].includes(payload.stage) ? null : payload.stage;
    head();
  });
  try {
    view.lines = await invoke("get_game_log", { id: ID });
  } catch {
    view.lines = [];
  }
  ready = true;
  // The copy holds every batch up to some point (the launcher stores a batch before sending it), so it ends with the
  // last batch it holds. Only the batches after that one are new.
  const ends = (p) => p.reset ? !view.lines.length : p.lines.length <= view.lines.length && p.lines.every((l, i) => view.lines[view.lines.length - p.lines.length + i] === l);
  let held = 0;
  for (let j = early.length; j > 0; j--) if (ends(early[j - 1])) { held = j; break; }
  for (const p of early.slice(held)) {
    if (p.reset) view.lines = [];
    else view.lines.push(...p.lines);
  }
  if (view.lines.length > KEEP_LINES) view.lines.splice(0, view.lines.length - KEEP_LINES);
  render();
  instance();
}

function take(payload) {
  if (payload.reset) {
    view.lines = [];
    return render();
  }
  view.lines.push(...payload.lines);
  if (view.lines.length > KEEP_LINES) view.lines.splice(0, view.lines.length - KEEP_LINES);
  const box = $("#console-lines");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const fresh = payload.lines.filter(shows);
  if (!fresh.length) return;
  box.querySelector(".console-empty")?.remove();
  box.append(...fresh.map(lineEl));
  while (box.childElementCount > KEEP_LINES) box.firstElementChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
  else $("#console-latest").hidden = false;
}

start();
