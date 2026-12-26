import io
import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal

import boto3
# From the sattrack-skyfield layer (sgp4 is one of Skyfield's own pinned
# deps). Only the pure-Python OMM parser and TLE exporter are used here,
# plus Satrec to hold the elements; nothing imports numpy.
from sgp4 import exporter, omm
from sgp4.api import Satrec

from tle_fetch.celestrak_codes import OBJECT_TYPE_LABELS, OWNER_LABELS

# OMM as CSV, not FORMAT=tle. NORAD catalog numbers passed 99999 on
# 2026-07-11, and CelesTrak's TLE output silently omits every object with a
# 6-digit number. Live check 2026-12-26: `stations` had 11 objects as TLE
# and 17 as CSV; the six missing were the newest crewed and cargo vehicles
# (Crew Dragon 13, Soyuz MS-29, Shenzhou-24...). Starlink launches since
# July are missing the same way.
#
# The catalog still stores line1/line2, so the API, the alerts Lambda and
# the browser need no change: parse_gp_csv() re-exports each OMM record as
# a TLE, writing 6-digit numbers in Alpha-5 form (100057 -> "A0057", the
# Space Force interim scheme, good to 339999). sgp4, Skyfield and
# satellite.js all read Alpha-5. Storing OMM fields instead was rejected on
# size: GET /satellites is already ~3.8 MB for ~11k objects, and OMM's
# keyed fields would push it toward Lambda's 6 MB response limit.
CELESTRAK_URL_TEMPLATE = (
    "https://celestrak.org/NORAD/elements/gp.php?GROUP={group}&FORMAT=csv"
)

# Backlog: enrich the bare TLE catalog with real CelesTrak SATCAT facts
# (object type, owner, launch date) instead of hand-curated guesses — see
# DESIGN.md. Same GROUP query CelesTrak already buckets GP data by, so this
# rides the existing per-group loop instead of ~11k individual CATNR
# lookups, and the existing 2h schedule already matches CelesTrak's "checks
# for new data every 2 hours" policy for this endpoint too.
SATCAT_URL_TEMPLATE = "https://celestrak.org/satcat/records.php?GROUP={group}&FORMAT=json"

# DESIGN.md backlog item 1: reuse the table's existing TTL attribute (Phase
# 4's dedupe flags already rely on it) for TLE items too. Every successful
# fetch rewrites the full item, so a satellite CelesTrak keeps listing gets
# its expires_at pushed 7 days out on each ~2h cycle; one CelesTrak drops
# from a group simply stops being rewritten, and its last-set expires_at
# lets DynamoDB clear it within a week instead of it lingering forever with
# a stale orbit.
TLE_TTL_SECONDS = 7 * 24 * 60 * 60


def fetch_gp_text(url: str) -> str:
    with urllib.request.urlopen(url, timeout=10) as response:
        return response.read().decode("utf-8")


def fetch_satcat_text(url: str) -> str:
    with urllib.request.urlopen(url, timeout=10) as response:
        return response.read().decode("utf-8")


def parse_satcat(raw_json: str) -> dict[str, dict]:
    """Keyed by the same zero-padded NORAD id parse_gp_csv() uses as the
    catalog pk — SATCAT's NORAD_CAT_ID comes back as a bare
    JSON integer (e.g. 694, not "00694"), so this is the one place that
    padding has to be applied or every catalog number under 10000 would
    silently fail to match its TLE item."""
    records = json.loads(raw_json)
    satcat_by_id = {}
    for record in records:
        norad_id = str(record["NORAD_CAT_ID"]).zfill(5)
        object_type = record.get("OBJECT_TYPE")
        owner = record.get("OWNER")
        satcat_by_id[norad_id] = {
            "object_type": OBJECT_TYPE_LABELS.get(object_type, object_type),
            "owner": OWNER_LABELS.get(owner, owner),
            "launch_date": record.get("LAUNCH_DATE") or None,
            "decay_date": record.get("DECAY_DATE") or None,
            "rcs": record.get("RCS"),
        }
    return satcat_by_id


def parse_gp_csv(raw_csv: str) -> list[dict]:
    """CelesTrak OMM CSV -> [{norad_id, name, line1, line2}].

    norad_id is zero-padded to 5 digits, the same pk the catalog has used
    since Phase 1 (line1[2:7] of a TLE), so existing items are overwritten
    in place rather than duplicated. A 6-digit id is already 6 wide.

    A row sgp4 can't turn into a TLE (malformed, or a catalog number past
    Alpha-5's 339999) is skipped and counted in the log rather than failing
    the whole group.
    """
    rows = list(omm.parse_csv(io.StringIO(raw_csv.strip())))
    satellites = []
    skipped = 0
    for row in rows:
        try:
            satrec = Satrec()
            omm.initialize(satrec, row)
            line1, line2 = exporter.export_tle(satrec)
        except (KeyError, ValueError, TypeError) as exc:
            skipped += 1
            print(f"skipping OMM row {row.get('NORAD_CAT_ID')!r}: {exc}")
            continue
        satellites.append(
            {
                "norad_id": str(int(row["NORAD_CAT_ID"])).zfill(5),
                "name": row["OBJECT_NAME"].strip(),
                "line1": line1,
                "line2": line2,
            }
        )
    if skipped:
        print(f"skipped {skipped} of {len(rows)} OMM rows")
    return satellites


def archive_raw_gp(s3_client, bucket_name, group, raw_text, fetched_at):
    # Archived exactly as CelesTrak sent it (CSV), not as the re-exported
    # TLEs, so the archive stays a faithful record of the source.
    key = f"raw/{group}/{fetched_at}.csv"
    s3_client.put_object(Bucket=bucket_name, Key=key, Body=raw_text.encode("utf-8"))
    return key


def write_satellites(table, satellites, fetched_at, group, satcat_by_id=None):
    satcat_by_id = satcat_by_id or {}
    expires_at = int(datetime.now(timezone.utc).timestamp()) + TLE_TTL_SECONDS
    with table.batch_writer() as batch:
        for sat in satellites:
            item = {
                "pk": sat["norad_id"],
                "sk": "TLE",
                "name": sat["name"],
                "line1": sat["line1"],
                "line2": sat["line2"],
                "fetched_at": fetched_at,
                "group": group,
                "expires_at": expires_at,
            }

            # Merged onto the same item, not a separate sk — SATCAT facts
            # are 1:1 with a satellite and change rarely, so there's no
            # reason to pay for a second item/write or a join on read.
            # Best-effort: a satellite CelesTrak's TLE feed still lists but
            # SATCAT dropped (or that group's SATCAT fetch failed this
            # cycle) simply keeps whatever it last had, rather than losing
            # its TLE over missing enrichment.
            satcat = satcat_by_id.get(sat["norad_id"])
            if satcat:
                if satcat["object_type"] is not None:
                    item["object_type"] = satcat["object_type"]
                if satcat["owner"] is not None:
                    item["owner"] = satcat["owner"]
                if satcat["launch_date"] is not None:
                    item["launch_date"] = satcat["launch_date"]
                if satcat["decay_date"] is not None:
                    item["decay_date"] = satcat["decay_date"]
                if satcat["rcs"] is not None:
                    # boto3's DynamoDB resource requires Decimal, not float,
                    # for Number attributes — str() first avoids binary
                    # float imprecision leaking into the stored value.
                    item["rcs"] = Decimal(str(satcat["rcs"]))

            batch.put_item(Item=item)


def handler(event, context):
    # Comma-separated, matching alerts.tf's WATCHLIST convention for
    # multi-value env config elsewhere in this project.
    groups = [g.strip() for g in os.environ.get("CELESTRAK_GROUP", "stations").split(",") if g.strip()]
    table_name = os.environ["TABLE_NAME"]
    bucket_name = os.environ["BUCKET_NAME"]

    dynamodb = boto3.resource("dynamodb")
    s3_client = boto3.client("s3")
    table = dynamodb.Table(table_name)

    fetched_at = datetime.now(timezone.utc).isoformat(timespec="seconds")

    per_group = {}
    satcat_matched = {}
    archive_keys = {}
    for group in groups:
        url = CELESTRAK_URL_TEMPLATE.format(group=group)
        raw_text = fetch_gp_text(url)
        # CelesTrak answers some failures with HTTP 200 and a plain-text
        # notice (unknown group, or re-fetched inside its 2h window). Without
        # the OMM header that parses to no rows and fails the check below.
        satellites = parse_gp_csv(raw_text) if raw_text.startswith("OBJECT_NAME,") else []

        if not satellites:
            raise ValueError(f"CelesTrak returned no element sets for group '{group}'")

        # Best-effort and isolated from the TLE fetch above: SATCAT is a
        # separate CelesTrak endpoint with its own uptime, and losing
        # enrichment for one group on one cycle is far cheaper than losing
        # that group's actual position data over it.
        satcat_by_id = {}
        try:
            satcat_url = SATCAT_URL_TEMPLATE.format(group=group)
            satcat_by_id = parse_satcat(fetch_satcat_text(satcat_url))
        except (OSError, urllib.error.URLError, json.JSONDecodeError, KeyError) as exc:
            print(f"SATCAT fetch failed for group '{group}', skipping enrichment: {exc}")
        satcat_matched[group] = len(satcat_by_id)

        # Archive and write per group, immediately — if a later group's
        # fetch fails, earlier groups' data has already landed rather
        # than being discarded by a single merged write at the end.
        archive_keys[group] = archive_raw_gp(s3_client, bucket_name, group, raw_text, fetched_at)
        write_satellites(table, satellites, fetched_at, group, satcat_by_id)
        per_group[group] = len(satellites)

    return {
        "statusCode": 200,
        "body": json.dumps(
            {
                "groups": groups,
                "satellite_count": sum(per_group.values()),
                "per_group": per_group,
                "satcat_matched": satcat_matched,
                "archive_keys": archive_keys,
                "fetched_at": fetched_at,
            }
        ),
    }
