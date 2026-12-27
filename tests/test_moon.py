"""shared/moon.py against real events, using the alerts Lambda's own de421
ephemeris (extracted from the built layer zip, same as test_passes.py).

The reference values are the ones frontend/moon.js was verified with, so a
pass here also means the digest and the planner panel agree.
Fort Lauderdale city coordinates (public), never anyone's home.
"""

import zipfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from skyfield.api import load
from skyfield.iokit import load_file

from shared.moon import MoonPlanner, compass_point, in_arc

EASTERN = ZoneInfo("America/New_York")
FORT_LAUDERDALE = (26.12, -80.10)


@pytest.fixture(scope="module")
def eph(tmp_path_factory):
    layer_zip = Path(__file__).parent.parent / "src" / "layers" / "skyfield" / "dist" / "skyfield-layer.zip"
    if not layer_zip.exists():
        pytest.skip("layer zip not built; run src/layers/skyfield/build.py")
    out = tmp_path_factory.mktemp("eph")
    with zipfile.ZipFile(layer_zip) as zf:
        zf.extract("data/de421.bsp", out)
    return load_file(out / "data" / "de421.bsp")


@pytest.fixture(scope="module")
def ts():
    return load.timescale()


def _night(nights, month, day):
    (night,) = [n for n in nights if n["sunset"].astimezone(EASTERN).date() == datetime(2026 if month == 12 else 2027, month, day).date()]
    return night


def _minutes(dt):
    local = dt.astimezone(EASTERN)
    return local.hour * 60 + local.minute


def test_dec_23_2026_supermoon_rose_over_the_atlantic(eph, ts):
    planner = MoonPlanner(eph, ts, *FORT_LAUDERDALE)
    nights = planner.plan(datetime(2026, 12, 20, tzinfo=timezone.utc), 10, EASTERN)

    dec23 = _night(nights, 12, 23)
    assert dec23["rating"] == "best"
    assert dec23["supermoon"]
    assert abs(_minutes(dec23["moonrise"]) - (17 * 60 + 13)) <= 2  # 5:13 PM
    assert abs(dec23["moonrise_az"] - 59) <= 1
    assert compass_point(dec23["moonrise_az"]) == "ENE"


def test_jan_22_2027_is_a_weekend_supermoon(eph, ts):
    planner = MoonPlanner(eph, ts, *FORT_LAUDERDALE)
    nights = planner.plan(datetime(2027, 1, 18, tzinfo=timezone.utc), 10, EASTERN)

    jan22 = _night(nights, 1, 22)
    assert jan22["rating"] == "best"
    assert jan22["supermoon"]
    assert jan22["weekend"]  # a Friday
    assert abs(_minutes(jan22["moonrise"]) - (18 * 60 + 21)) <= 2  # 6:21 PM


def test_nights_span_two_each_side_of_the_full_moon(eph, ts):
    planner = MoonPlanner(eph, ts, *FORT_LAUDERDALE)
    nights = planner.plan(datetime(2027, 2, 14, tzinfo=timezone.utc), 12, EASTERN)

    assert sorted(n["offset"] for n in nights) == [-2, -1, 0, 1, 2]
    assert not nights[0]["supermoon"]  # Feb 2027 is past perigee


def test_west_arc_picks_dawn_moonsets(eph, ts):
    # Cabo San Lucas faces the Pacific: no evening rise over the water, but
    # the full moon sets over it at dawn.
    planner = MoonPlanner(eph, ts, 22.89, -109.91)
    nights = planner.plan(datetime(2027, 2, 14, tzinfo=timezone.utc), 12, ZoneInfo("America/Mazatlan"), "west")

    assert any(n["dawn_set"] and n["rating"] == "good" for n in nights)
    assert not any(n["evening_rise"] and n["rating"] == "best" for n in nights)


def test_polar_latitude_does_not_crash(eph, ts):
    planner = MoonPlanner(eph, ts, 69.65, 18.96)  # Tromso, polar night in Dec
    planner.plan(datetime(2026, 12, 1, tzinfo=timezone.utc), 30, ZoneInfo("Europe/Oslo"))


def test_in_arc_wraps_past_north():
    north = (315, 45)
    assert in_arc(350, north) and in_arc(10, north)
    assert not in_arc(180, north)
    assert in_arc(123, None)
