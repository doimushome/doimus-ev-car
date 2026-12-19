"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-ev-car — a local EV charging intelligence. It watches the car_charger
// devices the feeder plugins (Daze, OCPP, ...) already publish, estimates the
// car's state of charge from delivered energy + usable battery size, latches
// 80/100% crossings once per session and exposes a virtual intelligence device.
// It never starts, stops or pauses charging: monitoring and alerting only.

const STATUS_ID = "doimus-ev-car";
const CHARGER_TYPE = "car_charger";
const DATA_FILE = "doimus-ev-car.json";
const MODELS_FILE = "ev-models.json";

const DEFAULT_EFFICIENCY = 0.9;
const CHARGING_POWER_W = 100; // above this, energy is considered to flow
const SESSION_RESET_DROP_WH = 500; // Daze session counter reset detection
const TICK_MS = 30000;

// Connector statuses that mean a car is plugged in / a transaction is alive,
// including a paused charge. "available"/"idle"/"offline" are not here.
const SESSION_STATUSES = new Set([
  "charging",
  "paused",
  "waiting_for_ev",
  "preparing",
  "suspendedevse",
  "suspendedev",
  "finishing",
  "occupied",
]);

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "car_display", label: "Car" },
        { type: "value", key: "soc_display", label: "State of charge" },
        { type: "value", key: "energy_display", label: "Energy added" },
        { type: "value", key: "power_display", label: "Power" },
        { type: "value", key: "eta_display", label: "Time to full" },
      ],
    },
    {
      title: "Starting level",
      rows: [
        {
          type: "segment",
          key: "baseline",
          label: "Starting charge when plugged in (if the car cannot report it)",
          options: [
            { label: "25%", value: 25 },
            { label: "50%", value: 50 },
            { label: "75%", value: 75 },
          ],
        },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[EV Charging] ${message}`);
  }
}

// ── small helpers ────────────────────────────────────────────────────────────

function finiteNum(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function normalizeStatus(value) {
  return String(value || "").trim().toLowerCase();
}

function isChargingStatus(status) {
  return normalizeStatus(status) === "charging";
}

function isConnected(values, powerW) {
  if (values && values.outlet_in_use === true) return true;
  if (SESSION_STATUSES.has(normalizeStatus(values && values.connector_status))) return true;
  if (Number.isFinite(powerW) && powerW > CHARGING_POWER_W) return true;
  return false;
}

function formatEta(minutes) {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `~${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `~${h}h ${rem}m` : `~${h}h`;
}

function slug(value) {
  const s = String(value || "car")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "car";
}

// ── persistence (master switch only; cars live in hub config) ───────────────

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

// ── config / cars ────────────────────────────────────────────────────────────

function normalizeCar(c) {
  if (!c || typeof c !== "object") return null;
  const batteryKwh = finiteNum(c.batteryKwh !== undefined ? c.batteryKwh : c.battery_kwh);
  if (batteryKwh === null || batteryKwh <= 0) return null;
  const name = String(c.name || "My EV");
  const brand = c.brand ? String(c.brand) : "";
  const model = c.model ? String(c.model) : "";
  const id = String(c.id || "").trim() || slug(`${brand} ${model} ${name}`);
  return { id, name, brand, model, batteryKwh };
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const efficiencyRaw = finiteNum(cfg.efficiency);
  const efficiency = efficiencyRaw === null
    ? DEFAULT_EFFICIENCY
    : clamp(efficiencyRaw, 0.5, 1);

  const baselineDefaultRaw = finiteNum(cfg.baseline_default_soc);
  const baselineDefaultSoc = baselineDefaultRaw === null
    ? null
    : clamp(baselineDefaultRaw, 0, 100);

  let cars = [];
  if (Array.isArray(cfg.cars)) {
    cars = cfg.cars.map(normalizeCar).filter(Boolean);
  }
  const activeCarId = typeof cfg.active_car_id === "string" && cfg.active_car_id
    ? cfg.active_car_id
    : null;

  // Simple single-car fallback from the generic schema fields.
  if (!cars.length) {
    const batteryKwh = finiteNum(cfg.battery_kwh);
    if (batteryKwh !== null && batteryKwh > 0) {
      cars = [{
        id: "default",
        name: String(cfg.car_name || "My EV"),
        brand: "",
        model: "",
        batteryKwh,
      }];
    }
  }

  return {
    cars,
    activeCarId,
    efficiency,
    baselineDefaultSoc,
    alert80: cfg.alert_at_80 !== false,
    alert100: cfg.alert_at_100 !== false,
  };
}

function activeCar(cfg) {
  const cars = (cfg && cfg.cars) || [];
  if (!cars.length) return null;
  return cars.find((c) => c.id === cfg.activeCarId) || cars[0];
}

// ── device mirror ─────────────────────────────────────────────────────────────

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id) return;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, type: "", values: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.type !== undefined) entry.type = String(device.type);
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (device.state && typeof device.state === "object") {
    entry.values = { ...entry.values, ...device.state };
  }
}

function isChargerEntry(entry) {
  return Boolean(entry) && !entry.virtual && entry.type === CHARGER_TYPE;
}

// ── session tracking ─────────────────────────────────────────────────────────

function newSession(id, now) {
  return {
    id,
    connected: false,
    online: true,
    connectorStatus: "",
    powerW: null,
    realSoc: null,
    sessionEnergyKwh: null,
    lastSessionEnergyWh: null,
    sessionStartCumulativeKwh: null,
    integratedKwh: 0,
    lastSampleAt: now,
    baselineSoc: null,
    alert80: false,
    alert100: false,
    lastAlert: "",
    lastSeen: now,
  };
}

function startSession(s, current) {
  s.sessionStartCumulativeKwh = null;
  s.integratedKwh = 0;
  s.sessionEnergyKwh = null;
  s.baselineSoc = null;
  s.alert80 = false;
  s.alert100 = false;
  s.lastAlert = "";
  const def = finiteNum(current.cfg.baselineDefaultSoc);
  if (def !== null) {
    s.baselineSoc = clamp(def, 0, 100);
  }
}

function updateSession(current, entry) {
  const now = Number(current.now());
  const id = entry.id;
  let s = current.sessions.get(id);
  if (!s) {
    s = newSession(id, now);
    current.sessions.set(id, s);
  }
  const v = entry.values || {};

  if (v.online !== undefined) s.online = v.online !== false;
  if (v.connector_status !== undefined && v.connector_status !== null) {
    s.connectorStatus = String(v.connector_status);
  }
  const powerW = finiteNum(v.power);
  if (powerW !== null) s.powerW = powerW;

  const realSoc = finiteNum(v.soc);
  if (realSoc !== null && realSoc >= 0 && realSoc <= 100) s.realSoc = realSoc;

  const sessionWh = finiteNum(v.session_energy_wh);
  const cumKwh = finiteNum(v.energy);

  const wasConnected = s.connected;
  const connected = isConnected(v, s.powerW);

  // A fresh plug/transaction edge starts a new session.
  if (connected && !wasConnected) startSession(s, current);

  // Daze resets its session energy counter to ~0 on a new session even if the
  // connector status did not visibly leave the charging set.
  if (
    sessionWh !== null &&
    s.lastSessionEnergyWh !== null &&
    sessionWh < s.lastSessionEnergyWh - SESSION_RESET_DROP_WH
  ) {
    startSession(s, current);
  }
  if (sessionWh !== null) s.lastSessionEnergyWh = sessionWh;

  s.connected = connected;

  // Best available delivered energy for the session.
  if (sessionWh !== null) {
    s.sessionEnergyKwh = Math.max(0, sessionWh / 1000);
  } else if (cumKwh !== null) {
    if (s.connected) {
      if (s.sessionStartCumulativeKwh === null) s.sessionStartCumulativeKwh = cumKwh;
      s.sessionEnergyKwh = Math.max(0, cumKwh - s.sessionStartCumulativeKwh);
    }
  } else if (s.connected && s.powerW !== null && s.powerW > CHARGING_POWER_W) {
    // Dumb charger with only an instantaneous power reading: integrate.
    const last = s.lastSampleAt;
    if (last && now > last) {
      const dtHours = (now - last) / 3600000;
      s.integratedKwh += (s.powerW / 1000) * dtHours;
    }
    if (s.integratedKwh > 0) s.sessionEnergyKwh = s.integratedKwh;
  }

  s.lastSampleAt = now;
  s.lastSeen = now;
  return s;
}

function primarySession(current) {
  const ranked = [];
  for (const s of current.sessions.values()) {
    const mirror = current.mirror.get(s.id);
    if (!isChargerEntry(mirror)) continue;
    const charging = s.connected &&
      (isChargingStatus(s.connectorStatus) || (s.powerW !== null && s.powerW > CHARGING_POWER_W));
    let score = 0;
    if (charging) score += 100;
    if (s.connected) score += 50;
    ranked.push({ s, score, lastSeen: s.lastSeen || 0 });
  }
  ranked.sort((a, b) => (b.score - a.score) || (b.lastSeen - a.lastSeen));
  return ranked.length ? ranked[0].s : null;
}

// ── view / state ─────────────────────────────────────────────────────────────

function buildView(current) {
  const enabled = current.enabled;
  const base = {
    on: enabled,
    charging: false,
    online: false,
    connector_status: "unknown",
    car_name: "",
    soc_pct: "",
    baseline_known: false,
    baseline: "",
    energy_added_kwh: "",
    session_energy_kwh: "",
    power_w: 0,
    time_to_target_min: "",
    alert_80: false,
    alert_100: false,
    last_alert: "",
    state: "waiting",
    status_text: "Waiting",
    soc_display: "—",
    energy_display: "—",
    power_display: "—",
    eta_display: "—",
    car_display: "No car selected",
  };

  if (!enabled) {
    base.state = "paused";
    base.status_text = "Paused";
    return { state: base, subtitle: "Paused — charging alerts are off" };
  }

  const s = primarySession(current);
  const cfg = current.cfg;
  const car = activeCar(cfg);

  if (car) {
    base.car_name = car.name;
    base.car_display = car.brand ? `${car.name} · ${car.brand}` : car.name;
  }

  if (!s) {
    base.status_text = "No charger";
    base.state = "waiting";
    return {
      state: base,
      subtitle: "No car charger found — install and sign in to Daze or OCPP",
    };
  }

  base.online = s.online !== false;
  base.connector_status = s.connectorStatus || "unknown";
  base.power_w = s.powerW || 0;
  base.baseline = s.baselineSoc === null ? "" : s.baselineSoc;

  const energyKwh = s.sessionEnergyKwh;
  if (energyKwh !== null && Number.isFinite(energyKwh)) {
    base.energy_added_kwh = round2(energyKwh);
    base.session_energy_kwh = round2(energyKwh);
    base.energy_display = `${round1(energyKwh)} kWh`;
  }
  if (s.powerW > 0) base.power_display = `${round1(s.powerW / 1000)} kW`;

  const batteryKwh = car ? car.batteryKwh : null;
  const efficiency = cfg.efficiency;

  let soc = null;
  let baselineKnown = false;
  let addedPct = null;

  if (s.realSoc !== null) {
    soc = s.realSoc;
    baselineKnown = true;
  } else if (batteryKwh !== null && batteryKwh > 0) {
    if (s.baselineSoc !== null) {
      addedPct = energyKwh !== null ? (energyKwh * efficiency / batteryKwh) * 100 : 0;
      soc = clamp(s.baselineSoc + addedPct, 0, 100);
      baselineKnown = true;
    } else if (energyKwh !== null) {
      addedPct = (energyKwh * efficiency / batteryKwh) * 100;
    }
  }

  base.baseline_known = baselineKnown;

  if (soc !== null) {
    base.soc_pct = Math.round(soc);
    base.soc_display = `${Math.round(soc)}%`;
  } else {
    base.soc_pct = "";
    base.soc_display = baselineKnown ? "—" : "Set starting level";
  }

  // Time to full from current grid power and remaining battery energy.
  let etaMin = null;
  if (soc !== null && batteryKwh > 0 && s.powerW > CHARGING_POWER_W && soc < 99.5) {
    const remainingKwh = ((100 - soc) / 100) * batteryKwh;
    const batteryKw = (s.powerW / 1000) * efficiency;
    if (batteryKw > 0) etaMin = Math.round((remainingKwh / batteryKw) * 60);
  }
  if (etaMin !== null && etaMin > 0) base.eta_display = formatEta(etaMin);

  const charging = s.connected &&
    (isChargingStatus(s.connectorStatus) || (s.powerW !== null && s.powerW > CHARGING_POWER_W));
  base.charging = charging;

  // Threshold latch: once per session, only while enabled.
  if (soc !== null) {
    if (cfg.alert80 && !s.alert80 && soc >= 80) {
      s.alert80 = true;
      s.lastAlert = `Reached about 80% (${Math.round(soc)}%)`;
      log("info", s.lastAlert);
    }
    if (cfg.alert100 && !s.alert100 && soc >= 100) {
      s.alert100 = true;
      s.lastAlert = "Charge complete — about 100%";
      log("info", s.lastAlert);
    }
  }
  base.alert_80 = Boolean(s.alert80);
  base.alert_100 = Boolean(s.alert100);
  base.last_alert = s.lastAlert || "";

  // Short status + plain-language subtitle.
  let statusText;
  let stateName;
  let subtitle;

  if (s.online === false) {
    stateName = "offline";
    statusText = "Offline";
    subtitle = "Charger offline — waiting for it to reconnect";
  } else if (!s.connected) {
    stateName = "idle";
    statusText = "Idle";
    subtitle = "Charger idle — plug in to start a charging session";
  } else if (!charging) {
    stateName = "connected";
    statusText = normalizeStatus(s.connectorStatus) === "paused" ? "Paused" : "Connected";
    subtitle = "Car plugged in — waiting for charging to start or resume";
  } else if (!car || batteryKwh === null) {
    stateName = "charging";
    statusText = "Set battery size";
    subtitle = "Charging — set the car and its usable battery size to estimate charge";
  } else if (soc !== null && baselineKnown) {
    stateName = "charging";
    const pct = Math.round(soc);
    if (s.alert100) statusText = `Charge complete · ${pct}%`;
    else if (s.alert80) statusText = `Reached 80% · ${pct}%`;
    else statusText = `Charging · ${pct}%`;
    const energyPart = energyKwh !== null ? `${round1(energyKwh)} kWh added` : "charging";
    const powerPart = s.powerW > 0 ? `, ${round1(s.powerW / 1000)} kW` : "";
    const etaPart = etaMin ? `, ~${formatEta(etaMin)} to full` : "";
    subtitle = `${car.name}: about ${Math.round(soc)}% — ${energyPart}${powerPart}${etaPart}`;
  } else {
    stateName = "charging";
    statusText = "Charging · set starting level";
    const energyPart = energyKwh !== null ? `${round1(energyKwh)} kWh` : "charging";
    const pctPart = addedPct !== null ? ` (~${round1(addedPct)}% of the battery)` : "";
    subtitle = `Charging started — set the starting charge when you plugged in for accurate 80/100% alerts. So far ${energyPart}${pctPart}.`;
  }

  base.state = stateName;
  base.status_text = statusText;
  return { state: base, subtitle };
}

function publish(current) {
  if (!current || current.stopped) return;
  const { state: patch, subtitle } = buildView(current);
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle && subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "EV Charging",
    type: CHARGER_TYPE,
    capabilities: ["on", "baseline"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "car_charger",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

// ── actions ───────────────────────────────────────────────────────────────────

function testConfig(current) {
  if (!current) return { ok: false, message: "Plugin is not running." };
  if (!current.enabled) {
    return { ok: false, message: "EV charging intelligence is paused — switch it on first." };
  }
  const hasCharger = [...current.mirror.values()].some(isChargerEntry);
  if (!hasCharger) {
    return {
      ok: false,
      message: "No car charger found. Install and sign in to the Daze or OCPP plugin first.",
    };
  }
  const car = activeCar(current.cfg);
  if (!car || !(car.batteryKwh > 0)) {
    return { ok: false, message: "Set your car and its usable battery size (kWh) in the plugin settings." };
  }
  const s = primarySession(current);
  let message = `Watching ${car.name} (${car.batteryKwh} kWh).`;
  if (s && s.connected) {
    const e = s.sessionEnergyKwh;
    message += e !== null ? ` Session energy ${round1(e)} kWh.` : " Charger connected.";
    if (s.realSoc === null && s.baselineSoc === null) {
      message += " Set the starting charge to arm the 80/100% alerts.";
    }
  } else {
    message += " Charger idle.";
  }
  return { ok: true, message };
}

function listModels() {
  let models;
  try {
    models = JSON.parse(fs.readFileSync(path.join(__dirname, MODELS_FILE), "utf8"));
  } catch {
    return { ok: false, message: "Built-in car model list is unavailable." };
  }
  return { ok: true, models };
}

function applyBaseline(current, rawSoc, chargerId) {
  if (!current) return { ok: false, message: "Plugin is not running." };
  const soc = finiteNum(rawSoc);
  if (soc === null || soc < 0 || soc > 100) {
    return { ok: false, message: "Starting level must be a number between 0 and 100." };
  }
  let s = null;
  if (chargerId) {
    s = current.sessions.get(String(chargerId));
  } else {
    s = primarySession(current);
  }
  if (!s || !s.connected) {
    return { ok: false, message: "No active charging session to set the starting level for." };
  }
  s.baselineSoc = soc;
  publish(current);
  log("info", `Starting charge set to ${Math.round(soc)}% for ${s.id}`);
  return {
    ok: true,
    message: `Starting charge set to ${Math.round(soc)}%.`,
    soc,
    chargerId: s.id,
  };
}

// ── lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  state = {
    api,
    cfg,
    mirror: new Map(),
    sessions: new Map(),
    enabled: readEnabled(),
    subtitle: "Waiting for chargers",
    timer: null,
    disposers: [],
    stopped: false,
    now: () => Date.now(),
  };

  const initial = buildView(state);
  state.subtitle = initial.subtitle;
  api.registerDevice(statusDevice(initial.state, initial.subtitle));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID) return;
      if (key === "baseline") {
        applyBaseline(current, value);
        return;
      }
      if (key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      publish(current);
      log("info", current.enabled ? "Enabled from the app" : "Paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction(async (action, params) => {
      const current = state;
      if (action === "testConfig") return testConfig(current);
      if (action === "ev.listModels") return listModels();
      if (action === "ev.setBaseline") {
        return applyBaseline(current, params && params.soc, params && params.chargerId);
      }
      throw new Error(`unknown action: ${action}`);
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      for (const entry of current.mirror.values()) {
        if (isChargerEntry(entry)) updateSession(current, entry);
      }
      publish(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      if (id === STATUS_ID) return; // ignore our own virtual device echo
      noteMirror(current, event);
      const entry = current.mirror.get(id);
      if (!isChargerEntry(entry)) return;
      updateSession(current, entry);
      publish(current);
    }),
  );

  api.subscribeDeviceEvents();

  state.timer = setInterval(() => {
    const current = state;
    if (!current || current.stopped) return;
    for (const entry of current.mirror.values()) {
      if (isChargerEntry(entry)) updateSession(current, entry);
    }
    publish(current);
  }, TICK_MS);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

// Test seams (prefixed; never used by the hub).
function __tick() {
  if (state) publish(state);
}
function __setNow(fn) {
  if (state) state.now = fn || (() => Date.now());
}
function __status() {
  if (!state) return null;
  return {
    enabled: state.enabled,
    cars: state.cfg.cars.length,
    activeCarId: activeCar(state.cfg) ? activeCar(state.cfg).id : null,
    sessions: [...state.sessions.values()].map((s) => ({
      id: s.id,
      connected: s.connected,
      alert80: s.alert80,
      alert100: s.alert100,
      energyKwh: s.sessionEnergyKwh,
    })),
    primaryId: primarySession(state) ? primarySession(state).id : null,
    subtitle: state.subtitle,
  };
}
function __session(id) {
  if (!state) return null;
  return state.sessions.get(id) || null;
}
function __primary() {
  return state ? primarySession(state) : null;
}

module.exports = {
  start,
  setConfig,
  stop,
  __tick,
  __setNow,
  __status,
  __session,
  __primary,
};
