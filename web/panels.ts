// The control rail: status, cleaning mode, the dock, and the Go bar (passes and the main buttons).

import { api, devicePath } from "./api";
import { $, $opt, busyBtn, esc, fmtArea, fmtDuration, human, icon, toast } from "./dom";
import { DONE, HIDDEN_OPTS, MODE_LABEL, OPT_LABEL, STATE_LABEL, TANK_WARN } from "./labels";
import { drawSelection, refreshMapOverlays } from "./map/core";
import { errorHelp } from "./errors";
import { estimateParts, homeArea, loadEstimates, remainingParts, roomsArea, zoneArea } from "./estimate";
import { freshJobChanged } from "./freshness";
import { notifyEnabled, notifyProblem, notifySupported } from "./notify";
import { loadSettings } from "./settings";
import { S, type Pending } from "./state";
import type { Links, ModeOption, Status } from "./types";

export function setConn(ok: boolean, text: string): void {
  $("#conn").className = "conn " + (ok ? "on" : "off");
  $("#conn-text").textContent = text;
  $("#conn").title = text; // a long error is cut short in the rail; the whole of it on hover
}

let lastStatus = "";

export function setStatus(st: Status): void {
  // Polled every few seconds; when nothing changed, leave the sidebar alone.
  const key = JSON.stringify(st);
  if (S.status && key === lastStatus) return;
  lastStatus = key;
  const jobEnded = S.jobRooms && !st.job;
  const backOnline = S.status?.connected === false && st.connected !== false;
  const jobChanged = !!S.status && !!S.status.job !== !!st.job;
  const problem = (s: Status | null) => (s ? `${s.error ?? ""}|${s.dock_error ?? ""}` : "");
  const newProblem = !!S.status && problem(st) !== problem(S.status) && !!(st.error || st.dock_error);
  S.status = st;
  if (jobChanged) freshJobChanged(!!st.job);
  if (jobChanged && !st.job) {
    S.jobArea = null;
    setTimeout(() => void loadEstimates().then(renderActions), 60_000); // once the run is filed
  }
  if (newProblem) {
    const h = errorHelp((st.error ?? st.dock_error)!, !st.error);
    notifyProblem(`${st.name || "Robot"}: ${h.title}`, h.fix[0]);
  }
  if (backOnline && S.tab === "settings") void loadSettings();
  if (jobEnded) {
    S.jobRooms = null;
    drawSelection();
  }
  $("#robot-name").innerHTML = `<span class="nm">${esc(st.name || "Robot")}</span>` + (S.auth?.demo ? `<span class="demo-badge">Demo</span>` : "");
  document.title = `${st.name || "Robot"} · ${STATE_LABEL[st.state ?? ""] || human(st.state) || "Roborock"}`;
  if (st.connected === false) setConn(false, "Offline");
  else setConn(true, st.local ? "Local network" : "Via Roborock cloud");
  renderStatus();
  renderActions();
  renderMode();
  renderDock();
  $opt("#robot-marker .robot")?.classList.toggle("busy", st.phase === "cleaning");
  $opt("#robot-marker")?.classList.toggle("stuck", !!st.error);
}

export function renderSkeletons(): void {
  $("#status-card").innerHTML = `<div class="status-top"><div><div class="skel" style="height:24px;width:62%"></div><div class="skel" style="height:14px;width:40%;margin-top:8px"></div></div><div class="skel" style="width:var(--ring);height:var(--ring);border-radius:50%"></div></div><div class="skel" style="height:36px;margin-top:var(--stat-gap)"></div>`;
  $("#action-card").innerHTML = `<div class="skel" style="height:var(--btn-h);border-radius:16px"></div>`;
  $("#mode-card").innerHTML = `<div class="skel" style="height:14px;width:35%"></div><div class="skel" style="height:var(--seg-h);margin-top:6px;border-radius:999px"></div><div class="skel" style="height:var(--seg-sm-h);margin-top:12px;border-radius:999px"></div><div class="skel" style="height:var(--seg-sm-h);margin-top:12px;border-radius:999px"></div>`;
}

/* ---------------- status card ---------------- */

function statusSub(st: Status): string {
  const mode = MODE_LABEL[st.mode?.cleaning ?? ""];
  switch (st.phase) {
    case "cleaning": {
      const room = S.map?.robot_room ? S.map.rooms.find((r) => r.id === S.map?.robot_room)?.name : undefined;
      return [mode, room && `now in ${room}`, remainingParts(st)?.by].filter(Boolean).join(" · ") || "Working on it";
    }
    case "paused":
      return st.job ? "Tap resume to pick up where it left off" : "Waiting for you";
    case "returning":
      return st.job ? "Will continue after the dock" : "Heading home";
    case "dock":
      return "Busy at the dock";
    case "docked":
      return (st.battery ?? 0) >= 100 ? "On the dock, ready to go" : "On the dock";
    case "error":
      return st.error ? "It stopped and needs a hand" : human(st.state);
    default:
      return "Ready when you are";
  }
}

/** Both ways the app can reach the robot, and whether each is up. */
export function linksLine(st: Status): string {
  const l = st.links;
  if (!l) return "";
  const dot = (on: boolean) => `<span class="link-dot ${on ? "on" : ""}"></span>`;
  return `<div class="links-line">${dot(l.local)}Home network${l.ip ? ` <span class="muted">${esc(l.ip)}</span>` : ""}<span class="sep">·</span>${dot(l.cloud)}Roborock cloud</div>${blockedNote(l)}`;
}

/** How to let the app onto the home network, when macOS is what keeps it off. */
export function blockedNote(l: Links | undefined): string {
  if (!l?.blocked) return "";
  return `<div class="links-note">macOS is keeping this app off your home network. Turn on <b>${esc(l.blocked)}</b> in System Settings → Privacy &amp; Security → Local Network, then restart the app.</div>`;
}

/** What went wrong, in plain words, how to fix it, and where it happened. */
function helpCard(code: string, dock: boolean): string {
  const h = errorHelp(code, dock);
  const room = !dock && S.map?.robot_room ? S.map.rooms.find((r) => r.id === S.map?.robot_room)?.name : undefined;
  const offerNotify = notifySupported() && !notifyEnabled();
  return `<div class="help-card${dock ? " dock" : ""}">
    <div class="help-title">${icon("alert")}<span>${esc(h.title)}</span></div>
    <p class="help-why">${esc(h.why)}${room ? `<br><span class="help-where">${icon("target", "i tiny")}Stopped in ${esc(room)}</span>` : ""}</p>
    <ol class="help-steps">${h.fix.map((f) => `<li>${esc(f)}</li>`).join("")}</ol>
    <div class="help-actions">
      <button class="btn-soft" data-act="resolve_error">${icon("check")}I've fixed it</button>
      ${dock ? "" : `<button class="btn-soft" data-act="locate">${icon("bell")}Beep</button><button class="btn-soft" data-act="show-robot">${icon("target")}Show</button>`}
    </div>
    ${offerNotify ? `<button class="link help-notify" data-act="notify-on">Get a desktop notification next time</button>` : ""}
  </div>`;
}

function fanName(st: Status): string | null {
  const m = st.mode;
  if (!m) return null;
  if (m.cleaning === "mop") return "Off";
  if (m.cleaning === "smart_mode") return "Smart";
  const o = m.fan_options.find((x) => x.code === m.fan);
  return o ? OPT_LABEL[o.name] || human(o.name) : null;
}

export function renderStatus(): void {
  const st = S.status;
  if (!st) return;
  const el = $("#status-card");
  const offline = st.connected === false && st.state == null;
  el.dataset.phase = offline ? "offline" : st.phase ?? "idle"; // colours the dot before the title
  if (offline) {
    el.innerHTML = `<div class="status-state">Can't reach robot</div><div class="status-sub">${esc(st.message || "It may be offline or out of Wi‑Fi range.")}</div>
      ${linksLine(st)}
      <button class="btn-soft" data-act="reconnect">Reconnect</button>`;
    return;
  }
  const b = st.battery ?? 0;
  const C = 2 * Math.PI * 27;
  const ringCls = b <= 15 ? "crit" : b <= 30 ? "low" : "";
  const charging = st.state === "charging";
  const active = ["cleaning", "paused", "returning"].includes(st.phase ?? "") || st.job;
  let html = `
    <div class="status-top">
      <div style="min-width:0">
        <div class="status-state">${esc(STATE_LABEL[st.state ?? ""] || human(st.state))}</div>
        <div class="status-sub">${esc(statusSub(st))}</div>
      </div>
      <div class="battery" title="Battery ${b}%${charging ? ", charging" : ""}">
        <div class="ring ${ringCls}">
          <svg viewBox="0 0 66 66" aria-hidden="true"><circle class="track" cx="33" cy="33" r="27"/><circle class="fill" cx="33" cy="33" r="27" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - b / 100)}"/></svg>
          <div class="ring-text"><i class="batt-glyph" aria-hidden="true" style="--lvl:${b}"></i><span><span class="sr-only">Battery </span>${b}%</span></div>
        </div>
        ${charging ? `<span class="bolt">${icon("bolt")}<span class="sr-only">Charging</span></span>` : ""}
      </div>
    </div>`;
  if (active || st.clean_time) {
    html += `<div class="stats">
      <div class="stat"><b>${fmtArea(st.clean_area)}</b><span>${active ? "Cleaned" : "Last clean"}</span></div>
      <div class="stat"><b>${fmtDuration(st.clean_time)}</b><span>Time</span></div>
      ${(() => {
        const left = remainingParts(st);
        if (left) return `<div class="stat"><b>${left.left}</b><span>Left</span></div>`;
        return st.clean_percent != null
          ? `<div class="stat"><b>${st.clean_percent}%</b><span>Progress</span></div>`
          : `<div class="stat"><b>${esc(fanName(st) || "–")}</b><span>Suction</span></div>`;
      })()}
    </div>`;
  }
  for (const [code, dock] of [[st.error, false], [st.dock_error, true]] as const) {
    if (code) html += helpCard(code, dock);
  }
  const d = st.dock;
  const warns = d
    ? [d.can_wash ? d.clean_water : null, d.can_wash ? d.dirty_water : null, d.can_empty ? d.dust_bag : null].filter(
        (v): v is string => !!v && v in TANK_WARN,
      )
    : [];
  if (warns.length) {
    html += `<div class="chips-row">${warns.map((w) => `<span class="pill-warn">${icon("alert")}${esc(TANK_WARN[w])}</span>`).join("")}</div>`;
  }
  el.innerHTML = html;
}

/* ---------------- actions ---------------- */

interface PrimaryAction {
  label: string;
  icon: string;
  act: string;
  params?: Record<string, unknown>;
}

function primaryAction(st: Status): PrimaryAction {
  const ph = st.phase;
  if (ph === "cleaning" || ph === "returning") return { label: "Pause", icon: "pause", act: "pause" };
  if (ph === "paused" || (ph === "error" && st.job)) return { label: "Resume", icon: "play", act: "resume" };
  if (S.tool === "rooms" && S.selected.length) {
    const n = S.selected.length;
    return { label: `Clean ${n} room${n > 1 ? "s" : ""}`, icon: "play", act: "clean_rooms", params: { rooms: S.selected, repeat: passes("clean_rooms") } };
  }
  if (S.tool === "zone" && S.zone) return { label: "Clean zone", icon: "play", act: "clean_zone", params: { rect: S.zone, repeat: passes("clean_zone") } };
  if (S.tool === "goto" && S.pin) return { label: "Go here", icon: "play", act: "goto", params: { x: S.pin.x, y: S.pin.y } };
  return { label: "Clean everywhere", icon: "play", act: "start", params: passOptions("start").length ? { repeat: passes("start") } : {} };
}

/** The pass counts on offer for a clean: the robot takes 1-2 for the whole home (when it
 * lets you set them, and the mode doesn't decide on its own), 1-3 for rooms and zones. */
function passOptions(act: string): number[] {
  if (act === "clean_rooms" || act === "clean_zone") return [1, 2, 3];
  const m = S.status?.mode;
  if (act !== "start" || m?.repeat == null || ["smart_mode", "custom"].includes(m.cleaning ?? "")) return [];
  return [1, 2];
}

/** Passes for a clean. Cleaning everywhere goes by the robot's own setting; rooms and zones
 * by your pick, else that setting. */
export function passes(act: string): number {
  const own = S.status?.mode?.repeat ?? 1;
  return act === "start" ? Math.min(S.pending.repeat ?? own, 2) : S.repeat ?? own;
}

/** Set the robot's passes for cleaning everywhere, as the Roborock app does: shown at once,
 * then sent. A whole-home clean that's running takes the new count too. */
export async function setHomePasses(n: number): Promise<void> {
  S.pending.repeat = n;
  if (S.status?.job_type === "global_clean_not_complete") S.jobArea = null; // "Left" goes by the new count
  renderActions();
  try {
    await doAction("set_repeat", { repeat: n }, { quiet: true });
  } catch {
    // toast shown
  }
  delete S.pending.repeat;
  renderActions();
}

/** m² the primary action would clean (once over). */
function jobAreaFor(p: PrimaryAction): number {
  if (p.act === "start") return homeArea();
  if (p.act === "clean_rooms") return roomsArea(S.selected);
  if (p.act === "clean_zone") return zoneArea(S.zone);
  return 0;
}

export function renderActions(): void {
  const st = S.status;
  if (!st) return;
  const p = primaryAction(st);
  const ph = st.phase;
  const idle = !["cleaning", "paused", "returning"].includes(ph ?? "");
  // A whole-home clean takes a new count mid-run; rooms and zones are set when they start.
  const passAct = idle ? p.act : st.job_type === "global_clean_not_complete" ? "start" : "";
  const options = passOptions(passAct);
  const n = passes(passAct);
  const passAttr = passAct === "start" ? "data-home-passes" : "data-repeat";
  const showStop = !idle || st.job;
  const showDock = ph !== "docked" && ph !== "dock";
  const est = idle ? estimateParts(jobAreaFor(p), options.length ? n : 1) : null;
  const passPicker = options.length
    ? `<div class="repeat" role="group" aria-labelledby="lbl-passes"><span class="label" id="lbl-passes">Passes</span><div class="seg small">${options.map((o) => `<button ${passAttr}="${o}" class="${o === n ? "active" : ""}" aria-pressed="${o === n}">${o}×</button>`).join("")}</div></div>`
    : "";
  const estimate = est
    ? `<div class="estimate" title="About ${est.time} · done by ${est.by}">${icon("clock", "i tiny")}<span>${est.time} · by ${est.by}</span></div>`
    : "";
  // Stop, Dock and Find: icon plus a short word; the full name for screen readers and as a tooltip.
  const side = (act: string, ic: string, label: string, name: string) =>
    `<button class="btn-icon" data-act="${act}" aria-label="${name}"${name !== label ? ` data-tip="${name}"` : ""}>${icon(ic)}<span>${label}</span></button>`;
  $("#action-card").innerHTML = `
    ${passPicker || estimate ? `<div class="go-meta">${passPicker}${estimate}</div>` : ""}
    <div class="actions">
      <button class="btn-primary" id="primary-btn">${icon(p.icon)}<span>${esc(p.label)}</span></button>
      ${showStop ? side("stop", "stop", "Stop", "Stop") : ""}
      ${showDock ? side("dock", "home", "Dock", "Send to dock") : ""}
      ${side("locate", "bell", "Find", "Find my robot")}
    </div>`;
  const btn = $<HTMLButtonElement>("#primary-btn");
  btn.onclick = async () => {
    if (!S.status) return;
    const act = primaryAction(S.status);
    try {
      await doAction(act.act, act.params ?? {}, { button: btn });
      if (["start", "clean_rooms", "clean_zone"].includes(act.act)) {
        S.jobArea = jobAreaFor(act) * (Number(act.params?.repeat) || 1);
        S.repeat = null; // a pick is for one clean; the next follows the robot's setting again
      }
      if (["clean_rooms", "clean_zone", "goto"].includes(act.act)) {
        S.jobRooms = act.act === "clean_rooms" ? [...S.selected] : null;
        S.selected = [];
        S.zone = null;
        S.pin = null;
        refreshMapOverlays();
      }
    } catch {
      // toast shown
    }
  };
}

export interface ActionOptions {
  button?: HTMLButtonElement | null;
  quiet?: boolean;
  okMsg?: string;
}

/** Send a command to the robot; returns the robot's fresh status. */
export async function doAction(action: string, params: Record<string, unknown> = {}, opts: ActionOptions = {}): Promise<Status> {
  const { button, quiet = false, okMsg } = opts;
  if (button) busyBtn(button, true);
  try {
    const st = await api<Status>(devicePath("action"), { method: "POST", body: { action, ...params } });
    if (st?.phase) setStatus(st);
    if (!quiet) toast(okMsg || DONE[action] || "Saved");
    S.lastMapAt = 0; // refresh the map on the next tick
    return st;
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), true);
    throw e;
  } finally {
    if (button) busyBtn(button, false);
  }
}

/* ---------------- cleaning mode ---------------- */

// SmartPlan is left out of the modes unless it's turned back on in Settings (remembered in this browser).
const SMARTPLAN_KEY = "show-smartplan";
let smartPlan = (() => {
  try {
    return localStorage.getItem(SMARTPLAN_KEY) === "1";
  } catch {
    return false;
  }
})();

export const smartPlanShown = (): boolean => smartPlan;

export function setSmartPlanShown(on: boolean): void {
  smartPlan = on;
  try {
    localStorage.setItem(SMARTPLAN_KEY, on ? "1" : "0");
  } catch {
    // storage blocked: just for now
  }
  renderMode();
}

export function renderMode(): void {
  const m = S.status?.mode;
  if (!m) return;
  const cur = S.pending.cleaning ?? m.cleaning;
  const fan = S.pending.fan ?? m.fan;
  const water = S.pending.water ?? m.water;
  const mop = S.pending.mop ?? m.mop;
  const hasModes = m.cleaning_options.length > 0;
  // Still shown while the robot is in it (set from the phone, say), so the card never misstates the mode.
  const modes = m.cleaning_options.filter((o) => o !== "smart_mode" || smartPlan || cur === o);
  const simple = !["smart_mode", "custom"].includes(cur ?? "");
  const showFan = simple && cur !== "mop";
  const showWater = hasModes && simple && cur !== "vacuum" && m.water_options.length > 0;
  const showRoute = hasModes && simple && m.mop_options.length > 0;
  // Each setting is a label over one row of segments.
  const seg = (opts: ModeOption[], value: number | null, kind: string, label: string, ic: string, extraHide: string[] = []) =>
    `<div class="group"><div class="label" id="lbl-${kind}">${icon(ic)}${label}</div><div class="seg sub" role="group" aria-labelledby="lbl-${kind}">${opts
      .filter((o) => (!HIDDEN_OPTS.has(o.name) && !extraHide.includes(o.name)) || o.code === value)
      .map((o) => `<button data-${kind}="${o.code}" class="${o.code === value ? "active" : ""}" aria-pressed="${o.code === value}">${esc(OPT_LABEL[o.name] || human(o.name))}</button>`)
      .join("")}</div></div>`;

  let html = "";
  if (hasModes) {
    html += `<div class="group"><div class="label" id="lbl-cmode">${icon("spark")}Cleaning mode</div>`;
    html += `<div class="seg mode" role="group" aria-labelledby="lbl-cmode">${modes.map((o) => `<button data-cmode="${o}" class="${o === cur ? "active" : ""}" aria-pressed="${o === cur}">${esc(MODE_LABEL[o] || human(o))}</button>`).join("")}</div>`;
    if (cur === "smart_mode") html += `<div class="note">SmartPlan picks suction, water and route for each room on its own.</div>`;
    if (cur === "custom") html += `<div class="note">Uses the per-room settings you set up in the Roborock app.</div>`;
    html += `</div>`;
  }
  if (showFan) html += seg(m.fan_options, fan, "fan", "Suction", "fan", ["off", "gentle", ...(cur === "vacuum" ? [] : ["max_plus"])]);
  if (showWater) html += seg(m.water_options, water, "water", "Water flow", "drop", ["off"]);
  if (showRoute) html += seg(m.mop_options, mop, "mop", cur === "mop" ? "Mop route" : "Route", "route", cur === "mop" ? [] : ["deep", "deep_plus"]);
  $("#mode-card").innerHTML = html;
}

/** Show a mode change straight away, then send it. */
export async function setModeValue<K extends keyof Pending>(key: K, value: Pending[K], action: string, params: Record<string, unknown>): Promise<void> {
  S.pending[key] = value;
  renderMode();
  try {
    await doAction(action, params, { quiet: true });
  } catch {
    // toast shown
  }
  delete S.pending[key];
  if (S.status) renderMode();
}

/* ---------------- dock ---------------- */

export function renderDock(): void {
  const d = S.status?.dock;
  const card = $("#dock-card");
  if (!d || (!d.can_empty && !d.can_wash && !d.can_dry)) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const tank = (label: string, v: string | null) => `<span class="tank ${v && TANK_WARN[v] ? "bad" : ""}"><i></i>${label}</span>`;
  let tanks = "";
  if (d.can_wash) tanks += tank("Clean water", d.clean_water) + tank("Dirty water", d.dirty_water);
  if (d.can_empty) tanks += tank("Dust bag", d.dust_bag);
  const tiles: string[] = [];
  if (d.can_empty) tiles.push(`<button class="dock-btn" data-act="empty_bin">${icon("trash")}<span>Empty bin</span></button>`);
  if (d.can_wash) tiles.push(`<button class="dock-btn" data-act="wash_mop">${icon("waves")}<span>Wash mop</span></button>`);
  if (d.can_dry) tiles.push(`<button class="dock-btn ${d.drying ? "on" : ""}" data-act="${d.drying ? "dry_stop" : "dry_start"}">${icon("sun")}<span>${d.drying ? "Stop drying" : "Dry mop"}</span></button>`);
  card.innerHTML = `<div class="dock-head"><div class="label" id="lbl-dock">${icon("dock")}Dock</div><div class="tank-row">${tanks}</div></div>
    <div class="dock-actions" role="group" aria-labelledby="lbl-dock">${tiles.join("")}</div>`;
}
