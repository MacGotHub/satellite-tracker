/* ISS-crosses-the-moon finder.
 *
 * The ISS crosses the full moon's disk in about half a second, and only
 * along a ground strip a few km wide, so "a transit from your backyard" is
 * rare. What's useful is: the closest approaches in the next couple of
 * weeks, and how far you'd need to go to be on the centerline. That second
 * part is parallax. The moon is ~380,000 km away and barely moves when you
 * do; the ISS is ~400-1,500 km away and shifts against it by about
 * (your sideways move / ISS range) radians. So the miss distance on the sky
 * maps directly to a ground distance.
 *
 * Pure math, both libraries passed in (satellite.js for the ISS, Astronomy
 * Engine for the moon), same pattern as moon.js. Positions are geometric
 * (no refraction) for BOTH bodies, so they're compared like for like;
 * refraction lifts both by the same amount near the horizon anyway.
 *
 * Accuracy: limited by the ISS orbit, not the math. A TLE's along-track
 * error grows by roughly a km a day, and reboosts change the orbit
 * outright, so the time and the centerline firm up in the last ~2 days.
 * The panel says so.
 */

const DEG = Math.PI / 180;
const MOON_RADIUS_KM = 1737.4;
const EARTH_RADIUS_KM = 6371;

const COARSE_STEP_S = 30; // finds when the ISS is above the horizon
const FINE_STEP_S = 1; // finds the closest approach inside a pass
const MOON_SAMPLE_S = 60; // moon az/el sampled this often, interpolated
const MIN_ELEVATION_DEG = 5; // both bodies; lower is lost in haze/buildings

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

function unit(azDeg, elDeg) {
  const az = azDeg * DEG, el = elDeg * DEG;
  return [Math.cos(el) * Math.sin(az), Math.cos(el) * Math.cos(az), Math.sin(el)];
}

function separationDeg(a, b) {
  const u = unit(a.az, a.el), v = unit(b.az, b.el);
  const dot = Math.min(1, Math.max(-1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]));
  return Math.acos(dot) / DEG;
}

// Point `distanceKm` from (lat, lon) along `bearingDeg`, on a sphere.
export function destination(lat, lon, bearingDeg, distanceKm) {
  const d = distanceKm / EARTH_RADIUS_KM, b = bearingDeg * DEG;
  const p1 = lat * DEG, l1 = lon * DEG;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 / DEG, lon: ((l2 / DEG + 540) % 360) - 180 };
}

// Golden-section minimum of f on [a, b]; f is smooth near a close approach.
function goldenMin(f, a, b, iterations = 40) {
  const g = (Math.sqrt(5) - 1) / 2;
  let c = b - g * (b - a), d = a + g * (b - a);
  let fc = f(c), fd = f(d);
  for (let i = 0; i < iterations; i++) {
    if (fc < fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = f(c); }
    else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = f(d); }
  }
  return fc < fd ? { x: c, f: fc } : { x: d, f: fd };
}

export function createTransitFinder(satellite, Astronomy) {
  const A = Astronomy;

  function site(lat, lon, heightKm = 0) {
    return {
      lat, lon,
      gd: { latitude: lat * DEG, longitude: lon * DEG, height: heightKm },
      astro: new A.Observer(lat, lon, heightKm * 1000),
    };
  }

  function iss(satrec, ms, s) {
    const date = new Date(ms);
    const pv = satellite.propagate(satrec, date);
    const p = pv?.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
    const ecf = satellite.eciToEcf(p, satellite.gstime(date));
    const look = satellite.ecfToLookAngles(s.gd, ecf);
    return { az: look.azimuth / DEG, el: look.elevation / DEG, rangeKm: look.rangeSat };
  }

  function moon(ms, s) {
    const time = A.MakeTime(new Date(ms));
    const eq = A.Equator(A.Body.Moon, time, s.astro, true, true);
    const hor = A.Horizon(time, s.astro, eq.ra, eq.dec); // no refraction: geometric, like the ISS
    return { az: hor.azimuth, el: hor.altitude, distKm: eq.dist * A.KM_PER_AU };
  }

  // Moon az/el by linear interpolation between samples (it moves ~0.25
  // deg/min across the sky, so a 60 s grid interpolates to well under an
  // arcsecond of error). Unwraps azimuth across north.
  function moonTrack(s, startMs, endMs) {
    const samples = [];
    for (let ms = startMs; ms <= endMs + MOON_SAMPLE_S * 1000; ms += MOON_SAMPLE_S * 1000) {
      samples.push({ ms, ...moon(ms, s) });
    }
    return (ms) => {
      const i = Math.min(samples.length - 2, Math.max(0, Math.floor((ms - startMs) / (MOON_SAMPLE_S * 1000))));
      const a = samples[i], b = samples[i + 1];
      const f = (ms - a.ms) / (b.ms - a.ms);
      let daz = b.az - a.az;
      if (daz > 180) daz -= 360; else if (daz < -180) daz += 360;
      return { az: a.az + f * daz, el: a.el + f * (b.el - a.el), distKm: a.distKm + f * (b.distKm - a.distKm) };
    };
  }

  // Closest approach near `guessMs` (+-windowS) for an observer site.
  function closestNear(satrec, s, guessMs, windowS = 4) {
    const moonAt = moonTrack(s, guessMs - windowS * 1000, guessMs + windowS * 1000);
    const sepAt = (ms) => {
      const i = iss(satrec, ms, s);
      return i ? separationDeg(i, moonAt(ms)) : 180;
    };
    const { x: ms, f: sep } = goldenMin(sepAt, guessMs - windowS * 1000, guessMs + windowS * 1000);
    return { ms, sep, i: iss(satrec, ms, s), m: moonAt(ms) };
  }

  // Signed cross-track miss (deg) at closest approach: which side of the
  // moon's center the ISS passes, measured perpendicular to its motion.
  // Moving along the ISS's track only shifts the time; moving across it
  // changes this number. That's what makes the solve below well-posed.
  function signedMiss(satrec, s, guessMs) {
    const c = closestNear(satrec, s, guessMs, 6);
    if (!c.i) return null;
    const um = unit(c.m.az, c.m.el);
    // Tangent-plane basis at the moon: e1 horizontal, e2 "up" on the sky.
    let e1 = [um[1], -um[0], 0];
    const n1 = Math.hypot(...e1) || 1;
    e1 = e1.map((x) => x / n1);
    const e2 = [um[1] * e1[2] - um[2] * e1[1], um[2] * e1[0] - um[0] * e1[2], um[0] * e1[1] - um[1] * e1[0]];
    const proj = (look) => {
      const u = unit(look.az, look.el);
      return [u.reduce((t, x, k) => t + x * e1[k], 0), u.reduce((t, x, k) => t + x * e2[k], 0)];
    };
    const a = iss(satrec, c.ms - 250, s), b = iss(satrec, c.ms + 250, s);
    if (!a || !b) return null;
    const pa = proj(a), pb = proj(b), pi = proj(c.i), mm = proj(c.m);
    const v = [pb[0] - pa[0], pb[1] - pa[1]];
    const d = [pi[0] - mm[0], pi[1] - mm[1]];
    const miss = (v[0] * d[1] - v[1] * d[0]) / (Math.hypot(v[0], v[1]) || 1);
    return { miss: miss / DEG, ms: c.ms, sep: c.sep };
  }

  // Nearest spot on the centerline: Gauss-Newton on the signed miss over a
  // local east/north offset, so each step moves straight across the
  // transit strip rather than along it. Verified by re-solving from the
  // answer (sepDeg is the miss actually achieved there, not an estimate).
  function centerline(satrec, lat, lon, guessMs) {
    const H = 1; // km, finite-difference step
    let east = 0, north = 0, ms = guessMs;
    const at = (e, n) => {
      const dist = Math.hypot(e, n);
      const bearing = (Math.atan2(e, n) / DEG + 360) % 360;
      return dist === 0 ? { lat, lon } : destination(lat, lon, bearing, dist);
    };
    let cur = null;
    for (let k = 0; k < 8; k++) {
      const p = at(east, north);
      cur = signedMiss(satrec, site(p.lat, p.lon), ms);
      if (!cur) return null;
      ms = cur.ms;
      if (Math.abs(cur.miss) < 1e-4) break;
      const pe = at(east + H, north), pn = at(east, north + H);
      const me = signedMiss(satrec, site(pe.lat, pe.lon), ms);
      const mn = signedMiss(satrec, site(pn.lat, pn.lon), ms);
      if (!me || !mn) return null;
      const ge = (me.miss - cur.miss) / H, gn = (mn.miss - cur.miss) / H;
      const g2 = ge * ge + gn * gn;
      if (g2 === 0) return null;
      east -= (cur.miss * ge) / g2;
      north -= (cur.miss * gn) / g2;
    }
    const p = at(east, north);
    const check = closestNear(satrec, site(p.lat, p.lon), ms, 6);
    const distanceKm = Math.hypot(east, north);
    const bearingDeg = (Math.atan2(east, north) / DEG + 360) % 360;
    return {
      lat: p.lat, lon: p.lon, distanceKm, bearingDeg, compass: compass(bearingDeg),
      time: new Date(check.ms), sepDeg: check.sep,
    };
  }

  /**
   * Closest ISS-moon approaches in the next `days`, soonest first, keeping
   * only those whose centerline is within `maxOffsetKm` of the observer.
   */
  function findMoonApproaches({ satrec, lat, lon, heightKm = 0, from = new Date(), days = 14, maxOffsetKm = 100 }) {
    const s = site(lat, lon, heightKm);
    const startMs = from.getTime();
    const endMs = startMs + days * 86_400_000;

    // 1. Windows when the ISS is up (coarse).
    const windows = [];
    let open = null;
    for (let ms = startMs; ms <= endMs; ms += COARSE_STEP_S * 1000) {
      const i = iss(satrec, ms, s);
      const up = i && i.el > 0;
      if (up && open == null) open = ms - COARSE_STEP_S * 1000;
      if (!up && open != null) { windows.push([open, ms]); open = null; }
    }

    const events = [];
    for (const [w0, w1] of windows) {
      // 2. Skip passes when the moon is down; otherwise fine-scan.
      const moonAt = moonTrack(s, w0, w1);
      if (moonAt(w0).el < 0 && moonAt(w1).el < 0 && moonAt((w0 + w1) / 2).el < 0) continue;
      let min = null;
      for (let ms = w0; ms <= w1; ms += FINE_STEP_S * 1000) {
        const i = iss(satrec, ms, s);
        if (!i || i.el < MIN_ELEVATION_DEG) continue;
        const m = moonAt(ms);
        if (m.el < MIN_ELEVATION_DEG) continue;
        const sep = separationDeg(i, m);
        if (!min || sep < min.sep) min = { ms, sep };
      }
      if (!min) continue;

      // 3. Refine to a fraction of a second. The parallax estimate
      //    (miss angle x ISS range) is only a cheap pre-filter, since it
      //    underestimates big misses; the real distance is solved below.
      const c = closestNear(satrec, s, min.ms, 2);
      if (!c.i) continue;
      const moonRadiusDeg = Math.asin(MOON_RADIUS_KM / c.m.distKm) / DEG;
      if (c.sep * DEG * c.i.rangeKm > maxOffsetKm * 1.5) continue;
      const transit = c.sep < moonRadiusDeg;
      const line = transit ? null : centerline(satrec, lat, lon, c.ms);
      if (!transit && (!line || line.sepDeg > moonRadiusDeg || line.distanceKm > maxOffsetKm)) continue;

      const before = iss(satrec, c.ms - 500, s), after = iss(satrec, c.ms + 500, s);
      const speedDegPerS = before && after ? separationDeg(before, after) : null;
      // Chord across the disk: from here if it's a transit here, otherwise
      // on the centerline (the full diameter). Speed differs a little out
      // there; close enough for "about half a second".
      const chord = 2 * Math.sqrt(moonRadiusDeg ** 2 - (transit ? c.sep ** 2 : 0));

      const sunEq = A.Equator(A.Body.Sun, A.MakeTime(new Date(c.ms)), s.astro, true, true);
      const sunEl = A.Horizon(A.MakeTime(new Date(c.ms)), s.astro, sunEq.ra, sunEq.dec).altitude;

      events.push({
        time: transit ? new Date(c.ms) : line.time,
        separationDeg: c.sep,
        moonRadiusDeg,
        transit,
        durationS: speedDegPerS ? chord / speedDegPerS : null,
        issElevationDeg: c.i.el,
        issAzimuthDeg: c.i.az,
        issRangeKm: c.i.rangeKm,
        moonElevationDeg: c.m.el,
        daylight: sunEl > -6,
        offsetKm: transit ? 0 : line.distanceKm,
        centerline: line,
      });
    }
    return events;
  }

  return { findMoonApproaches, _internals: { iss, moon, site, closestNear, separationDeg } };
}
