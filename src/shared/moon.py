"""Full-moon rise/set planning for the alerts Lambda's 5 PM digest.

A Python port of frontend/moon.js's rating rules, so the email and the
planner panel agree on which nights are worth it. The browser uses
Astronomy Engine; this uses Skyfield (already in the alerts Lambda's layer,
with the de421 ephemeris). The two agree to about a minute on rise times,
which is well inside the 45-minute "best" window.

Why the digest needs this: the 2026-12-23 supermoon rose over the Atlantic
at dinner time and nobody here knew until 3 days before, too late for a
beach-restaurant reservation. The digest now says so 21 days out ("book a
table") and again 7 days out ("check the clouds").

Keep the constants below in step with frontend/moon.js.
"""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from skyfield import almanac
from skyfield.api import wgs84

SUPERMOON_MAX_KM = 362_000

OCEAN_ARCS = {
    "east": (45, 135),
    "west": (225, 315),
    "south": (135, 225),
    "north": (315, 45),
    "any": None,
}

EVENING_LEAD_MIN = 60
EVENING_END_LOCAL_HOUR = 2
BEST_GAP_MIN = 45
DAWN_SET_BEFORE_SUNRISE_MIN = 90
DAWN_SET_AFTER_SUNRISE_MIN = 60
NIGHTS_EACH_SIDE = 2

_COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
            "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"]


def compass_point(azimuth_deg: float) -> str:
    return _COMPASS[round((azimuth_deg % 360) / 22.5) % 16]


def in_arc(azimuth_deg: float, arc) -> bool:
    """Handles arcs that wrap past north (e.g. 315 -> 45)."""
    if arc is None:
        return True
    az = azimuth_deg % 360
    lo, hi = arc
    return lo <= az <= hi if lo <= hi else (az >= lo or az <= hi)


def _first(times, flags):
    """First event that actually happened (Skyfield flags polar no-shows)."""
    for t, ok in zip(times, flags):
        if ok:
            return t
    return None


class MoonPlanner:
    def __init__(self, eph, ts, lat: float, lon: float):
        self.eph = eph
        self.ts = ts
        self.earth = eph["earth"]
        self.sun = eph["sun"]
        self.moon = eph["moon"]
        self.place = wgs84.latlon(lat, lon)
        self.observer = self.earth + self.place

    def _rising(self, body, start, days=1.0):
        t, y = almanac.find_risings(self.observer, body, start, self.ts.tt_jd(start.tt + days))
        return _first(t, y)

    def _setting(self, body, start, days=1.0):
        t, y = almanac.find_settings(self.observer, body, start, self.ts.tt_jd(start.tt + days))
        return _first(t, y)

    def _azimuth(self, body, t) -> float:
        _alt, az, _dist = self.observer.at(t).observe(body).apparent().altaz()
        return az.degrees

    def moon_distance_km(self, t) -> float:
        return self.earth.at(t).observe(self.moon).distance().km

    def full_moons(self, start: datetime, end: datetime):
        t, phases = almanac.find_discrete(
            self.ts.from_datetime(start), self.ts.from_datetime(end),
            almanac.moon_phases(self.eph),
        )
        return [ti for ti, p in zip(t, phases) if p == 2]

    def plan_night(self, sunset, tz: ZoneInfo, arc):
        """One evening, anchored on its sunset; None at polar latitudes."""
        rise = self._rising(self.moon, self.ts.tt_jd(sunset.tt - 0.25))
        sunrise = self._rising(self.sun, sunset)
        if rise is None or sunrise is None:
            return None
        moonset = self._setting(self.moon, rise)

        sunset_dt = sunset.utc_datetime()
        rise_dt = rise.utc_datetime()
        rise_az = self._azimuth(self.moon, rise)
        gap_min = round((rise_dt - sunset_dt).total_seconds() / 60)

        local_sunset = sunset_dt.astimezone(tz)
        window_start = sunset_dt - timedelta(minutes=EVENING_LEAD_MIN)
        next_day = (local_sunset + timedelta(days=1)).date()
        window_end = datetime(next_day.year, next_day.month, next_day.day,
                              EVENING_END_LOCAL_HOUR, tzinfo=tz)

        evening_rise = window_start <= rise_dt <= window_end
        rise_over_ocean = in_arc(rise_az, arc)

        set_dt = set_az = None
        dawn_set = False
        if moonset is not None:
            set_dt = moonset.utc_datetime()
            set_az = self._azimuth(self.moon, moonset)
            since_sunrise = (set_dt - sunrise.utc_datetime()).total_seconds() / 60
            dawn_set = (-DAWN_SET_BEFORE_SUNRISE_MIN <= since_sunrise <= DAWN_SET_AFTER_SUNRISE_MIN
                        and in_arc(set_az, arc))

        rating = "none"
        if evening_rise and rise_over_ocean:
            rating = "best" if abs(gap_min) <= BEST_GAP_MIN else "good"
        elif dawn_set:
            rating = "good"

        return {
            "sunset": sunset_dt,
            "moonrise": rise_dt,
            "moonrise_az": rise_az,
            "moonrise_gap_min": gap_min,
            "moonset": set_dt,
            "moonset_az": set_az,
            "sunrise": sunrise.utc_datetime(),
            "evening_rise": evening_rise,
            "dawn_set": dawn_set,
            "rating": rating,
            "weekend": local_sunset.strftime("%a") in ("Fri", "Sat"),
        }

    def plan(self, start: datetime, days: float, tz: ZoneInfo, arc_name: str = "east"):
        """Rated nights (offsets -2..+2 around each full moon) whose sunset
        falls in [start, start + days], soonest first."""
        arc = OCEAN_ARCS[arc_name]
        end = start + timedelta(days=days)
        nights = []
        # Pad by the +-2 nights so a full moon just outside the window still
        # contributes the nights that fall inside it.
        for full in self.full_moons(start - timedelta(days=3), end + timedelta(days=3)):
            anchor = self._setting(self.sun, self.ts.tt_jd(full.tt - 0.5))
            if anchor is None:
                continue
            distance_km = self.moon_distance_km(full)
            for k in range(-NIGHTS_EACH_SIDE, NIGHTS_EACH_SIDE + 1):
                sunset = anchor if k == 0 else self._setting(
                    self.sun, self.ts.tt_jd(anchor.tt + k - 0.5))
                if sunset is None:
                    continue
                if not start <= sunset.utc_datetime() <= end:
                    continue
                night = self.plan_night(sunset, tz, arc)
                if night is None:
                    continue
                nights.append({
                    "offset": k,
                    "full_moon": full.utc_datetime(),
                    "distance_km": distance_km,
                    "supermoon": distance_km < SUPERMOON_MAX_KM,
                    **night,
                })
        nights.sort(key=lambda n: n["sunset"])
        return nights
