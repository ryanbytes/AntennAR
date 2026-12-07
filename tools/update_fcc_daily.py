#!/usr/bin/env python3
"""Apply FCC ULS daily license transactions to the published static tile set."""
from __future__ import annotations

import argparse
import gzip
import json
import math
import re
import sys
import urllib.request
import zipfile
from datetime import date, datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path

from import_fcc import BASE, SERVICE_NAMES, prune_old_tiles, read_archive

DAILY_BASE = BASE.rsplit("/", 2)[0] + "/daily/"
# Daily-file service groups corresponding to the weekly archives included by
# import_fcc.py. These are public FCC transaction files, not third-party data.
DAILY_GROUPS = ("ac", "am", "cg", "cl", "gm", "lb", "lp", "mw", "pg", "sh")
ALL_STATES = set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC AS GU MP PR VI".split())
INDEX_ROW = re.compile(
    r'<a href="(l_(?:ac|am|cg|cl|gm|lb|lp|mw|pg|sh)_(?:mon|tue|wed|thu|fri|sat|sun)\.zip)">[^<]+</a>\s+'
    r'(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s+(\d+)', re.IGNORECASE)


def get(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "AntennAR-data-import/1.0"})
    with urllib.request.urlopen(request, timeout=180) as response:
        body = response.read()
    if not zipfile.is_zipfile(BytesIO(body)):
        raise RuntimeError(f"FCC response was not a ZIP archive: {url}")
    return body


def daily_index() -> dict[str, tuple[date, int]]:
    request = urllib.request.Request(DAILY_BASE, headers={"User-Agent": "AntennAR-data-import/1.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
        html = response.read().decode("latin-1", "replace")
    result: dict[str, tuple[date, int]] = {}
    for name, day, clock, size in INDEX_ROW.findall(html):
        result[name.lower()] = (date.fromisoformat(day), int(size))
    return result


def tile_id(site: dict, size: float) -> str:
    return f"{math.floor(site['lat'] / size)}_{math.floor(site['lon'] / size)}"


def apply_day(catalog: dict, catalog_path: Path, data_root: Path, transaction_day: date,
              index: dict[str, tuple[date, int]]) -> dict:
    suffix = transaction_day.strftime("%a").lower()
    publication_day = transaction_day + timedelta(days=1)
    changes: dict[str, dict[str, dict]] = {}
    total_changed = 0

    for group in DAILY_GROUPS:
        filename = f"l_{group}_{suffix}.zip"
        metadata = index.get(filename)
        if metadata is None or metadata[0] != publication_day:
            raise RuntimeError(f"FCC has not published current {filename} yet; keeping the existing snapshot")
        payload = get(DAILY_BASE + filename)
        active_sites, _, changed_ids = read_archive(filename, ALL_STATES, payload, {}, require_active=False)
        sites_by_license: dict[str, dict[str, dict]] = {}
        for site in active_sites:
            sites_by_license.setdefault(site["systemId"], {})[site["id"]] = site
        for system_id in changed_ids:
            # An empty list removes a now-inactive license or one with no
            # mapped LO records. A later transaction day replaces this value.
            changes[system_id] = sites_by_license.get(system_id, {})
        total_changed += len(changed_ids)
        print(f"{filename}: {len(changed_ids):,} changed licenses", file=sys.stderr)

    tile_size = float(catalog.get("tileSizeDegrees", 0.5))
    tiles_by_id = {tile["id"]: tile for tile in catalog.get("tiles", [])}
    changed_tile_sites: dict[str, list[dict]] = {}
    known_services: set[str] = set()
    removed = 0

    # Read one compressed geographic cell at a time. The VPS keeps only the
    # published static cells; this avoids a separate persistent license DB.
    for tile_id_value, tile in list(tiles_by_id.items()) if changes else []:
        path = data_root.parent / tile["path"]
        with path.open("r", encoding="utf-8") as stream:
            payload = json.load(stream)
        old_sites = payload.get("sites", [])
        kept = []
        tile_changed = False
        for site in old_sites:
            known_services.add(site.get("service", ""))
            if site.get("systemId") in changes:
                removed += 1
                tile_changed = True
            else:
                kept.append(site)
        if tile_changed:
            changed_tile_sites[tile_id_value] = kept

    added = 0
    for license_sites in changes.values():
        for site in license_sites.values():
            # Keep the same selected ULS scope as the complete archives. A
            # newly-seen radio service waits for the next complete rebuild.
            if site.get("service") not in known_services:
                continue
            target_tile = tile_id(site, tile_size)
            changed_tile_sites.setdefault(target_tile, []).append(site)
            added += 1

    imported_at = datetime.now(timezone.utc).date().isoformat()
    version = f"{transaction_day.isoformat()}-{datetime.now(timezone.utc):%Y%m%dT%H%M%S}"
    version_dir = data_root / "fcc" / version
    version_dir.mkdir(parents=True, exist_ok=True)

    for tile_id_value, sites in changed_tile_sites.items():
        unique = {site["id"]: site for site in sites}
        ordered = sorted(unique.values(), key=lambda site: (site["service"], site["callSign"], site["id"]))
        if not ordered:
            tiles_by_id.pop(tile_id_value, None)
            continue
        tile_payload = {
            "schemaVersion": 1, "country": "US",
            "source": "FCC Universal Licensing System (ULS) daily license transaction files",
            "sourceUrl": "https://wireless.fcc.gov/uls/documentation/pa_intro24.pdf",
            "sourceDate": transaction_day.isoformat(), "importedAt": imported_at,
            "scope": f"FCC ULS tile {tile_id_value}", "services": catalog.get("services", SERVICE_NAMES),
            "siteCount": len(ordered), "sites": ordered,
        }
        encoded = (json.dumps(tile_payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        path = version_dir / f"{tile_id_value}.json"
        compressed = gzip.compress(encoded, compresslevel=9, mtime=0)
        path.write_bytes(encoded)
        path.with_suffix(".json.gz").write_bytes(compressed)
        tiles_by_id[tile_id_value] = {
            "id": tile_id_value, "path": f"data/fcc/{version}/{tile_id_value}.json",
            "siteCount": len(ordered), "bytes": len(encoded), "transferBytes": len(compressed),
        }

    next_catalog = {
        **catalog,
        "source": "FCC Universal Licensing System (ULS) complete license files plus daily license transactions",
        "sourceDate": transaction_day.isoformat(), "importedAt": imported_at,
        "version": version, "siteCount": max(0, int(catalog.get("siteCount", 0)) - removed + added),
        "tileCount": len(tiles_by_id), "tiles": sorted(tiles_by_id.values(), key=lambda tile: tile["id"]),
    }
    encoded_catalog = (json.dumps(next_catalog, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    gz_path = catalog_path.with_suffix(".json.gz")
    gz_tmp = gz_path.with_suffix(gz_path.suffix + ".tmp")
    json_tmp = catalog_path.with_suffix(catalog_path.suffix + ".tmp")
    gz_tmp.write_bytes(gzip.compress(encoded_catalog, compresslevel=9, mtime=0))
    json_tmp.write_bytes(encoded_catalog)
    gz_tmp.replace(gz_path)
    json_tmp.replace(catalog_path)
    prune_old_tiles(data_root / "fcc", catalog_path)
    print(f"Published FCC ULS through {transaction_day.isoformat()} · {total_changed:,} changed licenses · {removed:,} old locations removed · {added:,} active locations added", file=sys.stderr)
    return next_catalog


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="FCC site output path; catalog is written beside it")
    parser.add_argument("--max-days", type=int, default=6, help="Maximum daily-file catch-up window; a full rebuild is needed after this")
    args = parser.parse_args()
    data_root = args.output.parent
    catalog_path = data_root / "fcc-catalog.json"
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    last_date = date.fromisoformat(catalog["sourceDate"])
    target_date = datetime.now(timezone.utc).date() - timedelta(days=1)
    if target_date <= last_date:
        print(f"FCC catalog already covers {target_date.isoformat()} (source {last_date.isoformat()})", file=sys.stderr)
        return
    gap = (target_date - last_date).days
    if gap > args.max_days:
        raise RuntimeError(f"FCC catalog is {gap} days behind; run the weekly complete import before applying daily updates")
    index = daily_index()
    for offset in range(1, gap + 1):
        transaction_day = last_date + timedelta(days=offset)
        catalog = apply_day(catalog, catalog_path, data_root, transaction_day, index)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as exc:
        print(f"FCC daily update failed: {exc}", file=sys.stderr)
        sys.exit(1)
