/* Moon planner panel: renders moon.js's plan for the active observer.
 *
 * Loads lazily. Astronomy Engine (~100 KB) is only imported the first
 * time someone opens the <details> panel, so it costs nothing for
 * visitors who only want satellites.
 *
 * Time zone: times are shown in the OBSERVER's zone, not the browser's.
 * Planning a trip to Cabo from Florida should show Cabo wall-clock times,
 * and "sunset to 2 AM" means 2 AM where the beach is. The zone comes from
 * Open-Meteo's timezone=auto lookup (same free, keyless, CORS-open
 * service app.js already uses for cloud cover). If that fails, it falls
 * back to the browser's zone and says so on screen.
 *
 * Privacy: the observer's coordinates go only to Open-Meteo (already the
 * case for cloud cover) and are never sent to this project's API. Same
 * rule as pass prediction since Phase 3.
 */

import { createMoonPlanner, OCEAN_ARCS, buildIcs, compassPoint, cloudOutlook } from "./moon.js";
import { createTransitFinder } from "./transit.js";

// Pinned, same as satellite.js in app.js. Bump deliberately, and re-run
// the planner check (Dec 23 2026 Fort Lauderdale: moonrise 5:13 PM ET,
// bearing 59 deg) after any bump.
const ASTRONOMY_ENGINE_URL = "https://cdn.jsdelivr.net/npm/astronomy-engine@2.1.19/+esm";

const SETTINGS_KEY = "sattrack-moon-settings";
const DEFAULT_SETTINGS = { arc: "east", count: 6 };

function loadSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return { ...DEFAULT_SETTINGS, ...(parsed || {}) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Private mode or blocked storage. Settings just won't stick.
  }
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// One Open-Meteo call per location gives both the observer's time zone
// (timezone=auto) and 16 days of hourly cloud cover for the go/no-go line.
// timeformat=unixtime keeps the hourly times as real instants, whatever
// zone comes back. Cached ~1 h (forecasts update hourly) and keyed to
// ~1 km, so small GPS jitter between calls doesn't re-fetch.
const SITE_TTL_MS = 60 * 60_000;
const siteCache = new Map();
async function lookupSite(lat, lon) {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = siteCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < SITE_TTL_MS) return cached;
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&hourly=cloud_cover,cloud_cover_low&forecast_days=16` +
      `&timezone=auto&timeformat=unixtime`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { timezone, hourly } = await res.json();
    // Validate before trusting it: Intl throws RangeError on an unknown zone.
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    const site = { timeZone: timezone, hourly, fetchedAt: Date.now() };
    siteCache.set(key, site);
    return site;
  } catch (err) {
    console.warn("moon planner: Open-Meteo lookup failed, using browser zone, no clouds", err);
    return null;
  }
}

const CLOUD_TEXT = {
  clear: "looks clear",
  iffy: "iffy",
  blocked: "likely hidden",
};

// The go/no-go line for a rated night: clouds at the moment that matters
// (the evening moonrise, or the dawn moonset on a west-facing beach).
function cloudLine(night, hourly) {
  const evening = night.eveningRise && night.riseOverOcean;
  const at = evening ? night.moonrise : night.moonset;
  if (!at) return null;
  const outlook = cloudOutlook(hourly, at);
  if (!outlook) {
    return el("span", "moon-line moon-dim", "Cloud forecast shows up ~16 days out");
  }
  const line = el("span", `moon-line moon-cloud moon-cloud-${outlook.verdict}`);
  line.append(el("strong", null, `Clouds: ${CLOUD_TEXT[outlook.verdict]}`));
  line.append(document.createTextNode(
    ` (low ${outlook.low}%` +
    (outlook.total != null ? `, total ${outlook.total}%` : "") +
    ` at ${evening ? "moonrise" : "moonset"})` +
    (outlook.longRange ? " · long-range, check again closer in" : "")));
  return line;
}

function fmtTime(date, timeZone) {
  return date.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
}

function fmtDay(date, timeZone) {
  return date.toLocaleDateString("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" });
}

function gapText(min) {
  if (Math.abs(min) < 2) return "at sunset";
  const abs = Math.abs(min);
  const span = abs >= 60 ? `${Math.floor(abs / 60)}h ${abs % 60}m` : `${abs} min`;
  return min < 0 ? `${span} before sunset` : `${span} after sunset`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function downloadIcs(filename, ics) {
  const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const ISS_TRANSIT_DAYS = 14; // past this, the ISS orbit is too uncertain
const ISS_TRANSIT_MAX_KM = 250; // roughly a 2-3 hour drive

function fmtSeconds(date, timeZone) {
  return date.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/**
 * @param {object} [deps]
 * @param {object} [deps.satellite] satellite.js module (app.js already loads it)
 * @param {() => object|null} [deps.getIssSatrec] current ISS satrec, or null
 *   before the catalog has loaded
 */
export function createMoonPanel({ satellite = null, getIssSatrec = () => null } = {}) {
  const root = document.getElementById("moon-planner");
  const arcSelect = document.getElementById("moon-arc");
  const countSelect = document.getElementById("moon-count");
  const statusEl = document.getElementById("moon-status");
  const listEl = document.getElementById("moon-list");
  const issStatusEl = document.getElementById("moon-iss-status");
  const issListEl = document.getElementById("moon-iss-list");

  const settings = loadSettings();
  arcSelect.value = settings.arc in OCEAN_ARCS ? settings.arc : DEFAULT_SETTINGS.arc;
  countSelect.value = String(settings.count);

  let observer = null; // { lat, lon }
  let libPromise = null;
  let renderSeq = 0; // drops stale renders when inputs change mid-flight
  let lastZone = browserZone;

  function astronomy() {
    libPromise ??= import(ASTRONOMY_ENGINE_URL);
    return libPromise;
  }
  const planner = () => astronomy().then((A) => createMoonPlanner(A));

  function issItem(ev, timeZone) {
    const li = el("li", `moon-night ${ev.transit ? "moon-best" : "moon-good"}`);
    const head = el("div", "moon-night-head");
    head.append(el("strong", null, `${fmtDay(ev.time, timeZone)}, ${fmtSeconds(ev.time, timeZone)}`));
    head.append(el("span", `moon-badge${ev.transit ? " moon-badge-best" : ""}`,
      ev.transit ? "From your spot!" : `${Math.round(ev.offsetKm)} km ${ev.centerline.compass}`));
    head.append(el("span", "moon-badge", ev.daylight ? "Daytime sky" : "Night sky"));
    li.append(head);

    if (ev.transit) {
      li.append(el("span", "moon-line", "Crosses the moon's face as seen from your location."));
    } else {
      const line = el("span", "moon-line",
        `Centerline ${Math.round(ev.offsetKm)} km ${ev.centerline.compass} of you, at ` +
        `${ev.centerline.lat.toFixed(3)}, ${ev.centerline.lon.toFixed(3)} `);
      const map = el("a", null, "(map)");
      map.href = `https://www.google.com/maps?q=${ev.centerline.lat.toFixed(4)},${ev.centerline.lon.toFixed(4)}`;
      map.target = "_blank";
      map.rel = "noopener";
      line.append(map);
      li.append(line);
    }
    li.append(el("span", "moon-line moon-dim",
      `Moon ${Math.round(ev.moonElevationDeg)}° up · ISS ${Math.round(ev.issRangeKm)} km away` +
      (ev.durationS ? ` · lasts ~${ev.durationS.toFixed(1)} s` : "")));
    return li;
  }

  async function renderIss(seq, timeZone) {
    issListEl.replaceChildren();
    const satrec = getIssSatrec();
    if (!satellite || !satrec) {
      issStatusEl.textContent = "Waiting for the ISS orbit to load…";
      return;
    }
    let events;
    try {
      const finder = createTransitFinder(satellite, await astronomy());
      events = finder.findMoonApproaches({
        satrec, lat: observer.lat, lon: observer.lon,
        days: ISS_TRANSIT_DAYS, maxOffsetKm: ISS_TRANSIT_MAX_KM,
      });
    } catch (err) {
      console.error("ISS transit search failed", err);
      if (seq === renderSeq) issStatusEl.textContent = "Couldn't compute ISS crossings.";
      return;
    }
    if (seq !== renderSeq) return;
    issStatusEl.textContent = events.length
      ? "From the ISS orbit loaded now. Times and centerlines shift with each orbit " +
        "update and ISS reboost, so check again a day or two before."
      : `No ISS crossings within ${ISS_TRANSIT_MAX_KM} km of you in the next ${ISS_TRANSIT_DAYS} days.`;
    for (const ev of events) issListEl.append(issItem(ev, timeZone));
  }

  function nightItem(night, fullMoon, timeZone, place, hourly) {
    const li = el("li", `moon-night moon-${night.rating}`);

    const head = el("div", "moon-night-head");
    head.append(el("strong", null, fmtDay(night.sunset, timeZone)));
    if (night.rating === "best") head.append(el("span", "moon-badge moon-badge-best", "Best"));
    else if (night.rating === "good") head.append(el("span", "moon-badge", "Good"));
    if (night.weekend) head.append(el("span", "moon-badge moon-badge-weekend", "Fri/Sat"));
    li.append(head);

    li.append(el("span", "moon-line",
      `Moonrise ${fmtTime(night.moonrise, timeZone)} ${compassPoint(night.moonriseAz)} ` +
      `(${Math.round(night.moonriseAz)}°), ${gapText(night.moonriseGapMin)}`));
    li.append(el("span", "moon-line moon-dim", `Sunset ${fmtTime(night.sunset, timeZone)}`));
    if (night.moonset) {
      li.append(el("span", `moon-line${night.dawnSet ? "" : " moon-dim"}`,
        `Moonset ${fmtDay(night.moonset, timeZone)} ${fmtTime(night.moonset, timeZone)} ` +
        `${compassPoint(night.moonsetAz)} (${Math.round(night.moonsetAz)}°)` +
        (night.dawnSet ? " over the water at dawn" : "")));
    }

    if (night.rating !== "none") {
      const clouds = cloudLine(night, hourly);
      if (clouds) li.append(clouds);

      const btn = el("button", "moon-ics", "Add to calendar");
      btn.type = "button";
      btn.addEventListener("click", () => {
        // Evening event covers sunset -> moonrise + 1h; a dawn-only night
        // covers the moonset instead.
        const evening = night.eveningRise && night.riseOverOcean;
        const start = evening
          ? new Date(Math.min(night.sunset, night.moonrise) - 15 * 60_000)
          : new Date(night.moonset - 30 * 60_000);
        const end = evening
          ? new Date(Math.max(night.sunset, night.moonrise) + 60 * 60_000)
          : new Date(night.moonset.getTime() + 15 * 60_000);
        const ics = buildIcs({
          summary: evening
            ? `Full moon rise ${compassPoint(night.moonriseAz)} at ${fmtTime(night.moonrise, timeZone)}`
            : `Full moon sets ${compassPoint(night.moonsetAz)} at ${fmtTime(night.moonset, timeZone)}`,
          start,
          end,
          location: place,
          description:
            `Sunset ${fmtTime(night.sunset, timeZone)}. ` +
            `Moonrise ${fmtTime(night.moonrise, timeZone)}, bearing ${Math.round(night.moonriseAz)} deg. ` +
            (night.moonset ? `Moonset ${fmtTime(night.moonset, timeZone)}, bearing ${Math.round(night.moonsetAz)} deg. ` : "") +
            `Full moon ${fmtDay(fullMoon.fullMoon, timeZone)}, ${Math.round(fullMoon.distanceKm).toLocaleString()} km` +
            `${fullMoon.supermoon ? " (supermoon)" : ""}. ` +
            `Times (${timeZone}) are for a flat sea-level horizon; the moon usually clears haze 5-10 min later.`,
        });
        downloadIcs(`moon-${night.sunset.toISOString().slice(0, 10)}.ics`, ics);
      });
      li.append(btn);
    }
    return li;
  }

  async function render() {
    if (!root.open) return; // rendered on open instead
    const seq = ++renderSeq;
    listEl.replaceChildren();
    if (!observer) {
      statusEl.textContent = "Set your observer location above to plan moonrises there.";
      issStatusEl.textContent = "";
      issListEl.replaceChildren();
      return;
    }
    statusEl.textContent = "Computing…";

    let plan;
    let zone;
    let hourly = null;
    let zoneNote = "";
    try {
      const [p, site] = await Promise.all([planner(), lookupSite(observer.lat, observer.lon)]);
      zone = site?.timeZone || browserZone;
      hourly = site?.hourly || null;
      if (!site) zoneNote = " (your browser's zone; the location lookup failed, so no cloud forecast)";
      plan = p.planFullMoons({
        lat: observer.lat,
        lon: observer.lon,
        timeZone: zone,
        oceanArc: OCEAN_ARCS[arcSelect.value],
        count: Number(countSelect.value),
      });
      if (seq !== renderSeq) return;
      statusEl.textContent =
        `Times in ${zone}${zoneNote}. Rated by moonrise between sunset and 2 AM ` +
        `over the water; "Best" = within 45 min of sunset. Clouds judged on ` +
        `low cloud at the horizon, from Open-Meteo.`;
    } catch (err) {
      if (seq !== renderSeq) return;
      console.error("moon planner failed", err);
      statusEl.textContent = "Couldn't load the moon planner (astronomy library didn't load). Try again later.";
      libPromise = null; // allow a retry on next open
      return;
    }

    const place = `${observer.lat.toFixed(3)}, ${observer.lon.toFixed(3)}`;
    for (const fm of plan) {
      const section = el("section", "moon-full");
      const title = el("h4", null, `Full moon ${fmtDay(fm.fullMoon, zone)}`);
      if (fm.supermoon) title.append(el("span", "moon-badge moon-badge-super", "Supermoon"));
      section.append(title);
      section.append(el("p", "moon-dim moon-distance",
        `${Math.round(fm.distanceKm).toLocaleString()} km away`));
      if (fm.nights.length === 0) {
        section.append(el("p", "moon-dim", "The sun or moon doesn't rise and set here around this date."));
      } else {
        const ol = el("ol", "moon-nights");
        for (const night of fm.nights) ol.append(nightItem(night, fm, zone, place, hourly));
        section.append(ol);
      }
      listEl.append(section);
    }
    lastZone = zone;
    renderIss(seq, zone);
  }

  function onSettingsChange() {
    saveSettings({ arc: arcSelect.value, count: Number(countSelect.value) });
    render();
  }
  arcSelect.addEventListener("change", onSettingsChange);
  countSelect.addEventListener("change", onSettingsChange);
  root.addEventListener("toggle", () => { if (root.open) render(); });

  return {
    setObserver(lat, lon) {
      observer = { lat, lon };
      render();
    },
    // app.js calls this after each catalog refresh: the ISS orbit may have
    // just arrived (first load) or been updated.
    issOrbitUpdated() {
      if (root.open && observer) renderIss(renderSeq, lastZone);
    },
  };
}
