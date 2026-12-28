// Performance tab for ComfyUI's bottom panel. Mounted by performance_dashboard.js, data from dashboard.py.
import { api } from "../../scripts/api.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const POLL_LIVE_MS = 1000;
const POLL_IDLE_MS = 2500;
const TOP_ROWS = 10;
const HISTORY_RUNS = 30;
const MODEL_ROWS = 8;
const DRAG_THRESHOLD = 5;     // pixels before a press on the timeline becomes a selection
const MIN_ZOOM = 0.01;        // seconds
const AGENT_REQUEST = "Find out what makes this ComfyUI workflow slow or uses a lot of memory, and suggest changes. These are the measurements of one run:";
const HIDDEN_CHARTS_KEY = "performance-report.hidden-charts";

// Kept between mounts so closing and reopening the panel keeps the selection
const state = {
  runs: [],              // run summaries, newest first
  live: [],              // the running workflows, newest first
  lastRun: null,         // id of the run that finished last, which can have started before runs[0]
  selected: null,        // run id
  details: new Map(),    // run id -> full run
  sort: { key: "order", dir: 1 },
  highlight: null,       // node id highlighted across the charts and the table
  pointer: null,         // last pointer position over the timeline, kept across live re-renders
  zoom: null,            // { run, from, to } in seconds, the part of a run the timeline shows
  drag: null,            // where a drag over the timeline started, live re-renders wait for its end
  moment: null,          // { run, index } of the sample the sector maps show, null for the latest one
  scrubbing: false,      // the slider of the sector maps is held, live re-renders wait for its release
  hidden: new Set(JSON.parse(localStorage.getItem(HIDDEN_CHARTS_KEY) ?? "[]")), // charts turned off in the timeline
};
let clipCount = 0;       // keeps the ids of the timeline's clip paths unique

let view = null;         // DOM of the mounted tab

// ---------------------------------------------------------------- helpers

function setProps(el, props) {
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "style") Object.assign(el.style, value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else el.setAttribute(key, value === true ? "" : value);
  }
}

// Strings become text nodes, so workflow content never turns into markup
function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  setProps(el, props);
  return append(el, children);
}

function s(tag, props = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  setProps(el, props);
  return append(el, children);
}

const ICONS = {
  success: ["circle", "M9 12l2 2 4-4"],
  error: ["circle", "M15 9l-6 6", "M9 9l6 6"],
  interrupted: ["circle", "M10 15V9", "M14 15V9"],
  running: ["M21 12a9 9 0 1 1-6.219-8.56"],
  history: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5", "M12 7v5l4 2"],
  down: ["M12 5v14", "M19 12l-7 7-7-7"],
  up: ["M12 19V5", "M5 12l7-7 7 7"],
  chevronUp: ["M18 15l-6-6-6 6"],
  chevronDown: ["M6 9l6 6 6-6"],
};

function icon(name, size = 16, cls = "") {
  return s("svg", { class: `pr-icon ${cls}`, width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    ICONS[name].map((d) => (d === "circle" ? s("circle", { cx: 12, cy: 12, r: 10 }) : s("path", { d }))));
}

const STATUS = {
  success: "Completed",
  error: "Failed",
  interrupted: "Interrupted",
  running: "Running",
};

function statusIcon(status, size = 16) {
  return icon(status in STATUS ? status : "error", size, `pr-status-${status}${status === "running" ? " pr-spin" : ""}`);
}

const measureContext = document.createElement("canvas").getContext("2d");
let fontFamily = "sans-serif"; // read from the panel on every render

function textWidth(text, size = 11) {
  measureContext.font = `${size}px ${fontFamily}`;
  return measureContext.measureText(text).width;
}

// Longest prefix of text (with an ellipsis) that fits into width, or null when not even a few characters fit
function fitText(text, width, size = 11) {
  if (textWidth(text, size) <= width) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (textWidth(text.slice(0, mid) + "…", size) <= width) low = mid;
    else high = mid - 1;
  }
  return low >= 3 ? text.slice(0, low) + "…" : null;
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
// Area below a series over the time of its samples, skipping missing values
function integrate(times, values) {
  let total = 0;
  for (let i = 1; i < times.length; i++) {
    if (values[i] != null && values[i - 1] != null) total += ((values[i] + values[i - 1]) / 2) * (times[i] - times[i - 1]);
  }
  return total;
}

function average(times, values) {
  const span = times.at(-1) - times[0];
  return span > 0 ? integrate(times, values) / span : values[0];
}

const maxOf = (values) => values.reduce((max, value) => (value != null && value > max ? value : max), 0);

// ---------------------------------------------------------------- formatting

function fmtDuration(seconds) {
  if (seconds == null) return "–";
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 10) return `${seconds.toFixed(2)} s`;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const total = Math.round(seconds);
  if (total < 3600) return `${Math.floor(total / 60)} m ${String(total % 60).padStart(2, "0")} s`;
  return `${Math.floor(total / 3600)} h ${String(Math.floor((total % 3600) / 60)).padStart(2, "0")} m`;
}

function fmtOffset(seconds) {
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(seconds - minutes * 60).toFixed(1).padStart(4, "0")}`;
}

function fmtAxisTime(seconds, step) {
  if (seconds === 0) return "0";
  if (step < 60) return `${+seconds.toFixed(step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
}

function fmtGB(value) {
  if (value == null) return "–";
  return `${value.toFixed(value >= 10 ? 1 : 2)} GB`;
}

function fmtDeltaGB(value) {
  if (value == null) return "–";
  if (Math.abs(value) < 0.005) return "0";
  return `${value > 0 ? "+" : "−"}${Math.abs(value).toFixed(2)} GB`;
}

function fmtEnergy(wattHours) {
  return `${wattHours.toFixed(wattHours < 0.1 ? 3 : wattHours < 10 ? 2 : 1)} Wh`;
}

function fmtRate(value) {
  return value >= 1000 ? `${(value / 1024).toFixed(1)} GB/s` : `${value.toFixed(value < 10 ? 1 : 0)} MB/s`;
}

// Disk reads of a single node are often far below a GB
function fmtDiskGB(value) {
  if (value == null) return "–";
  if (value < 0.0005) return "0";
  return value < 1 ? `${Math.round(value * 1024)} MB` : fmtGB(value);
}

const fmtPercent = (fraction) => `${Math.round(fraction * 100)}%`;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function fmtClock(timestamp) {
  return new Date(timestamp * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDay(timestamp) {
  const date = new Date(timestamp * 1000);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: date.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}

function niceTicks(max, count) {
  const raw = Math.max(max, 1e-9) / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * power).find((candidate) => candidate >= raw);
  const ticks = [];
  for (let value = 0; value < max + step * 0.999; value += step) ticks.push(+value.toFixed(10));
  return ticks;
}

function timeStep(duration, count = 7) {
  return [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find((step) => duration / step <= count) ?? 14400;
}

function luminance(color) {
  measureContext.fillStyle = "#000";
  measureContext.fillStyle = color;
  const hex = measureContext.fillStyle;
  if (!hex.startsWith("#")) return 0;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// ---------------------------------------------------------------- data

async function getJSON(route) {
  const response = await api.fetchApi(route, { cache: "no-store" });
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

async function loadRuns() {
  state.runs = (await getJSON("/performance-report/runs")).runs;
}

async function ensureDetails(id) {
  if (!state.details.has(id)) state.details.set(id, await getJSON(`/performance-report/runs/${encodeURIComponent(id)}`));
}

function selectedRun() {
  return state.live.find((run) => run.id === state.selected) ?? state.details.get(state.selected) ?? null;
}

function isLive(id) {
  return state.live.some((run) => run.id === id);
}

function following() {
  return state.selected == null || isLive(state.selected) || state.selected === state.lastRun || state.selected === state.runs[0]?.id;
}

async function select(id) {
  state.selected = id;
  state.pointer = null;
  renderSidebar();
  if (id && !isLive(id) && !state.details.has(id)) {
    view.main.classList.add("pr-loading");
    try {
      await ensureDetails(id);
    } finally {
      view?.main.classList.remove("pr-loading");
    }
  }
  if (view && state.selected === id) renderMain();
}

async function poll() {
  const current = view;
  try {
    const wasFollowing = following();
    const previous = state.live;
    const { runs, last_run: lastRun } = await getJSON("/performance-report/live");
    state.live = runs;

    const finished = lastRun != null && lastRun !== state.lastRun;
    if (finished) {
      await loadRuns();
      state.lastRun = lastRun;
    }
    const started = runs.find((run) => !previous.some((other) => other.id === run.id));
    // A run that is still going stays selected when another one starts or finishes next to it
    if (wasFollowing && !isLive(state.selected)) {
      if (started) state.selected = started.id;
      else if (finished) state.selected = lastRun;
      else if (!state.runs.some((run) => run.id === state.selected)) state.selected = state.runs[0]?.id ?? null;
      if (state.selected && !isLive(state.selected)) await ensureDetails(state.selected).catch(() => {});
    }

    if (view === current) {
      renderSidebar();
      if (isLive(state.selected) || finished || started || previous.length) renderMain();
    }
  } catch (error) {
    console.warn("[ExecutionTimeReporter] Dashboard update failed", error);
  }
  if (view === current) current.timer = setTimeout(poll, state.live.length ? POLL_LIVE_MS : POLL_IDLE_MS);
}

// ---------------------------------------------------------------- tooltip and highlight

function showTooltip(x, y, content) {
  const tooltip = view.tooltip;
  tooltip.replaceChildren();
  append(tooltip, content);
  tooltip.hidden = false;
  const box = tooltip.getBoundingClientRect();
  const left = x + 16 + box.width > innerWidth - 8 ? x - 16 - box.width : x + 16;
  const top = Math.min(Math.max(8, y - box.height / 2), innerHeight - box.height - 8);
  tooltip.style.left = `${Math.max(8, left)}px`;
  tooltip.style.top = `${top}px`;
}

function showTooltipAt(element, content) {
  const box = element.getBoundingClientRect();
  showTooltip(box.right - 24, box.top + box.height / 2, content);
}

function hideTooltip() {
  if (view) view.tooltip.hidden = true;
}

function tooltipRow(value, label, color) {
  return h("div", { class: "pr-tooltip-row" },
    color && h("span", { class: "pr-tooltip-key", style: { background: color } }),
    h("span", { class: "pr-tooltip-value" }, value),
    h("span", { class: "pr-tooltip-label" }, label));
}

function nodeTooltip(node, nodeTime) {
  return [
    h("div", { class: "pr-tooltip-title" }, node.title),
    h("div", { class: "pr-tooltip-head" }, `${node.class_type} · node ${node.id}`),
    tooltipRow(fmtDuration(node.duration), `${fmtPercent(node.duration / nodeTime)} of node time`),
    tooltipRow(fmtOffset(node.start), "started"),
    node.vram_peak_gb != null && tooltipRow(fmtGB(node.vram_peak_gb), "peak VRAM held by PyTorch"),
    node.disk_read_gb >= 0.01 && tooltipRow(fmtDiskGB(node.disk_read_gb), "read from disk"),
  ];
}

function setHighlight(id) {
  state.highlight = id;
  for (const el of view.root.querySelectorAll(".pr-hl")) el.classList.remove("pr-hl");
  if (id != null) for (const el of view.root.querySelectorAll(`[data-node="${CSS.escape(id)}"]`)) el.classList.add("pr-hl");
}

function highlightHandlers(id, content) {
  return {
    onpointerenter: (event) => { setHighlight(id); showTooltip(event.clientX, event.clientY, content()); },
    onpointermove: (event) => showTooltip(event.clientX, event.clientY, content()),
    onpointerleave: () => { setHighlight(null); hideTooltip(); },
    onfocus: (event) => { setHighlight(id); showTooltipAt(event.currentTarget, content()); },
    onblur: () => { setHighlight(null); hideTooltip(); },
  };
}

// ---------------------------------------------------------------- run list

function renderSidebar() {
  const items = [];
  if (state.live.length) items.push(h("div", { class: "pr-run-group" }, "Now"));
  for (const run of state.live) {
    const node = run.current_node;
    const step = node?.progress && node.progress.max > 1 ? ` · ${Math.round(node.progress.value)}/${Math.round(node.progress.max)}` : "";
    items.push(h("button", { class: `pr-run-item${state.selected === run.id ? " pr-selected" : ""}`, title: run.label, onclick: () => select(run.id) },
      statusIcon("running"),
      h("div", { class: "pr-run-item-body" },
        h("div", { class: "pr-run-item-row" }, h("span", { class: "pr-run-item-time" }, "Running"), h("span", { class: "pr-run-item-duration" }, fmtDuration(run.duration))),
        h("div", { class: "pr-run-item-meta" }, [node ? `${node.title}${step}` : `${plural(run.nodes.length, "node")} done`, run.label].filter(Boolean).join(" · ")))));
  }
  let day = null;
  for (const run of state.runs) {
    const runDay = fmtDay(run.started_at);
    if (runDay !== day) {
      items.push(h("div", { class: "pr-run-group" }, runDay));
      day = runDay;
    }
    items.push(h("button", { class: `pr-run-item${state.selected === run.id ? " pr-selected" : ""}`, title: STATUS[run.status] ?? run.status, onclick: () => select(run.id) },
      statusIcon(run.status),
      h("div", { class: "pr-run-item-body" },
        h("div", { class: "pr-run-item-row" }, h("span", { class: "pr-run-item-time" }, fmtClock(run.started_at)), h("span", { class: "pr-run-item-duration" }, fmtDuration(run.duration))),
        h("div", { class: "pr-run-item-meta", title: run.label }, [plural(run.nodes_executed, "node"), run.label].filter(Boolean).join(" · ")))));
  }
  if (!items.length) items.push(h("div", { class: "pr-run-empty" }, "No runs yet"));
  view.runList.replaceChildren(...items);
  view.runCount.textContent = state.runs.length ? String(state.runs.length) : "";
}

// ---------------------------------------------------------------- selected run

function renderMain() {
  // Nothing to lay out while the panel is closed or another tab is in front
  if (!view || !view.main.clientWidth || state.drag != null || state.scrubbing) return;
  const css = getComputedStyle(view.root);
  fontFamily = css.fontFamily;
  const light = luminance(css.getPropertyValue("--pr-surface").trim()) > 0.5;
  view.root.classList.toggle("pr-light", light);
  view.tooltip.classList.toggle("pr-light", light);
  hideTooltip();

  const run = selectedRun();
  if (!run) {
    view.main.replaceChildren(h("div", { class: "pr-empty" },
      icon("history", 28),
      h("div", { class: "pr-empty-title" }, state.runs.length ? "Pick a run" : "No runs yet"),
      h("div", {}, state.runs.length ? "Select a run on the left to see where its time and memory went." : "Queue a workflow and its timings and memory use show up here.")));
    return;
  }

  const width = view.main.clientWidth - 32 - 32;
  const nodeTime = sum(run.nodes.map((node) => node.duration)) || 1e-9;
  const previous = state.runs.find((other) => other.workflow_hash === run.workflow_hash && other.status === "success" && other.started_at < run.started_at);
  const { element: timelineElement, chart: timelineChart } = timelineCard(run, width);

  const scrollTop = view.main.scrollTop;
  view.main.replaceChildren(h("div", { class: "pr-run" },
    runHeader(run),
    kpis(run, previous, nodeTime),
    timelineElement,
    sectorCard(run),
    h("div", { class: "pr-grid-2" },
      card("Slowest nodes", `${plural(run.nodes.length, "node")} ran`, rankedBars(nodeRows(run), nodeTime)),
      card("Time by node type", "Summed over all nodes of a type", rankedBars(typeRows(run), nodeTime))),
    historyCard(run, width),
    card("All nodes", "Click a column to sort", nodeTable(run, nodeTime))));

  // The maps need their width, which is known once they are in the page
  const lastSample = run.samples.t.length - 1;
  showSectors(run, state.moment?.run === run.id ? Math.min(state.moment.index, lastSample) : lastSample);
  view.main.scrollTop = scrollTop;
  if (state.highlight != null) setHighlight(state.highlight);
  if (state.pointer) timelineChart.updatePointer(state.pointer.x, state.pointer.y);
}

function card(title, subtitle, ...content) {
  return h("section", { class: "pr-card" },
    h("div", { class: "pr-card-header" }, h("h2", { class: "pr-card-title" }, title), subtitle && h("span", { class: "pr-card-sub" }, subtitle)),
    content);
}

// ComfyUI has no extension API for its agent. This is the store behind the agent panel, null without a usable agent.
function agentPanel() {
  const panel = document.getElementById("vue-app")?.__vue_app__?.config.globalProperties.$pinia?._s.get("agentPanel");
  return panel?.enabled && "pendingCloudHandoff" in panel ? panel : null;
}

// Puts the numbers of a run into the agent's message box, where the user can still change them before sending
async function askAgent(run, button) {
  const response = await api.fetchApi(`/performance-report/runs/${encodeURIComponent(run.id)}/summary`, { cache: "no-store" });
  if (!response.ok) {
    button.textContent = "No data for this run";
    return;
  }
  const text = `${AGENT_REQUEST}\n\n${await response.text()}`;
  const panel = agentPanel();
  // Before the user agreed to the agent's terms only ComfyUI's own button may open it
  if (panel && (panel.isVisible || panel.consentAccepted)) {
    panel.view = { screen: "chat" };
    if (!panel.isVisible) panel.open();
    panel.pendingCloudHandoff = text;
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = panel ? "Copied, open the agent and paste it" : "Copied";
  } catch {
    button.textContent = "The browser blocked copying";
  }
}

function agentButton(run) {
  const title = agentPanel() ? "Put the numbers of this run into Comfy Agent's message box" : "Copy the numbers of this run as text for an AI assistant";
  return h("button", { class: "pr-toggle pr-agent", title, onclick: (event) => askAgent(run, event.currentTarget) }, agentPanel() ? "Ask agent" : "Copy for AI");
}

function runHeader(run) {
  return h("div", { class: "pr-run-header" },
    h("h1", { class: "pr-run-title" }, run.status === "running" ? "Running now" : `Run at ${fmtClock(run.started_at)}`),
    h("span", { class: "pr-run-day" }, fmtDay(run.started_at)),
    h("span", { class: "pr-chip" }, statusIcon(run.status, 14), STATUS[run.status] ?? run.status),
    run.label && h("span", { class: "pr-chip", title: "First model the workflow loads" }, run.label),
    run.status !== "running" && agentButton(run),
    h("span", { class: "pr-run-system" }, [run.gpu_name, run.comfyui_version && `ComfyUI ${run.comfyui_version}`, run.dynamic_vram && "Dynamic VRAM"].filter(Boolean).join(" · ")));
}

function kpi(label, value, sub, extra) {
  return h("div", { class: "pr-kpi" },
    h("div", { class: "pr-kpi-label" }, label),
    h("div", { class: "pr-kpi-value" }, value),
    extra,
    sub && h("div", { class: "pr-kpi-sub" }, sub));
}

function meter(fraction, warn = true) {
  return h("div", { class: `pr-meter${warn && fraction >= 0.95 ? " pr-warning" : ""}`, role: "meter", "aria-valuenow": Math.round(fraction * 100), "aria-valuemin": 0, "aria-valuemax": 100 },
    h("div", { class: "pr-meter-fill", style: { width: `${Math.min(fraction, 1) * 100}%` } }));
}

function kpis(run, previous, nodeTime) {
  const live = run.status === "running";
  const slowest = run.nodes.reduce((best, node) => (!best || node.duration > best.duration ? node : best), null);
  const peakVram = maxOf(run.samples.vram_used);
  const peakRam = maxOf(run.samples.ram);
  const hasVram = run.vram_total_gb != null;

  let totalSub = h("span", {}, "First run of this workflow");
  if (live) {
    const node = run.current_node;
    totalSub = h("span", {}, node ? `Now: ${node.title}` : "Waiting for the next node");
  } else if (run.status !== "success") {
    totalSub = h("span", {}, "Stopped before the end");
  } else if (previous) {
    const change = (run.duration - previous.duration) / previous.duration;
    if (Math.abs(change) < 0.005) totalSub = h("span", {}, "Same as the last run");
    else {
      const better = change < 0;
      totalSub = [icon(better ? "down" : "up", 14, better ? "pr-delta-better" : "pr-delta-worse"),
        h("span", { class: better ? "pr-delta-better" : "pr-delta-worse", title: `The last run took ${fmtDuration(previous.duration)}` }, `${fmtPercent(Math.abs(change))} ${better ? "faster" : "slower"} than last run`)];
    }
  }

  const { t, gpu, gpu_temp: temperature, gpu_power: power, disk_read: read, disk_write: written } = run.samples;
  const watts = hasData(power) && average(t, power);
  const progress = run.current_node?.progress;
  return h("div", { class: "pr-kpis" },
    kpi(live ? "Elapsed" : "Total time", fmtDuration(run.duration), totalSub, live && progress && progress.max > 1 && meter(progress.value / progress.max)),
    kpi("Slowest node", slowest ? fmtDuration(slowest.duration) : "–", slowest && h("span", { title: slowest.title }, `${slowest.title} · ${fmtPercent(slowest.duration / nodeTime)}`)),
    kpi("Peak VRAM", hasVram ? fmtGB(peakVram) : "–", hasVram ? `of ${fmtGB(run.vram_total_gb)} on the GPU` : "No CUDA GPU found", hasVram && meter(peakVram / run.vram_total_gb)),
    kpi("Peak RAM", fmtGB(peakRam), `ComfyUI process, of ${fmtGB(run.ram_total_gb)}`, meter(peakRam / run.ram_total_gb)),
    hasData(gpu) && kpi("Average GPU load", fmtPercent(average(t, gpu) / 100), hasData(temperature) && `Up to ${Math.round(maxOf(temperature))} °C`, meter(average(t, gpu) / 100, false)),
    hasData(power) && kpi("GPU energy", fmtEnergy(integrate(t, power) / 3600), `${Math.round(watts)} W on average, up to ${Math.round(maxOf(power))} W`),
    hasData(read) && kpi("Read from disk", fmtDiskGB(integrate(t, read) / 1024), `${fmtDiskGB(integrate(t, written) / 1024)} written, all programs`),
    kpi("Nodes run", `${run.nodes.length} of ${run.node_total}`, nodesSub(run)));
}

function nodesSub(run) {
  const missing = run.node_total - run.nodes.length;
  if (run.status === "running") return `${plural(missing, "node")} to go or cached`;
  if (run.status !== "success") return `${plural(missing, "node")} not run`;
  return missing ? `${plural(missing, "node")} cached or skipped` : "Nothing came from the cache";
}

// ---------------------------------------------------------------- timeline

// Line through the readings, with gaps where a value is missing
function seriesPath(points, x, y) {
  let path = "";
  let open = false;
  for (const [t, value] of points) {
    if (value == null) {
      open = false;
      continue;
    }
    path += `${open ? "L" : "M"}${x(t).toFixed(1)},${y(value).toFixed(1)}`;
    open = true;
  }
  return path;
}

// Filled band between two lines over the same times
function bandPath(lower, upper, x, y) {
  const point = ([t, value]) => `${x(t).toFixed(1)},${y(value).toFixed(1)}`;
  return `M${upper.map(point).join("L")}L${[...lower].reverse().map(point).join("L")}Z`;
}

function legend(items, right, y) {
  const group = s("g", {});
  let x = right;
  for (const item of [...items].reverse()) {
    if (item.note) {
      x -= textWidth(item.note);
      group.append(s("text", { class: "pr-note", x, y: y + 4 }, item.note));
    } else {
      x -= textWidth(item.label);
      group.append(s("text", { class: "pr-legend-label", x, y: y + 4 }, item.label));
      x -= 22;
      group.append(s("line", { x1: x, x2: x + 16, y1: y, y2: y, stroke: item.color, "stroke-width": 2, "stroke-linecap": "round" }));
    }
    x -= 16;
  }
  return group;
}

function nearestIndex(times, t) {
  let low = 0, high = times.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (times[mid] < t) low = mid + 1;
    else high = mid;
  }
  return low > 0 && t - times[low - 1] < times[low] - t ? low - 1 : low;
}

// Runs saved by older versions miss some of the series
const hasData = (values) => Boolean(values?.some((value) => value != null));

function modelLabel(model) {
  return model.file ? `${model.file} · ${model.class_name}` : model.class_name;
}

// Models that were used during the run, the biggest first
function loadedModels(run) {
  return (run.models ?? []).filter((model) => maxOf(model.loaded) > 0 || maxOf(model.ram ?? []) > 0).sort((a, b) => b.size_gb - a.size_gb).slice(0, MODEL_ROWS);
}

// The part of a model that isn't in VRAM at a sample, 0 while the model isn't loaded at all
function offloadedGB(model, index) {
  return model.loaded[index] > 0 || model.ram?.[index] > 0 ? Math.max(model.size_gb - model.loaded[index], 0) : 0;
}

// Sectors of a model at a sample as [state, count, state, count, ...], they are only saved when they change
function sectorsAt(model, index) {
  return model.sectors?.findLast(([changed]) => changed <= index)?.[1] ?? [];
}

// The charts below the node lane that this run has data for. Series of a stacked chart are drawn on top of each other.
function chartsOf(run) {
  const { samples } = run;
  const css = getComputedStyle(view.root);
  const color = (name) => css.getPropertyValue(`--pr-series-${name}`).trim();
  const each = (fn) => samples.t.map((_, i) => fn(i));
  const watt = (value) => `${Math.round(value)} W`;
  const degrees = (value) => `${Math.round(value)} °C`;
  const percent = (value) => `${Math.round(value)}%`;
  const charts = [];

  if (hasData(samples.vram_process)) {
    const models = each((i) => Math.min(sum((run.models ?? []).map((model) => model.loaded[i] ?? 0)), samples.vram_process[i]));
    charts.push({ key: "vram", title: "VRAM", unit: "GB", height: 120, fmt: fmtGB, stacked: true, limit: run.vram_total_gb, limitLabel: "GPU memory", series: [
      { label: "Models", color: color("gpu"), values: models },
      { label: "Other ComfyUI", color: color("torch"), values: each((i) => samples.vram_process[i] - models[i]) },
      { label: "Other programs", color: color("other"), values: each((i) => Math.max(samples.vram_used[i] - samples.vram_process[i], 0)) },
    ] });
  } else if (hasData(samples.vram_used)) {
    charts.push({ key: "vram", title: "VRAM", unit: "GB", height: 120, fmt: fmtGB, limit: run.vram_total_gb, limitLabel: "GPU memory", series: [
      { label: "VRAM used", color: color("gpu"), values: samples.vram_used },
      { label: "PyTorch tensors", color: color("torch"), values: samples.vram_allocated },
    ] });
  }

  const ram = [{ label: "ComfyUI", color: color("cpu"), values: samples.ram }];
  if (hasData(samples.ram_system)) ram.push({ label: "Other programs", color: color("other"), values: each((i) => Math.max(samples.ram_system[i] - samples.ram[i], 0)) });
  charts.push({ key: "ram", title: "RAM", unit: "GB", height: 72, fmt: fmtGB, stacked: true, limit: run.ram_total_gb, limitLabel: "Installed", series: ram });

  const load = [{ label: "CPU (system)", color: color("cpu"), values: samples.cpu }];
  if (hasData(samples.gpu)) load.unshift({ label: "GPU", color: color("gpu"), values: samples.gpu });
  charts.push({ key: "load", title: "Load", unit: "%", height: 56, fmt: percent, ticks: [0, 50, 100], series: load,
    note: run.vram_total_gb != null && !hasData(samples.gpu) && "GPU load, power and temperature need the nvidia-ml-py package" });

  if (hasData(samples.gpu_power)) charts.push({ key: "power", title: "GPU power", unit: "W", height: 48, fmt: watt, series: [{ label: "GPU power", color: color("gpu"), values: samples.gpu_power }] });
  if (hasData(samples.gpu_temp)) charts.push({ key: "temperature", title: "GPU temperature", unit: "°C", height: 48, fmt: degrees, ticks: [0, 50, 100], series: [{ label: "GPU temperature", color: color("gpu"), values: samples.gpu_temp }] });
  if (hasData(samples.pcie_in)) {
    charts.push({ key: "pcie", title: "PCIe", unit: "GB/s", height: 48, fmt: (value) => `${value.toFixed(1)} GB/s`, series: [
      { label: "To GPU", color: color("gpu"), values: samples.pcie_in },
      { label: "From GPU", color: color("torch"), values: samples.pcie_out },
    ] });
  }
  if (hasData(samples.disk_read)) {
    charts.push({ key: "disk", title: "Disk", unit: "MB/s", height: 48, fmt: fmtRate, series: [
      { label: "Read", color: color("read"), values: samples.disk_read },
      { label: "Written", color: color("write"), values: samples.disk_write },
    ] });
  }
  return charts;
}

function zoomOf(run) {
  return state.zoom?.run === run.id ? state.zoom : null;
}

function timelineCard(run, width) {
  const charts = chartsOf(run);
  const chart = timeline(run, width, charts.filter((other) => !state.hidden.has(other.key)));
  const toggle = (key) => {
    if (!state.hidden.delete(key)) state.hidden.add(key);
    localStorage.setItem(HIDDEN_CHARTS_KEY, JSON.stringify([...state.hidden]));
    renderMain();
  };
  const hint = zoomOf(run)
    ? h("button", { class: "pr-link", onclick: resetZoom }, "Reset zoom")
    : `${run.status === "running" ? "Updates live" : "Hover to see any moment of the run"} · drag to zoom in`;
  const element = card("Timeline", hint,
    h("div", { class: "pr-toggles", role: "group", "aria-label": "Charts to show" }, charts.map((other) =>
      h("button", { class: "pr-toggle", "aria-pressed": String(!state.hidden.has(other.key)), onclick: () => toggle(other.key) }, other.title))),
    chart);
  return { element, chart };
}

function resetZoom() {
  state.zoom = null;
  renderMain();
}

function timeline(run, width, charts) {
  const live = run.status === "running";
  const samples = run.samples;
  const models = loadedModels(run);
  const css = getComputedStyle(view.root);
  const vramColor = css.getPropertyValue("--pr-series-gpu").trim();
  const ramColor = css.getPropertyValue("--pr-series-cpu").trim();

  const duration = Math.max(run.duration, samples.t.at(-1) ?? 0, 0.001);
  const { from, to } = zoomOf(run) ?? { from: 0, to: duration };
  const left = 48, right = 8;
  const plotWidth = Math.max(width - left - right, 50);
  const end = left + plotWidth;
  const x = (t) => left + ((t - from) / (to - from)) * plotWidth;
  const timeAt = (px) => from + ((px - left) / plotWidth) * (to - from);

  // The first and last readings are held to the edges of the run, so the lines cover the same span as the nodes
  const points = (values) => {
    const list = samples.t.map((t, i) => [t, values[i]]);
    if (!list.length) return [];
    return [[0, values[0]], ...list, ...(live ? [] : [[duration, values[samples.t.length - 1]]])];
  };

  const stripTop = 22, stripHeight = 24, modelHeight = 20, ramHeight = 6;
  const svg = s("svg", { width, role: "img", "aria-label": "Timeline of node execution, loaded models, memory use and load over the run" });
  // Zoomed in, lines and areas run past the edges of the plot
  const clip = `pr-clip-${++clipCount}`;
  const clipRect = s("rect", { x: left, y: 0, width: plotWidth });
  const bands = s("g", {});
  const plot = s("g", { "clip-path": `url(#${clip})` });
  svg.append(s("defs", {}, s("clipPath", { id: clip }, clipRect)), bands);

  // Nodes lane
  svg.append(s("text", { class: "pr-section-label", x: 0, y: 12 }, "Nodes"));
  const segment = (node, start, stop, current) => {
    const x0 = Math.max(x(start), left), x1 = Math.min(x(stop), end);
    if (x1 < left || x0 > end) return;
    const segmentWidth = Math.max(x1 - x0 - (current ? 0 : 2), 1);
    if (!current) bands.append(s("rect", { class: "pr-band", x: x0, y: stripTop + stripHeight, width: segmentWidth, dataset: { node: node.id } }));
    svg.append(s("rect", { class: `pr-segment${current ? " pr-current" : ""}`, x: x0, y: stripTop, width: segmentWidth, height: stripHeight, rx: Math.min(4, segmentWidth / 2), dataset: current ? {} : { node: node.id } }));
    const label = segmentWidth > 24 && fitText(node.title, segmentWidth - 12);
    if (label) svg.append(s("text", { class: "pr-segment-label", x: x0 + 6, y: stripTop + stripHeight / 2 + 4 }, label));
  };
  for (const node of run.nodes) segment(node, node.start, node.start + node.duration, false);
  if (live && run.current_node) segment(run.current_node, run.current_node.start, duration, true);
  let y = stripTop + stripHeight;

  svg.append(plot);

  // Models lane, a full row means the whole model is in VRAM. The strip below it is the copy in RAM.
  if (models.length) {
    y += 28;
    svg.append(s("text", { class: "pr-section-label", x: 0, y: y + 4 }, "Models"));
    svg.append(legend([{ label: "In VRAM", color: vramColor }, { label: "In RAM", color: ramColor }], end, y));
    y += 12;
    for (const model of models) {
      const base = y + modelHeight;
      const share = (value) => Math.min(value / (model.size_gb || 1), 1);
      const area = (values, bottom, height) => {
        const line = points(values);
        return bandPath(line.map(([t]) => [t, 0]), line, x, (value) => bottom - share(value) * height);
      };
      svg.append(s("rect", { class: "pr-model-track", x: left, y, width: plotWidth, height: modelHeight }));
      plot.append(s("path", { class: "pr-model", d: area(model.loaded, base, modelHeight), fill: vramColor }));
      if (model.ram) {
        svg.append(s("rect", { class: "pr-model-track", x: left, y: base + 1, width: plotWidth, height: ramHeight }));
        plot.append(s("path", { class: "pr-model pr-model-ram", d: area(model.ram, base + 1 + ramHeight, ramHeight), fill: ramColor }));
      }
      const size = fmtGB(model.size_gb);
      const label = fitText(modelLabel(model), plotWidth - textWidth(size) - 32);
      plot.append(s("text", { class: "pr-model-label", x: left + 6, y: y + modelHeight / 2 + 4 }, label));
      plot.append(s("text", { class: "pr-model-label", x: end - 6, y: y + modelHeight / 2 + 4, "text-anchor": "end" }, size));
      y = base + (model.ram ? ramHeight + 5 : 3);
    }
  }

  // Charts
  const dots = [];
  for (const chart of charts) {
    const header = y + 28, top = header + 14;
    const stacked = [];
    let lower = samples.t.map(() => 0);
    for (const series of chart.series) {
      const upper = chart.stacked ? lower.map((value, i) => value + (series.values[i] ?? 0)) : series.values;
      stacked.push({ lower, upper });
      lower = upper;
    }
    const ticks = chart.ticks ?? niceTicks(Math.max(...stacked.map(({ upper }) => maxOf(upper)), 1) * 1.1, chart.height > 100 ? 4 : 2);
    const yChart = (value) => top + chart.height - (value / ticks.at(-1)) * chart.height;

    svg.append(s("text", { class: "pr-section-label", x: 0, y: header + 4 }, `${chart.title} `, s("tspan", { class: "pr-section-unit" }, chart.unit)));
    if (chart.series.length > 1 || chart.note) svg.append(legend([chart.note && { note: chart.note }, ...chart.series].filter(Boolean), end, header));
    for (const tick of ticks) {
      const ty = Math.round(yChart(tick)) + 0.5;
      bands.append(s("line", { class: tick === 0 ? "pr-baseline" : "pr-gridline", x1: left, x2: end, y1: ty, y2: ty }));
      svg.append(s("text", { class: "pr-axis-label", x: left - 8, y: ty + 4, "text-anchor": "end" }, String(tick)));
    }
    // The capacity only gets a line when usage comes close to it, the tiles show it otherwise
    if (chart.limit && chart.limit <= ticks.at(-1)) {
      const ty = Math.round(yChart(chart.limit)) + 0.5;
      svg.append(s("line", { class: "pr-limit-line", x1: left, x2: end, y1: ty, y2: ty }));
      svg.append(s("text", { class: "pr-axis-label", x: end, y: ty - 5, "text-anchor": "end" }, `${chart.limitLabel} ${fmtGB(chart.limit)}`));
    }
    chart.series.forEach((series, i) => {
      const line = points(stacked[i].upper);
      if (chart.stacked && line.length) plot.append(s("path", { class: "pr-series-area", d: bandPath(points(stacked[i].lower), line, x, yChart), fill: series.color }));
      plot.append(s("path", { class: "pr-series", d: seriesPath(line, x, yChart), stroke: series.color }));
      dots.push({ values: series.values, position: stacked[i].upper, y: yChart, color: series.color, fmt: chart.fmt,
        label: chart.series.length > 1 ? `${chart.title} · ${series.label}` : chart.title, el: s("circle", { class: "pr-dot", r: 4, fill: series.color, visibility: "hidden" }) });
    });
    y = top + chart.height;
  }

  const axisY = y;
  svg.setAttribute("height", axisY + 22);
  clipRect.setAttribute("height", axisY + 2);
  for (const band of bands.querySelectorAll(".pr-band")) band.setAttribute("height", axisY - stripTop - stripHeight);

  // Time axis
  const step = timeStep(to - from, Math.max(2, Math.floor(plotWidth / 90)));
  for (let i = Math.ceil(from / step - 1e-9); i * step <= to + 1e-9; i++) {
    const px = x(i * step);
    svg.append(s("text", { class: "pr-axis-label", x: px, y: axisY + 16, "text-anchor": px < left + 12 ? "start" : px > end - 12 ? "end" : "middle" }, fmtAxisTime(i * step, step)));
  }

  // Crosshair, snapped to the nearest sample
  const crosshair = s("line", { class: "pr-crosshair", y1: stripTop - 4, y2: axisY, visibility: "hidden" });
  const selection = s("rect", { class: "pr-selection", y: stripTop - 4, height: axisY - stripTop + 4, visibility: "hidden" });
  const hit = s("rect", { class: "pr-hit", x: left, y: stripTop - 4, width: plotWidth, height: axisY - stripTop + 4 });
  svg.append(crosshair, ...dots.map((dot) => dot.el), selection, hit);

  function nodeAt(t) {
    const node = run.nodes.find((n) => t >= n.start && t <= n.start + n.duration);
    if (node) return node;
    if (live && run.current_node && t >= run.current_node.start) return run.current_node;
    return null;
  }

  function hide() {
    crosshair.setAttribute("visibility", "hidden");
    for (const dot of dots) dot.el.setAttribute("visibility", "hidden");
    setHighlight(null);
    hideTooltip();
    if (run.status === "running") showSectors(run, samples.t.length - 1);
  }

  svg.updatePointer = (clientX, clientY) => {
    const raw = timeAt(clientX - svg.getBoundingClientRect().left);
    if (raw < from || raw > to) return hide();
    const index = samples.t.length ? nearestIndex(samples.t, raw) : -1;
    // Zoomed in between two samples, the nearest one can be outside of the plot
    const visible = index >= 0 && samples.t[index] >= from && samples.t[index] <= to;
    const t = visible ? samples.t[index] : raw;
    const px = Math.round(x(t)) + 0.5;
    crosshair.setAttribute("x1", px);
    crosshair.setAttribute("x2", px);
    crosshair.setAttribute("visibility", "visible");
    const rows = [];
    for (const dot of dots) {
      const value = index >= 0 ? dot.values[index] : null;
      dot.el.setAttribute("visibility", visible && value != null ? "visible" : "hidden");
      if (value == null) continue;
      dot.el.setAttribute("cx", px);
      dot.el.setAttribute("cy", dot.y(dot.position[index]));
      rows.push(tooltipRow(dot.fmt(value), dot.label, dot.color));
    }
    if (index >= 0) showSectors(run, index);
    const loaded = index >= 0 ? models.filter((model) => model.loaded[index] > 0) : [];
    const node = nodeAt(raw);
    setHighlight(node && node !== run.current_node ? node.id : null);
    showTooltip(clientX, clientY, [
      h("div", { class: "pr-tooltip-head" }, fmtOffset(t)),
      node ? h("div", { class: "pr-tooltip-title" }, node.title) : h("div", { class: "pr-tooltip-label" }, "Between nodes"),
      node && h("div", { class: "pr-tooltip-head" }, node === run.current_node ? `${node.class_type} · running` : `${node.class_type} · ${fmtDuration(node.duration)}`),
      rows,
      loaded.length > 0 && h("div", { class: "pr-tooltip-section" }, "Models in VRAM"),
      loaded.map((model) => tooltipRow(fmtGB(model.loaded[index]), `of ${fmtGB(model.size_gb)} · ${modelLabel(model)}`)),
    ]);
  };

  // Dragging selects the time range to zoom into
  const plotX = (event) => Math.min(Math.max(event.clientX - svg.getBoundingClientRect().left, left), end);
  hit.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    hit.setPointerCapture(event.pointerId);
    state.drag = plotX(event);
  });
  hit.addEventListener("pointermove", (event) => {
    state.pointer = { x: event.clientX, y: event.clientY };
    if (state.drag != null && Math.abs(plotX(event) - state.drag) > DRAG_THRESHOLD) {
      hide();
      selection.setAttribute("x", Math.min(plotX(event), state.drag));
      selection.setAttribute("width", Math.abs(plotX(event) - state.drag));
      selection.setAttribute("visibility", "visible");
    } else {
      selection.setAttribute("visibility", "hidden");
      svg.updatePointer(event.clientX, event.clientY);
    }
  });
  hit.addEventListener("pointerup", (event) => {
    const range = state.drag == null ? [] : [timeAt(state.drag), timeAt(plotX(event))].sort((a, b) => a - b);
    const dragged = state.drag != null && Math.abs(plotX(event) - state.drag) > DRAG_THRESHOLD;
    state.drag = null;
    if (dragged && range[1] - range[0] >= MIN_ZOOM) {
      state.zoom = { run: run.id, from: range[0], to: range[1] };
      renderMain();
    } else {
      selection.setAttribute("visibility", "hidden");
    }
  });
  hit.addEventListener("pointercancel", () => {
    state.drag = null;
    selection.setAttribute("visibility", "hidden");
  });
  hit.addEventListener("dblclick", () => zoomOf(run) && resetZoom());
  hit.addEventListener("pointerleave", () => {
    state.pointer = null;
    hide();
  });

  return svg;
}

// ---------------------------------------------------------------- sector maps

const SECTOR_STATES = [
  { cls: "pr-sector-offloaded", label: "Offloaded" },
  { cls: "pr-sector-loaded", label: "In VRAM" },
  { cls: "pr-sector-used", label: "In use" },
];
const SECTOR_PITCH = 12, SECTOR_CELL = 10;

// One square per 32 MB in the order the model's weights were laid out
function sectorMap(sectors, width) {
  const columns = Math.max(Math.floor((width + SECTOR_PITCH - SECTOR_CELL) / SECTOR_PITCH), 1);
  const paths = SECTOR_STATES.map(() => "");
  let cell = 0;
  for (let i = 0; i < sectors.length; i += 2) {
    for (let n = 0; n < sectors[i + 1]; n++, cell++) {
      paths[sectors[i]] += `M${(cell % columns) * SECTOR_PITCH},${Math.floor(cell / columns) * SECTOR_PITCH}h${SECTOR_CELL}v${SECTOR_CELL}h-${SECTOR_CELL}z`;
    }
  }
  return s("svg", { width, height: Math.ceil(cell / columns) * SECTOR_PITCH, "aria-hidden": "true" }, SECTOR_STATES.map(({ cls }, i) => paths[i] && s("path", { class: cls, d: paths[i] })));
}

// Models that ComfyUI loads without dynamic VRAM have no sectors, only the share that fits
function shareBar(model, index) {
  return h("div", { class: "pr-sector-bar" }, h("div", { class: "pr-sector-bar-fill", style: { width: `${(model.loaded[index] / (model.size_gb || 1)) * 100}%` } }));
}

function sectorCard(run) {
  const last = run.samples.t.length - 1;
  if (last < 0 || !loadedModels(run).some((model) => model.ram)) return null;
  const release = () => {
    state.scrubbing = false;
    renderMain();
  };
  const slider = h("input", { class: "pr-sector-slider", type: "range", min: 0, max: last, "aria-label": "Moment of the run",
    oninput: (event) => showSectors(run, Number(event.target.value)),
    onpointerdown: () => { state.scrubbing = true; },
    onpointerup: release,
    onpointercancel: release });
  const time = h("span", { class: "pr-sector-time" });
  const grid = h("div", { class: "pr-sector-grid" });
  view.sectors = { slider, time, grid };
  const element = card("Offloading", h("span", { class: "pr-sector-legend" }, SECTOR_STATES.toReversed().map(({ cls, label }) => h("span", {}, h("span", { class: `pr-sector-key ${cls}` }), label)), "one square is 32 MB"),
    h("div", { class: "pr-sector-controls" }, slider, time), grid);
  return element;
}

// Shows the sectors at a sample of the run, called by the slider and when hovering the timeline
function showSectors(run, index) {
  if (!view?.sectors?.grid.isConnected) return;
  const scrollTop = view.main.scrollTop;
  const { slider, time, grid } = view.sectors;
  const last = run.samples.t.length - 1;
  state.moment = index < last ? { run: run.id, index } : null;
  slider.value = index;
  const t = run.samples.t[index];
  const node = run.nodes.find((other) => t >= other.start && t <= other.start + other.duration);
  time.textContent = [fmtOffset(t), node?.title].filter(Boolean).join(" · ");
  const models = loadedModels(run);
  const cards = models.map((model) => {
    const offloaded = offloadedGB(model, index);
    const active = model.loaded[index] > 0 || model.ram?.[index] > 0;
    return h("div", { class: "pr-sector-model" },
      h("div", { class: "pr-sector-title", title: modelLabel(model) }, modelLabel(model)),
      h("div", { class: "pr-sector-stats" }, active
        ? `${fmtGB(model.loaded[index])} in VRAM · ${fmtGB(offloaded)} offloaded · ${fmtGB(model.ram?.[index])} in RAM`
        : `${fmtGB(model.size_gb)}, not loaded`),
      active && !sectorsAt(model, index).length && shareBar(model, index));
  });
  grid.replaceChildren(...cards);
  // The columns only have their width once there are cards in them
  const width = cards[0].clientWidth;
  models.forEach((model, i) => {
    const sectors = sectorsAt(model, index);
    if (sectors.length) cards[i].append(sectorMap(sectors, width));
  });
  // Without the maps the page was shorter for a moment, which moves it when it is scrolled to the end
  view.main.scrollTop = scrollTop;
}

// ---------------------------------------------------------------- ranked bars

function nodeRows(run) {
  const sorted = [...run.nodes].sort((a, b) => b.duration - a.duration);
  const rows = sorted.slice(0, TOP_ROWS).map((node) => ({ node, label: node.title, sub: node.title === node.class_type ? `node ${node.id}` : node.class_type, value: node.duration }));
  const rest = sorted.slice(TOP_ROWS);
  if (rest.length) rows.push({ other: true, label: plural(rest.length, "other node"), sub: "Combined", value: sum(rest.map((node) => node.duration)) });
  return rows;
}

function typeRows(run) {
  const types = new Map();
  for (const node of run.nodes) {
    const entry = types.get(node.class_type) ?? { label: node.class_type, value: 0, count: 0 };
    entry.value += node.duration;
    entry.count += 1;
    types.set(node.class_type, entry);
  }
  const sorted = [...types.values()].sort((a, b) => b.value - a.value);
  const rows = sorted.slice(0, TOP_ROWS).map((type) => ({ ...type, sub: plural(type.count, "node") }));
  const rest = sorted.slice(TOP_ROWS);
  if (rest.length) rows.push({ other: true, label: plural(rest.length, "other type"), sub: "Combined", value: sum(rest.map((type) => type.value)) });
  return rows;
}

function rankedBars(rows, nodeTime) {
  if (!rows.length) return h("div", { class: "pr-card-sub" }, "No nodes have finished yet.");
  const max = Math.max(...rows.map((row) => row.value), 1e-9);
  return h("div", { class: "pr-bars" }, rows.map((row) => {
    const content = () => (row.node ? nodeTooltip(row.node, nodeTime) : [
      h("div", { class: "pr-tooltip-title" }, row.label),
      tooltipRow(fmtDuration(row.value), `${fmtPercent(row.value / nodeTime)} of node time`),
      row.count && tooltipRow(String(row.count), row.count === 1 ? "node" : "nodes"),
    ]);
    return h("div", { class: `pr-bar-row${row.other ? " pr-other" : ""}`, tabindex: 0, dataset: row.node ? { node: row.node.id } : {}, ...highlightHandlers(row.node?.id ?? null, content) },
      h("div", { class: "pr-bar-label" }, h("span", { class: "pr-bar-title" }, row.label), h("span", { class: "pr-bar-sub" }, row.sub)),
      h("div", { class: "pr-bar-track" },
        h("div", { class: "pr-bar-fill", style: { width: `calc((100% - 112px) * ${row.value / max})` } }),
        h("span", { class: "pr-bar-value" }, fmtDuration(row.value), h("span", { class: "pr-bar-share" }, fmtPercent(row.value / nodeTime)))));
  }));
}

// ---------------------------------------------------------------- workflow history

function columnPath(x, y, width, base) {
  const r = Math.min(4, width / 2, base - y);
  return `M${x},${base}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${base}Z`;
}

function historyCard(run, width) {
  const runs = state.runs.filter((other) => other.workflow_hash === run.workflow_hash && other.status === "success").slice(0, HISTORY_RUNS).reverse();
  if (runs.length < 2) return null;

  const left = 48, top = 18, plotHeight = 110;
  const plotWidth = width - left;
  const base = top + plotHeight;
  const longest = maxOf(runs.map((other) => other.duration));
  const step = timeStep(longest * 1.1, 3);
  const ticks = [];
  for (let t = 0; t < longest * 1.1 + step; t += step) ticks.push(t);
  const y = (value) => base - (value / ticks.at(-1)) * plotHeight;
  const band = plotWidth / runs.length;
  const columnWidth = Math.max(Math.min(24, band - 2), 2);

  const svg = s("svg", { width, height: base + 24, role: "img", "aria-label": "Total time of each completed run of this workflow" });
  for (const tick of ticks) {
    const ty = Math.round(y(tick)) + 0.5;
    svg.append(s("line", { class: tick === 0 ? "pr-baseline" : "pr-gridline", x1: left, x2: width, y1: ty, y2: ty }));
    svg.append(s("text", { class: "pr-axis-label", x: left - 8, y: ty + 4, "text-anchor": "end" }, fmtAxisTime(tick, step)));
  }
  runs.forEach((other, i) => {
    const cx = left + band * i + band / 2;
    const columnTop = Math.min(y(other.duration), base - 1);
    const selected = other.id === run.id;
    const content = () => [
      h("div", { class: "pr-tooltip-title" }, `${fmtDay(other.started_at)}, ${fmtClock(other.started_at)}`),
      tooltipRow(fmtDuration(other.duration), "total time"),
      other.peak_vram_gb != null && tooltipRow(fmtGB(other.peak_vram_gb), "peak VRAM"),
      other.slowest && tooltipRow(fmtDuration(other.slowest.duration), other.slowest.title),
    ];
    svg.append(s("rect", { class: "pr-column-hit", x: left + band * i, y: columnTop - 8, width: band, height: base - columnTop + 8, tabindex: 0, role: "button", "aria-label": `Run at ${fmtClock(other.started_at)}, ${fmtDuration(other.duration)}`,
      onclick: () => select(other.id),
      onkeydown: (event) => (event.key === "Enter" || event.key === " ") && select(other.id),
      onpointermove: (event) => showTooltip(event.clientX, event.clientY, content()),
      onpointerleave: hideTooltip,
      onfocus: (event) => showTooltipAt(event.currentTarget, content()),
      onblur: hideTooltip }));
    svg.append(s("path", { class: `pr-column${selected ? " pr-selected" : ""}`, d: columnPath(cx - columnWidth / 2, columnTop, columnWidth, base) }));
    if (selected) svg.append(s("text", { class: "pr-value-label", x: cx, y: columnTop - 6, "text-anchor": "middle" }, fmtDuration(other.duration)));
  });
  svg.append(s("text", { class: "pr-axis-label", x: left, y: base + 16 }, `${fmtDay(runs[0].started_at)}, ${fmtClock(runs[0].started_at)}`));
  svg.append(s("text", { class: "pr-axis-label", x: width, y: base + 16, "text-anchor": "end" }, `${fmtDay(runs.at(-1).started_at)}, ${fmtClock(runs.at(-1).started_at)}`));

  return card("This workflow over time", `Last ${runs.length} completed runs · click one to open it`, svg);
}

// ---------------------------------------------------------------- node table

const COLUMNS = [
  { key: "order", label: "#", num: true },
  { key: "title", label: "Node" },
  { key: "class_type", label: "Type", muted: true },
  { key: "start", label: "Start", num: true, fmt: fmtOffset },
  { key: "duration", label: "Duration", num: true, fmt: fmtDuration },
  { key: "share", label: "Share", num: true },
  { key: "vram_peak_gb", label: "Peak VRAM (PyTorch)", num: true, fmt: fmtGB },
  { key: "vram_delta_gb", label: "Δ VRAM (PyTorch)", num: true, fmt: fmtDeltaGB },
  { key: "ram_delta_gb", label: "Δ RAM", num: true, fmt: fmtDeltaGB },
  { key: "gpu_load", label: "GPU load", num: true, fmt: (value) => (value == null ? "–" : fmtPercent(value / 100)) },
  { key: "disk_read_gb", label: "Disk read", num: true, fmt: fmtDiskGB },
];

// Average GPU load while a node ran, null when it was too short to be sampled
function nodeGpuLoad(run, node) {
  const values = (run.samples.gpu ?? []).filter((value, i) => value != null && run.samples.t[i] >= node.start && run.samples.t[i] <= node.start + node.duration);
  return values.length ? sum(values) / values.length : null;
}

const ASCENDING_FIRST = new Set(["order", "title", "class_type", "start"]);

function nodeTable(run, nodeTime) {
  const { key, dir } = state.sort;
  const value = (node) => (key === "share" ? node.duration : node[key]);
  const rows = run.nodes.map((node) => ({ ...node, gpu_load: nodeGpuLoad(run, node) })).sort((a, b) => {
    const va = value(a), vb = value(b);
    if (va == null || vb == null) return va == null ? 1 : -1;
    return (typeof va === "string" ? va.localeCompare(vb) : va - vb) * dir;
  });

  const sortBy = (column) => {
    state.sort = { key: column, dir: state.sort.key === column ? -state.sort.dir : ASCENDING_FIRST.has(column) ? 1 : -1 };
    renderMain();
  };

  return h("div", { class: "pr-table-wrap" }, h("table", { class: "pr-table" },
    h("thead", {}, h("tr", {}, COLUMNS.map((column) => h("th", { class: `${column.num ? "pr-num" : ""}${column.key === key ? " pr-sorted" : ""}`, "aria-sort": column.key === key ? (dir > 0 ? "ascending" : "descending") : null },
      h("button", { onclick: () => sortBy(column.key) }, column.label, column.key === key && icon(dir > 0 ? "chevronUp" : "chevronDown", 12)))))),
    h("tbody", {}, rows.map((node) => h("tr", { dataset: { node: node.id }, ...highlightHandlers(node.id, () => nodeTooltip(node, nodeTime)) },
      COLUMNS.map((column) => {
        if (column.key === "share") {
          return h("td", { class: "pr-num" }, h("span", { class: "pr-share" },
            h("span", { class: "pr-share-track" }, h("span", { class: "pr-share-fill", style: { width: `${(node.duration / nodeTime) * 100}%` } })),
            fmtPercent(node.duration / nodeTime)));
        }
        const cell = node[column.key];
        return h("td", { class: [column.num && "pr-num", column.key === "title" && "pr-title", column.muted && "pr-muted"].filter(Boolean).join(" "), title: column.key === "title" ? cell : null }, column.fmt ? column.fmt(cell) : cell);
      }))))));
}

// ---------------------------------------------------------------- mounting

export async function mountDashboard(host) {
  if (view?.host === host) return;
  unmountDashboard();

  host.classList.add("pr-host");
  const runCount = h("span", { class: "pr-sidebar-count" });
  const runList = h("div", { class: "pr-run-list" });
  const main = h("div", { class: "pr-main" });
  const root = h("div", { class: "pr-dashboard" },
    h("aside", { class: "pr-sidebar" }, h("div", { class: "pr-sidebar-header" }, h("span", {}, "Runs"), runCount), runList),
    main);
  const tooltip = h("div", { class: "pr-tooltip", role: "tooltip", hidden: true });
  host.replaceChildren(root);
  document.body.append(tooltip);

  let frame = 0;
  const scheduleRender = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(renderMain);
  };
  const resize = new ResizeObserver(scheduleRender);
  // ComfyUI rewrites the theme variables on the root element when the palette changes
  const theme = new MutationObserver(scheduleRender);
  view = { host, root, main, runList, runCount, tooltip, timer: 0, resize, theme };
  resize.observe(main);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });

  const current = view;
  try {
    // Live runs first, so a run that finishes in between is picked up by the next poll
    const { runs, last_run: lastRun } = await getJSON("/performance-report/live");
    state.live = runs;
    await loadRuns();
    state.lastRun = lastRun;
  } catch (error) {
    console.warn("[ExecutionTimeReporter] Loading the dashboard failed", error);
  }
  if (view !== current) return;
  if (!isLive(state.selected) && !state.runs.some((run) => run.id === state.selected)) {
    state.selected = state.live[0]?.id ?? state.runs[0]?.id ?? null;
  }
  if (state.selected && !isLive(state.selected)) await ensureDetails(state.selected).catch(() => { state.selected = null; });
  if (view !== current) return;
  renderSidebar();
  renderMain();
  current.timer = setTimeout(poll, state.live.length ? POLL_LIVE_MS : POLL_IDLE_MS);
}

export function unmountDashboard() {
  if (!view) return;
  clearTimeout(view.timer);
  view.resize.disconnect();
  view.theme.disconnect();
  view.tooltip.remove();
  view = null;
}
