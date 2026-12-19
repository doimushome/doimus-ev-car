# doimus-ev-car

Local EV charging intelligence for [Doimus](https://doimus.com). It watches the car
chargers you already have (the `doimus-daze` and `doimus-ocpp` plugins, or any
`car_charger` device), estimates how full the car is from the energy delivered and the
car's usable battery size, and exposes an 80% / 100% alert state the hub can push on.

It is a **virtual intelligence** plugin: it introduces no new physical device. It
subscribes to charger events, keeps one virtual `car_charger` device marked
`metadata.kind = "intelligence"`, and the Doimus app renders it in the Intelligence tab.

## How it works

- Charger feeders publish `power` (W), `session_energy_wh` (Daze), cumulative `energy`
  kWh (OCPP), `connector_status`, `on` and `outlet_in_use`. If a feeder ever publishes a
  real `soc` (0–100), it is used directly and no starting level is asked.
- Otherwise the session energy is turned into a charge percentage:

  ```
  energyToBatteryKwh = sessionDeliveredKwh * efficiency
  addedPct          = energyToBatteryKwh / usableBatteryKwh * 100
  soc               = startingSoc + addedPct
  ```

- For older cars that cannot report a starting charge, the app can set the approximate
  level for the current session through the `ev.setBaseline` action (quick choices
  25 / 50 / 75%). The baseline is per charging session and is asked again after a
  disconnect. Without a baseline the plugin still reports energy added, but it does not
  claim an absolute percentage or arm the 80/100 alerts.
- Threshold crossings are latched once per session (`alert_80`, `alert_100`,
  `last_alert`). Push delivery itself goes through the hub automation engine and the
  existing push relay — this plugin has no direct push permission.

## Cars and battery size

The simple setup is a car name and a usable battery capacity (`battery_kwh`). Multiple
named cars and the active selection are stored in `cars` / `active_car_id` and managed by
the app's EV sheet (brand → model picker from `ev-models.json`, plus a free name/kWh
field when the car is not listed). The manual capacity always wins.

`ev-models.json` is a small, owned, hand-maintained quick-pick list. Capacities are
approximate and editable; it is not a live database and nothing is scraped. A verified
open dataset (for example a CC0 Wikidata snapshot) can replace or extend it later
without changing the app contract.

## Actions

- `testConfig` — hub/plugin health check.
- `ev.listModels` — returns the curated brand/model/capacity list.
- `ev.setBaseline` — `{ "soc": 40, "chargerId": "optional" }`, sets the starting charge
  for the active charging session.

## Config

See `config.schema.json`. Defaults: efficiency `0.9`, alerts at 80% and 100% on. Optional `baseline_default_soc` (0-100) is used as the starting level for cars that cannot report it; leave it empty to be asked each charge. The
master switch is the virtual device's `on` control and persists in the plugin data file.

## Development

```bash
npm test
```

No runtime dependencies. State file: `$DOIMUS_DATA/doimus-ev-car.json` (master switch
only); car profiles live in the hub plugin config.

## License

MIT — see [LICENSE.md](LICENSE.md).
