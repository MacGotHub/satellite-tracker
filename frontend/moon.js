/* Moon planner math: full moons, and the evening moonrise / dawn moonset
 * around each one, for any observer lat/lon.
 *
 * Why this exists: the 2026-12-23 supermoon rose over the Atlantic at
 * dinner time and nobody here knew until 3 days before, which is too late
 * for a beach-restaurant reservation. A full moon rises within minutes of
 * sunset by definition, and each later night it rises about 50-70 min
 * later. So "nights -2..+2 around each full moon" covers every evening
 * moonrise worth planning around.
 *
 * Pure math, no DOM. The Astronomy Engine library is passed in, not
 * imported. The browser loads it from a CDN (moon_panel.js); a local Node
 * check can pass in the npm copy of the same pinned version. Same
 * no-bundler setup as satellite.js in app.js.
 *
 * Astronomy Engine (MIT, github.com/cosinekitty/astronomy) is used instead
 * of extending sun.js's low-precision formulas. The Moon's position needs
 * a real lunar theory: a simple formula is off by degrees, which means
 * minutes of rise-time error. Astronomy Engine agrees with JPL to well
 * under an arcminute, and its rise/set search includes refraction and the
 * Moon's apparent radius, matching what published almanacs list.
 */

// A full moon closer than this counts as a "supermoon". There is no
// official cutoff. Nolle's original "within 90% of perigee" works out to
// about 361,900 km; this rounds it to a number that's easy to explain.
// For scale: 2026-12-24 = 356,729 km, 2027-01-22 = 357,635 km.
export const SUPERMOON_MAX_KM = 362_000;

// The compass direction the ocean lies in, as seen from the beach. Only a
// moonrise or moonset inside this arc counts as "over the water". Presets
// assume a roughly straight coastline; a curved bay or point may need a
// custom arc later.
export const OCEAN_ARCS = {
  east: { from: 45, to: 135, label: "East (Atlantic coast, e.g. South Florida)" },
  west: { from: 225, to: 315, label: "West (Pacific coast, Gulf coast)" },
  south: { from: 135, to: 225, label: "South" },
  north: { from: 315, to: 45, label: "North" },
  any: null,
};

// An evening moonrise counts if it lands between this many minutes
// before sunset and 2 AM local time. A moon that clears the horizon a
// little before sunset is still low and glowing at dusk; 60 min before is
// roughly where the sky gets too bright for the show to land.
const EVENING_LEAD_MIN = 60;
const EVENING_END_LOCAL_HOUR = 2; // 2 AM the next morning

// The "golden" moonrise: the moon comes up while the sky is still
// twilight-colored, within this many minutes either side of sunset.
const BEST_GAP_MIN = 45;

// A west-coast beach gets the mirror image: the full moon setting over
// the water as the sun comes up behind you.
const DAWN_SET_BEFORE_SUNRISE_MIN = 90;
const DAWN_SET_AFTER_SUNRISE_MIN = 60;

const MS_PER_MIN = 60_000;

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];

export function compassPoint(azimuthDeg) {
  return COMPASS[Math.round(((azimuthDeg % 360) + 360) % 360 / 22.5) % 16];
}

// Handles arcs that wrap past north (e.g. 315 -> 45).
export function inArc(azimuthDeg, arc) {
  if (!arc) return true;
  const az = ((azimuthDeg % 360) + 360) % 360;
  return arc.from <= arc.to
    ? az >= arc.from && az <= arc.to
    : az >= arc.from || az <= arc.to;
}

/* ---------- time zone helpers (Intl only, no tz library) ---------- */

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    year: +get("year"), month: +get("month"), day: +get("day"),
    hour: +get("hour"), minute: +get("minute"), second: +get("second"),
    weekday: get("weekday"),
  };
}

// The zone's UTC offset at `date`, in ms (e.g. -5h for EST).
function zoneOffsetMs(date, timeZone) {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// A wall-clock time in `timeZone` -> the real instant. Two passes, so a
// DST change between the first guess and the answer still comes out
// right.
function zonedWallTimeToDate(year, month, day, hour, minute, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let instant = guess - zoneOffsetMs(new Date(guess), timeZone);
  instant = guess - zoneOffsetMs(new Date(instant), timeZone);
  return new Date(instant);
}

// 2 AM local on the calendar day after `sunset`.
function eveningWindowEnd(sunset, timeZone) {
  const p = zonedParts(sunset, timeZone);
  // Date.UTC normalizes day+1 across month/year ends.
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedWallTimeToDate(next.getUTCFullYear(), next.getUTCMonth() + 1,
    next.getUTCDate(), EVENING_END_LOCAL_HOUR, 0, timeZone);
}

export function isWeekendEvening(sunset, timeZone) {
  const { weekday } = zonedParts(sunset, timeZone);
  return weekday === "Fri" || weekday === "Sat";
}

/* ---------- the planner ---------- */

export function createMoonPlanner(Astronomy) {
  const A = Astronomy;

  function moonDistanceKm(time) {
    const v = A.GeoMoon(time);
    return Math.hypot(v.x, v.y, v.z) * A.KM_PER_AU;
  }

  function moonAzimuth(time, observer) {
    const eq = A.Equator(A.Body.Moon, time, observer, true, true);
    return A.Horizon(time, observer, eq.ra, eq.dec, "normal").azimuth;
  }

  // One evening, anchored on its sunset. Returns null when the sun or
  // moon never rises or sets that day (polar latitudes).
  function planNight(sunset, observer, { timeZone, oceanArc }) {
    // The first moonrise after (sunset - 6h): near the full moon that is
    // this evening's rise, even when it comes before sunset.
    const rise = A.SearchRiseSet(A.Body.Moon, observer, +1, sunset.AddDays(-0.25), 1);
    const sunrise = A.SearchRiseSet(A.Body.Sun, observer, +1, sunset, 1);
    if (!rise || !sunrise) return null;
    const set = A.SearchRiseSet(A.Body.Moon, observer, -1, rise, 1);

    const sunsetDate = sunset.date;
    const riseDate = rise.date;
    const riseAz = moonAzimuth(rise, observer);
    const gapMin = Math.round((riseDate - sunsetDate) / MS_PER_MIN);
    const windowStart = new Date(sunsetDate.getTime() - EVENING_LEAD_MIN * MS_PER_MIN);
    const windowEnd = eveningWindowEnd(sunsetDate, timeZone);

    const eveningRise = riseDate >= windowStart && riseDate <= windowEnd;
    const riseOverOcean = inArc(riseAz, oceanArc);

    let setAz = null;
    let dawnSet = false;
    if (set) {
      setAz = moonAzimuth(set, observer);
      const sinceSunriseMin = (set.date - sunrise.date) / MS_PER_MIN;
      dawnSet = sinceSunriseMin >= -DAWN_SET_BEFORE_SUNRISE_MIN &&
        sinceSunriseMin <= DAWN_SET_AFTER_SUNRISE_MIN &&
        inArc(setAz, oceanArc);
    }

    // "best": moon comes up over the water close to sunset
    // "good": over the water, inside the sunset -> 2 AM window, or a
    //         dawn moonset over the water
    // "none": nothing to plan a dinner around
    let rating = "none";
    if (eveningRise && riseOverOcean) {
      rating = Math.abs(gapMin) <= BEST_GAP_MIN ? "best" : "good";
    } else if (dawnSet) {
      rating = "good";
    }

    return {
      sunset: sunsetDate,
      moonrise: riseDate,
      moonriseAz: riseAz,
      moonriseGapMin: gapMin,
      moonset: set ? set.date : null,
      moonsetAz: setAz,
      sunrise: sunrise.date,
      eveningRise,
      riseOverOcean,
      dawnSet,
      rating,
      weekend: isWeekendEvening(sunsetDate, timeZone),
    };
  }

  // The next `count` full moons from `from`, each with the nights around
  // it. Starts 3 days back, so a full moon that just passed still shows
  // its remaining nights.
  function planFullMoons({
    lat, lon, timeZone, oceanArc = OCEAN_ARCS.east,
    from = new Date(), count = 6, nightsEachSide = 2,
  }) {
    const observer = new A.Observer(lat, lon, 0);
    const opts = { timeZone, oceanArc };
    const results = [];
    let cursor = A.MakeTime(new Date(from.getTime() - 3 * 86_400_000));

    for (let i = 0; i < count; i++) {
      const full = A.SearchMoonPhase(180, cursor, 40);
      if (!full) break;
      cursor = full.AddDays(1);

      // The sunset closest to the full moon instant anchors night 0.
      const anchor = A.SearchRiseSet(A.Body.Sun, observer, -1, full.AddDays(-0.5), 1);
      const nights = [];
      if (anchor) {
        for (let k = -nightsEachSide; k <= nightsEachSide; k++) {
          const sunset = k === 0 ? anchor
            : A.SearchRiseSet(A.Body.Sun, observer, -1, anchor.AddDays(k - 0.5), 1);
          const night = sunset && planNight(sunset, observer, opts);
          if (night && night.sunset >= from - 86_400_000) {
            nights.push({ offset: k, ...night });
          }
        }
      }

      const distanceKm = moonDistanceKm(full);
      results.push({
        fullMoon: full.date,
        distanceKm,
        supermoon: distanceKm < SUPERMOON_MAX_KM,
        nights,
      });
    }
    return results;
  }

  return { planFullMoons, moonDistanceKm };
}

/* ---------- cloud go/no-go ---------- */

// Judged on LOW cloud (below ~2 km): that's the bank sitting on the
// horizon that swallows a moonrise. High cirrus can cover most of the sky
// and the moon still shines through it, so total cover alone would call
// plenty of good nights "cloudy". Total is still shown for context.
const CLOUD_CLEAR_MAX_PCT = 25;
const CLOUD_IFFY_MAX_PCT = 60;
// Forecast skill falls off fast after a week; past this, say so.
const CLOUD_CONFIDENT_DAYS = 7;
// Hourly data: use the nearest hour only if it is this close.
const CLOUD_MAX_GAP_MS = 90 * MS_PER_MIN;

/**
 * Cloud outlook at one instant from an Open-Meteo hourly block fetched
 * with timeformat=unixtime ({ time: [s], cloud_cover: [%],
 * cloud_cover_low: [%] }). Returns null outside the forecast (Open-Meteo
 * goes ~16 days out), so a far-off night never shows a guess.
 */
export function cloudOutlook(hourly, at, now = new Date()) {
  if (!hourly?.time?.length) return null;
  const target = at.getTime();
  let best = -1;
  let bestGap = Infinity;
  for (let i = 0; i < hourly.time.length; i++) {
    const gap = Math.abs(hourly.time[i] * 1000 - target);
    if (gap < bestGap) { bestGap = gap; best = i; }
  }
  if (bestGap > CLOUD_MAX_GAP_MS) return null;
  const low = hourly.cloud_cover_low?.[best];
  const total = hourly.cloud_cover?.[best];
  if (!Number.isFinite(low)) return null;
  const verdict = low <= CLOUD_CLEAR_MAX_PCT ? "clear"
    : low <= CLOUD_IFFY_MAX_PCT ? "iffy" : "blocked";
  const daysOut = (target - now.getTime()) / 86_400_000;
  return {
    low,
    total: Number.isFinite(total) ? total : null,
    verdict,
    longRange: daysOut > CLOUD_CONFIDENT_DAYS,
  };
}

/* ---------- calendar export ---------- */

function icsStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function icsEscape(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

// A single-event iCalendar file (RFC 5545). Times are written in UTC, so
// whichever calendar app imports it converts to the viewer's own zone.
// Google, Apple and Outlook all accept this minimal shape.
export function buildIcs({ summary, start, end, description = "", location = "" }) {
  const uid = `${icsStamp(start)}-${Math.random().toString(36).slice(2, 10)}@sattrack-moon`;
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SatTrack//Moon planner//EN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART:${icsStamp(start)}`,
    `DTEND:${icsStamp(end)}`,
    `SUMMARY:${icsEscape(summary)}`,
    `DESCRIPTION:${icsEscape(description)}`,
    `LOCATION:${icsEscape(location)}`,
    // Reminders 3 weeks out (time to book a table) and 1 week out
    // (time to check the cloud forecast).
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Moonrise in 3 weeks - book a table",
    "TRIGGER:-P21D", "END:VALARM",
    "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:Moonrise in 1 week - check the cloud forecast",
    "TRIGGER:-P7D", "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
