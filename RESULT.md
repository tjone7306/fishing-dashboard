# x-web-scripts-tests (AGY): Refresh pipeline script offline tests & minimal bug fixes

- **Worktree:** `/Users/tim/dev/x-web-scripts-tests-1215-agy`
- **Branch:** `web/scripts-tests-1215-agy` (from `origin/main` at `41b8aaf`)
- **Scope:** Thorough offline tests (zero network, saved upstream fixtures, monkeypatched fetches) for `scripts/refresh.py`, `scripts/emit_lakes_json.py`, `scripts/emit_guides_json.py`, `scripts/emit_watershed_json.py`, `scripts/wind.py`, `scripts/satellite.py` (plus `scripts/sync_copperstate_sale.py`), and minimal fixes for real bugs found during audit.
- **No live refresh / no regenerated data:** Never ran the real refresh against the network, never modified or committed regenerated `index.html`, `lakes.json`, `guides.json`, `watershed.json`, `sat/status.json`, or `scripts/data/nws_stations.json`. No Xcode, no deploy/publish, no live/paid API calls.

## Commits

1. `dec599f` — Fix outage preservation, `below_full_ft` sign, emit determinism, and parser edge cases (`scripts/emit_lakes_json.py`, `scripts/refresh.py`, `scripts/emit_watershed_json.py`, `scripts/wind.py`, `scripts/satellite.py`)
2. `52caa52` — Add 15 saved upstream fixtures under `tests/fixtures/scripts/` and offline parsing, unit conversion, water level/flow, air-temp honesty, and sale-sync tests (`tests/test_scripts_upstream_parsing.py`, `tests/test_scripts_units_levels_airtemp.py`)
3. `5c24d6c` — Add offline outage, `emit_lakes_json.py` determinism, `emit_guides_json.py`, `emit_watershed_json.py`, `wind.py`, and `satellite.py` tests (`tests/test_scripts_outages_and_determinism.py`, `tests/test_scripts_wind.py`, `tests/test_scripts_satellite.py`)
4. This commit — `RESULT.md`

## Tests Added (64 new offline tests; 147 total passing)

### Saved upstream fixtures (`tests/fixtures/scripts/`, 15 files)
- `cap_opslakepleasant.json` — CAP AquaPortal JSON (`LP_Elev`, `LP_PercentFull`, `LP_Volume`, `PP_Flow`, `RiverOutletFlow`, `LP_SurfaceArea`, `RecordTime`)
- `srp_dwr.html` — SRP Daily Water Report HTML (`reportDate`, 6 reservoirs + system totals + year-ago + flows table with `0`, commas, empty spacer cell, and `n/r`)
- `usace_alamo_elev.json`, `usace_alamo_stor.json` — USACE SPL CWMS CDA timeseries with interleaved and trailing `null` entries
- `nws_forecast.json`, `nws_hourly.json`, `nws_gridpoint.json` — NWS PSR 7-day forecast, hourly forecast, and `skyCover` durations (`PT6H`, `PT7H`, `P1D`, `P1DT2H`, plus `null` value)
- `kphx_metar.txt` — 28-hour raw KPHX METAR series (altimeter trend, `00/M05`, calm `00000KT`, variable `VRB04KT`, gust `24012G20KT`, non-KPHX noise)
- `usno_oneday.json` — USNO RSTT sun/moon JSON
- `weather_json.json` — `b4ufish-data` schema v1 7-lake weather feed (observed temp/station/distance, stale obs, null obs, afternoon null `hi_f`, null `wind_dir`, multi-part NWS `short` phrases)
- `nws_points.json`, `nws_stations_list.json`, `nws_station_obs.json` — NWS GeoJSON for `wind.py` (`km_h-1`, `m_s-1`, `kt`, QC `V`/`Q`/`X`, null gusts, variable direction, hourly bucket gaps)
- `stac_earth_search.json`, `stac_planetary_computer.json` — Sentinel-2 L2A STAC search responses (multi-tile acquisitions, reprocessed tile deduplication by `updated`, high/low cloud, `earthsearch:boa_offset_applied`, processing baseline `<4.0` vs `>=4.0`)

### New test files (5 files, all stdlib `unittest`, zero network)
- `tests/test_scripts_upstream_parsing.py` (16 tests): `get_cap`, `get_srp`, `get_usace`, `nws_local`, `parse_metar`, `baro`, `usno`, `fetch_weather_json`, `daily_from_weather`, and end-to-end `build_bs` against saved fixtures.
- `tests/test_scripts_units_levels_airtemp.py` (12 tests): wind/METAR unit conversions and QC filters, 8/16-point compass boundaries, `nws_to_wmo` table + `"then"` + `"Slight Chance"` + sky-cover fallbacks, Alamo conservation vs target vs flood-pool edge cases, zero vs missing inflow/outflow and Roosevelt partial-gauge handling, level-note auto-hide, air temperature honesty (`B4UAirNow` on saved `weather_json.json` via Node: time + station or `"forecast"`, forecast-only sky, `0°`/`-5°`, malformed inputs, zero mentions of water temperature in public pages/JSON), and `sync_copperstate_sale.bar_state`.
- `tests/test_scripts_outages_and_determinism.py` (17 tests): end-to-end `refresh.main()` outages on isolated temp copies (next-day CAP, SRP, and USACE outages; Alamo `"at full"` card outage without `prev_doc`; all-7-sources abort; `build_bs` abort; NWS local failure; `lake_dailies` fresh vs expired prev reuse; `public_forbidden_hits`), byte-for-byte determinism of `emit_lakes_json.py` (`emit` + `add_extras` + CLI across wall-clock/timezone), `below_full_ft` card sign table, `parse_badge_asof` year rollover, `fishing_today` sanitization, `ramps.json`/`validate` rejections, plus `emit_guides_json.py` and `emit_watershed_json.py`.
- `tests/test_scripts_wind.py` (8 tests): station discovery/sorting/caching, `fetch_obs` units & QC, `sustained_hours` & `history_12h` bucketing/gaps/North wraparound, `windward()` downwind bank proof on synthetic square lake + point-budget verification on real `scripts/data/shorelines.json`, station fallback & shared `obs_cache` deduplication, forecast fallback, calm wind, 6-hour outage retention vs expiry, and `wind_text`.
- `tests/test_scripts_satellite.py` (11 tests): runs both with real geo deps and in stdlib-only Python (self-contained shims installed only when `numpy`/`rasterio`/`PIL`/`requests` are absent and restored on teardown). Covers `EarthSearch`/`PlanetaryComputer` (`scene_ok`, `href`, SAS token cache, BOA `scale_offset`), `group_scenes`, `lake_bbox`, `Grid`, `check_shorelines` on real `scripts/data/shorelines.json`, `erode`/`mosaic`/`scl_check`, `clarity` NDTI classes & rejection guards (`glint`, `low signal`, `clouds`, `too few water pixels`, all-NaN NIR), `encode_capped` quality/downscale ladder, `process_lake` provider fallback + total outage preservation + idempotency, `cleanup`, `skipped_list`, `stale_cause`, `previous_run`, `staleness_report`, and per-lake failure isolation in `main()`.

## Real Bugs Found & Minimal Fixes Applied

1. **`scripts/emit_lakes_json.py` — `below_full_ft` sign inversion & `"at full"` abort:**
   - Cards display below-full with a minus sign (`−23.63`, `−26.3 ft below full`) and above-full with `+` (`+4.42`), while `lakes.json` defines `below_full_ft` as positive = below, negative = above. `emit()` parsed `−23.63` as `-23.63` (inverting all 6 CAP/SRP lakes whenever their source failed or `emit_lakes_json.py` ran standalone) and parsed Alamo `"at full"` as `None` (causing `refresh.py` to abort on a USACE outage).
   - **Fix:** Parse `"at full"` as `0.0`, map `−`/`-` (or `"below"`) to positive and `+` (or `"above"`) to negative, and avoid `-0.0`.
2. **`scripts/refresh.py` — Upstream outage timestamp fabrication, `is_live` & Alamo fields lost:**
   - When CAP or USACE failed on a subsequent day, `asof_iso` lacked the failed lake so `emitter.emit()` parsed the old card badge (`"live 12:16 PM"` or `"USACE · today"`) against *today's* date — fabricating today's date as `data_as_of` and losing timestamps/seconds. A failed CAP run also kept `is_live: true`, and a failed USACE run dropped Alamo's 4 contract fields (`percent_of_target_raw`, `target_pool_ft`, `conservation_pool_ft`, `pct_of_conservation`) and degraded `below_full_ft` to 1 decimal.
   - **Fix:** Reuse `prev_doc`'s `data_as_of` (in `asof_iso`), exact `below_full_ft` (when elevation matches), and Alamo's 4 conservation/target fields for failed sources, and set `is_live = False` whenever `k in failed`.
3. **`scripts/emit_lakes_json.py` — Non-deterministic wall-clock `now` in `emit()`:**
   - `emit()` derived `today` and `generated` from `bs-data` but computed `flows.stale` using wall-clock `datetime.now().astimezone()` (host timezone dependent).
   - **Fix:** Accept optional `now: datetime | None = None` and default to the aware timestamp parsed from `generated` (falling back to wall clock only if `generated` is missing/naive).
4. **`scripts/refresh.py` — `build_bs()` ISO 8601 day-only `P1D` skyCover duration off-by-one & null crash:**
   - `hrs = ... if "H" in dur else 1` turned `"P1D"` into 25 hours instead of 24, bleeding into the next day; a `null` `skyCover` value crashed `sum(clouds)`.
   - **Fix:** Default `hrs` to `0`, iterate `(days * 24 + hrs) or 1`, and skip `v.get("value") is None`.
5. **`scripts/refresh.py` — `alamo_rel_txt()` / `alamo_full_txt()` rendered `"+0.0 ft above ..."`:**
   - `if below < 0:` ran before `if abs(below) < 0.05:`, rendering `-0.02` as `"+0.0 ft above target"` / `"+0.0 ft above full"` instead of `"at target"` / `"at full"`.
   - **Fix:** Check `if abs(below) < 0.05:` first.
6. **`scripts/refresh.py` — `get_cap()` aware/UTC `RecordTime` & `parse_metar()` EOL temp:**
   - `get_cap()` used `.replace(tzinfo=MST)` unconditionally (shifting aware `Z` timestamps by 7h); fixed to convert aware timestamps with `.astimezone(MST)`.
   - `parse_metar()` now accepts optional `now=None` for deterministic month-rollover testing and matches `temp/dewpoint` at end-of-line as well as space-terminated.
7. **`scripts/emit_watershed_json.py` — UTC-aware `now` date & monkeypatchable `OUT`:**
   - `_cap_basin()` now converts `now` to Phoenix `TZ` before `.date()` when `cap["asof"]` is `None`.
   - `load_prev(path=None)` and `emit(..., path=None)` resolve `OUT` at call time instead of import time.
8. **`scripts/wind.py` — Negative speed guard & optional `now`:**
   - `to_mph()` rejects negative speeds (`v < 0 -> None`), and `compute_all()` accepts optional `now` for deterministic outage tests.
9. **`scripts/satellite.py` — All-NaN NIR guard in `clarity()`:**
   - If all water pixels have NIR DN == 0 (all NaN), `np.nanmedian` returned `NaN`, bypassing glint rejection and writing invalid JSON `NaN`. Now filters finite NIR values and returns `reason="low signal"` with `nir_median=None`.

## Non-Blocking Observations (Not Changed)

- `scripts/satellite.py`: `PlanetaryComputer.scene_ok` treats missing `eo:cloud_cover` as `0` (passing to `scl_check`), whereas `EarthSearch.scene_ok` drops items without `eo:cloud_cover`. Documented by test, left as-is.
- `scripts/refresh.py`: `_badge_item` formats multi-day tournament spans as `f"{a.day}–{b.day}"` (e.g., `"31–1"` across a month boundary). Minor display edge case, left untouched.
- `scripts/refresh.py`: `get_srp()` strips empty `<td>` cells in the flows table (`cells = [c for c in cells if c != ""]`), which accommodates SRP spacer columns but assumes real missing values use `n/r`/`-`. Left untouched to preserve live SRP HTML compatibility.
- Local Mac mini Python 3.15 has no `numpy`/`rasterio`/`PIL`/`requests`/`shapely` installed; `tests/test_scripts_satellite.py` uses in-test pure-Python shims only when those packages are absent and automatically uses the real packages when present (e.g., in GitHub Actions `satellite.yml`).

## Verification

| Check | Result |
|---|---|
| `python3 -m unittest discover -s tests` | **147 tests, OK** (83 existing + 64 new) |
| `tests/test_scripts_*.py` with `socket.socket.connect` blocked + `-W default` | **64 tests, OK**, 0 warnings, 0 network attempts |
| `python3 scripts/emit_watershed_json.py --selftest` | `selftest OK (719 bytes)` |
| `python3 scripts/emit_guides_json.py --check` | `guides.json is up to date` (exit 0) |
| `python3 scripts/sync_copperstate_sale.py --check` | `sync_copperstate_sale: in sync (active=False)` (exit 0) |
