"use strict";

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-ev-car";
const BASE = { battery_kwh: 60, efficiency: 0.9, alert_at_80: true, alert_at_100: true };

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;
before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-car-test-"));
  process.env.DOIMUS_DATA = dataDir;
});
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

// Fake hub API: single handler slots with real disposers; subscribing replays
// the snapshot immediately, as the hub does.
function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    subscribeCount: 0,
    handlers: { command: null, action: null, snapshot: null, event: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    onCommand: slot("command"),
    onAction: slot("action"),
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    subscribeDeviceEvents: () => {
      h.subscribeCount++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  return h;
}

function charger(over = {}) {
  const { id, name, type, room, capabilities, state } = over;
  return {
    id: id || "daze-1",
    name: name || "Daze Charger",
    type: type || "car_charger",
    room: room || "Garage",
    capabilities: capabilities || [
      "on", "online", "power", "session_energy_wh", "energy",
      "connector_status", "outlet_in_use",
    ],
    state: {
      online: true,
      on: true,
      outlet_in_use: true,
      connector_status: "charging",
      power: 7400,
      session_energy_wh: 0,
      ...(state || {}),
    },
  };
}

const event = (deviceId, state) => ({ deviceId, state });

function boot(config = BASE, devices = [charger()]) {
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual intelligence device", () => {
  test("registers one intelligence card with read-only rows and an on switch", () => {
    const h = boot();
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.type, "car_charger");
    assert.deepStrictEqual(card.capabilities, ["on", "baseline"]);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    const keys = card.metadata.ui.sections[0].rows.map((r) => r.key);
    assert.deepStrictEqual(keys, [
      "status_text", "car_display", "soc_display",
      "energy_display", "power_display", "eta_display",
    ]);
    const st = h.status();
    assert.strictEqual(st.charging, true);
    assert.strictEqual(st.baseline_known, false);
    assert.strictEqual(st.soc_pct, "");
    plugin.stop();
  });

  test("ignores its own virtual device echo", () => {
    const self = {
      id: STATUS_ID,
      name: "EV Charging",
      type: "car_charger",
      metadata: { virtual: true, kind: "intelligence" },
      capabilities: ["on"],
      state: { on: true },
    };
    const h = boot(BASE, [self]);
    assert.strictEqual(plugin.__status().sessions.length, 0);
    assert.strictEqual(plugin.__status().primaryId, null);
    assert.strictEqual(h.status().status_text, "No charger");
    h.emit(event(STATUS_ID, { on: false })); // must be a safe no-op
    assert.strictEqual(plugin.__status().sessions.length, 0);
    plugin.stop();
  });

  test("without a battery size it asks for setup and testConfig fails", async () => {
    const h = boot({ efficiency: 0.9 });
    assert.strictEqual(h.status().car_display, "No car selected");
    assert.match(h.subtitle(), /battery size/);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /battery size/);
    plugin.stop();
  });
});

describe("SoC estimation", () => {
  test("baseline plus Daze session energy estimates charge", async () => {
    const h = boot();
    const set = await h.action("ev.setBaseline", { soc: 40 });
    assert.strictEqual(set.ok, true);
    assert.strictEqual(set.chargerId, "daze-1");
    assert.strictEqual(h.status().soc_pct, 40);

    h.emit(event("daze-1", { session_energy_wh: 12000, power: 7400 }));
    const st = h.status();
    assert.strictEqual(st.energy_added_kwh, 12);
    assert.strictEqual(st.baseline_known, true);
    assert.strictEqual(st.soc_pct, 58); // 40 + 12*0.9/60*100 = 58
    plugin.stop();
  });

  test("multiple cars use the active profile capacity", async () => {
    const config = {
      efficiency: 0.9,
      cars: [
        { id: "fiat", name: "500e", brand: "Fiat", model: "500e", batteryKwh: 37 },
        { id: "tesla", name: "Model 3", brand: "Tesla", model: "Model 3", batteryKwh: 60 },
      ],
      active_car_id: "tesla",
    };
    const h = boot(config);
    assert.strictEqual(plugin.__status().cars, 2);
    assert.strictEqual(plugin.__status().activeCarId, "tesla");
    await h.action("ev.setBaseline", { soc: 40 });
    h.emit(event("daze-1", { session_energy_wh: 12000 }));
    assert.strictEqual(h.status().soc_pct, 58); // 60 kWh active battery, not 37
    plugin.stop();
  });

  test("a real SoC from the charger is used directly with no baseline", () => {
    const h = boot(BASE, [charger({ state: { soc: 55 } })]);
    const st = h.status();
    assert.strictEqual(st.soc_pct, 55);
    assert.strictEqual(st.baseline_known, true);
    plugin.stop();
  });

  test("OCPP cumulative energy register yields session delta", () => {
    const ocpp = charger({
      id: "ocpp-1",
      name: "OCPP Charger",
      state: { session_energy_wh: null, energy: 1000.0, power: 7000 },
    });
    const h = boot(BASE, [ocpp]);
    h.emit(event("ocpp-1", { energy: 1012.0, power: 7000 }));
    const st = h.status();
    assert.strictEqual(st.energy_added_kwh, 12);
    assert.strictEqual(st.power_display, "7 kW");
    plugin.stop();
  });

  test("a power-only charger integrates energy over time", () => {
    const dumb = charger({
      state: { session_energy_wh: null, energy: null, power: 7400 },
    });
    const h = boot(BASE, [dumb]);
    const T0 = Date.parse("2026-12-17T12:00:00Z");
    plugin.__setNow(() => T0);
    // deterministic disconnect/reconnect at T0 starts a fresh integrated session
    h.emit(event("daze-1", {
      connector_status: "Available", outlet_in_use: false, on: false, power: 0,
      session_energy_wh: null, energy: null,
    }));
    h.emit(event("daze-1", {
      connector_status: "Charging", outlet_in_use: true, on: true, power: 7400,
      session_energy_wh: null, energy: null,
    }));
    plugin.__setNow(() => T0 + 3600000); // one hour later
    h.emit(event("daze-1", { power: 7400 }));
    assert.strictEqual(h.status().energy_added_kwh, 7.4); // 7.4 kW * 1 h
    plugin.stop();
  });
});

describe("threshold alerts and session reset", () => {
  test("latches 80 and 100 once, then resets baseline and alerts on a new session", async () => {
    const h = boot();
    await h.action("ev.setBaseline", { soc: 40 });

    h.emit(event("daze-1", { session_energy_wh: 27000 })); // ~80.5%
    let st = h.status();
    assert.strictEqual(st.alert_80, true);
    assert.match(st.last_alert, /80%/);
    const alertMsg80 = st.last_alert;

    h.emit(event("daze-1", { session_energy_wh: 27500 })); // still above 80
    assert.strictEqual(h.status().last_alert, alertMsg80); // latch: no re-fire
    assert.strictEqual(plugin.__session("daze-1").alert80, true);

    h.emit(event("daze-1", { session_energy_wh: 40000 })); // ~100%
    st = h.status();
    assert.strictEqual(st.alert_100, true);
    assert.match(st.last_alert, /100%|full/);

    // unplug / idle
    h.emit(event("daze-1", {
      connector_status: "idle", outlet_in_use: false, on: false, power: 0,
      session_energy_wh: 40000,
    }));
    // plug back in with a reset session counter
    h.emit(event("daze-1", {
      connector_status: "charging", outlet_in_use: true, on: true, power: 1000,
      session_energy_wh: 0,
    }));

    st = h.status();
    assert.strictEqual(st.baseline_known, false);
    assert.strictEqual(st.alert_80, false);
    assert.strictEqual(st.alert_100, false);
    const s = plugin.__session("daze-1");
    assert.strictEqual(s.alert80, false);
    assert.strictEqual(s.alert100, false);
    assert.strictEqual(s.baselineSoc, null);

    const again = await h.action("ev.setBaseline", { soc: 30 });
    assert.strictEqual(again.ok, true);
    plugin.stop();
  });

  test("setBaseline rejects an invalid level or an inactive session", async () => {
    const h = boot();
    const bad = await h.action("ev.setBaseline", { soc: 140 });
    assert.strictEqual(bad.ok, false);
    assert.match(bad.message, /0 and 100/);

    h.emit(event("daze-1", {
      connector_status: "idle", outlet_in_use: false, on: false, power: 0,
    }));
    const inactive = await h.action("ev.setBaseline", { soc: 50 });
    assert.strictEqual(inactive.ok, false);
    assert.match(inactive.message, /No active charging session/);
    plugin.stop();
  });
});

describe("starting level prompt", () => {
  test("a default starting level is used without asking", () => {
    const h = boot({ ...BASE, baseline_default_soc: 40 });
    const st = h.status();
    assert.strictEqual(st.baseline_known, true);
    assert.strictEqual(st.soc_pct, 40);
    assert.strictEqual(st.baseline, 40);
    assert.match(st.status_text, /Charging/);
    assert.ok(!/Set starting level/.test(st.status_text));
    plugin.stop();
  });

  test("the baseline command sets the estimate on an active session", () => {
    const h = boot();
    h.command(STATUS_ID, "baseline", 50);
    const st = h.status();
    assert.strictEqual(st.baseline, 50);
    assert.strictEqual(st.baseline_known, true);
    assert.strictEqual(st.soc_pct, 50);

    h.emit(event("daze-1", { session_energy_wh: 6000, power: 7400 }));
    const after = h.status();
    assert.strictEqual(after.soc_pct, 59); // 50 + 6*0.9/60*100 = 59
    plugin.stop();
  });
});

describe("actions and master switch", () => {
  test("ev.listModels returns the curated brand list", async () => {
    const h = boot();
    const r = await h.action("ev.listModels");
    assert.strictEqual(r.ok, true);
    assert.ok(Array.isArray(r.models.brands));
    const fiat = r.models.brands.find((b) => b.brand === "Fiat");
    assert.ok(fiat);
    assert.ok(fiat.models.some((m) => m.name === "500e" && m.batteryKwh > 0));
    plugin.stop();
  });

  test("testConfig reports a ready setup", async () => {
    const h = boot();
    const r = await h.action("testConfig");
    assert.strictEqual(r.ok, true);
    assert.match(r.message, /Watching/);
    plugin.stop();
  });

  test("the on switch persists and pauses the intelligence", () => {
    const h = boot();
    h.command(STATUS_ID, "on", false);
    plugin.__tick();
    assert.strictEqual(h.status().on, false);
    assert.match(h.subtitle(), /Paused/);
    const file = path.join(dataDir, "doimus-ev-car.json");
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).enabled, false);

    h.command(STATUS_ID, "on", true);
    plugin.__tick();
    assert.strictEqual(h.status().on, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).enabled, true);
    plugin.stop();
  });

  test("stop clears handlers and silences events", () => {
    const h = boot();
    assert.strictEqual(plugin.__status().enabled, true);
    plugin.stop();
    assert.strictEqual(plugin.__status(), null);
    assert.strictEqual(h.handlers.command, null);
    assert.strictEqual(h.handlers.action, null);
    assert.strictEqual(h.handlers.snapshot, null);
    assert.strictEqual(h.handlers.event, null);
    h.emit(event("daze-1", { power: 1 })); // must not throw
  });
});
