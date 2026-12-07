#!/usr/bin/env python3
"""Build a separate compact FCC ASR structure layer from the official archive."""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import urllib.request
import zipfile
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path

URL = "https://data.fcc.gov/download/pub/uls/complete/r_tower.zip"
US_STATES = set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC AS GU MP PR VI".split())


def get_archive() -> bytes:
    # FCC's public file host rejects custom User-Agent strings.
    with urllib.request.urlopen(urllib.request.Request(URL), timeout=180) as response:
        payload = response.read()
    if not zipfile.is_zipfile(BytesIO(payload)):
        raise RuntimeError("FCC response was not a ZIP archive")
    return payload


def rows(zf: zipfile.ZipFile, name: str):
    member = next((item for item in zf.namelist() if Path(item).name.lower() == f"{name}.dat"), None)
    if not member:
        raise RuntimeError(f"FCC ASR archive is missing {name}.dat")
    with zf.open(member) as stream:
        for raw in stream:
            yield raw.decode("latin-1").rstrip("\r\n").split("|")


def dms(deg: str, minute: str, second: str, direction: str) -> float | None:
    try:
        value = float(deg) + float(minute) / 60 + float(second) / 3600
        return -value if direction.upper() in {"S", "W"} else value
    except (ValueError, TypeError):
        return None


def build(payload: bytes, states: set[str]) -> tuple[list[dict], str]:
    zf = zipfile.ZipFile(BytesIO(payload))
    stamps = [datetime(*f.date_time, tzinfo=timezone.utc) for f in zf.infolist() if f.filename.lower().endswith(".dat")]
    source_date = max(stamps, default=datetime.now(timezone.utc)).date().isoformat()
    registrations: dict[str, dict] = {}
    for row in rows(zf, "ra"):
        if len(row) < 33 or row[0] != "RA" or row[1].strip() != "REG":
            continue
        # FCC code table: G=Granted, C=Constructed are active registration states;
        # A=Cancelled, I=Dismantled, T=Terminated and the other codes are excluded.
        # The separate archive flag must be C (current version).
        if row[8].strip() not in {"G", "C"} or row[15].strip() != "C" or row[25].strip().upper() not in states:
            continue
        if row[13].strip():
            continue
        reg = row[3].strip()
        registrations[reg] = {
            "id": f"US:ASR:{reg}", "recordType": "asr-structure", "country": "US",
            "registrationNumber": reg, "systemId": row[4].strip(), "statusCode": row[8].strip(),
            "statusName": "Constructed" if row[8].strip() == "C" else "Granted · construction not confirmed",
            "licensee": "", "callSign": reg, "service": "ASR", "serviceName": "Antenna structure registration",
            "state": row[25].strip().upper(), "city": row[24].strip(), "siteName": row[23].strip(),
            "lat": None, "lon": None, "frequencies": [], "heightMeters": _num(row[28]),
            "recordUrl": f"https://wireless2.fcc.gov/UlsApp/AsrSearch/asrRegistrationSearch.jsp?regKey={reg}",
        }
    for row in rows(zf, "en"):
        if len(row) < 10 or row[0] != "EN" or row[1].strip() != "REG":
            continue
        reg = row[3].strip()
        if reg in registrations and row[5].strip() == "O" and row[9].strip():
            registrations[reg]["licensee"] = row[9].strip()
    counts = 0
    for row in rows(zf, "co"):
        if len(row) < 15 or row[0] != "CO" or row[1].strip() != "REG" or row[5].strip() != "T":
            continue
        reg = row[3].strip()
        site = registrations.get(reg)
        if not site:
            continue
        lat, lon = dms(row[6], row[7], row[8], row[9]), dms(row[11], row[12], row[13], row[14])
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        # A registration can have several coordinate records; use the FCC tower
        # point, not array element coordinates, for the national structure marker.
        site["lat"], site["lon"] = round(lat, 6), round(lon, 6)
        counts += 1
    return [s for s in registrations.values() if s["lat"] is not None], source_date


def _num(value: str) -> float | None:
    try:
        return float(value) if value.strip() else None
    except ValueError:
        return None


def prune_old_versions(root: Path, catalog: dict, keep_days: int = 3) -> None:
    referenced = {Path(item["path"]).as_posix() for item in catalog.get("tiles", [])}
    cutoff = datetime.now(timezone.utc).timestamp() - keep_days * 86400
    for path in (root / "asr").glob("*/*.json"):
        if path.relative_to(root).as_posix() in referenced or path.stat().st_mtime >= cutoff:
            continue
        path.unlink(missing_ok=True)
        path.with_suffix(".json.gz").unlink(missing_ok=True)
        try:
            path.parent.rmdir()
        except OSError:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--states", default=",".join(sorted(US_STATES)), help="Two-letter state/territory codes")
    parser.add_argument("--output", type=Path, default=Path("public/data/asr-sites.json"))
    args = parser.parse_args()
    states = {x.strip().upper() for x in args.states.split(",") if x.strip()}
    payload = get_archive()
    sites, source_date = build(payload, states)
    imported_at = datetime.now(timezone.utc).date().isoformat()
    out = args.output
    tile_size = 0.5
    version = f"{source_date}-{imported_at}-{datetime.now(timezone.utc):%H%M%S}"
    version_dir = out.parent / "asr" / version
    version_dir.mkdir(parents=True, exist_ok=True)
    grouped: dict[tuple[int, int], list[dict]] = {}
    for site in sites:
        grouped.setdefault((math.floor(site["lat"] / tile_size), math.floor(site["lon"] / tile_size)), []).append(site)
    shared = {
        "schemaVersion": 1, "country": "US", "source": "FCC Antenna Structure Registration (ASR) complete registration public access file",
        "sourceUrl": "https://data.fcc.gov/download/pub/uls/complete/r_tower.zip", "sourceDate": source_date,
        "importedAt": imported_at, "scope": "Active FCC antenna-structure registrations with FCC tower coordinates",
    }
    tiles = []
    for (la, lo), items in sorted(grouped.items()):
        tile_id = f"{la}_{lo}"
        body = (json.dumps({**shared, "scope": f"FCC ASR structure tile {tile_id}", "siteCount": len(items), "sites": items}, separators=(",", ":")) + "\n").encode()
        path = version_dir / f"{tile_id}.json"
        path.write_bytes(body)
        compressed = gzip.compress(body, compresslevel=9, mtime=0)
        path.with_suffix(".json.gz").write_bytes(compressed)
        tiles.append({"id": tile_id, "path": f"data/asr/{version}/{tile_id}.json", "siteCount": len(items), "bytes": len(body), "transferBytes": len(compressed)})
    catalog = {**shared, "version": version, "tileSizeDegrees": tile_size, "siteCount": len(sites), "tileCount": len(tiles), "tiles": tiles}
    raw = (json.dumps(catalog, separators=(",", ":")) + "\n").encode()
    out.parent.mkdir(parents=True, exist_ok=True)
    gz = out.parent / "asr-catalog.json.gz"
    tmp = out.parent / "asr-catalog.json.tmp"
    gztmp = gz.with_suffix(".json.gz.tmp")
    gztmp.write_bytes(gzip.compress(raw, compresslevel=9, mtime=0)); tmp.write_bytes(raw)
    gztmp.replace(gz); tmp.replace(out.parent / "asr-catalog.json")
    prune_old_versions(out.parent, catalog)
    print(f"FCC ASR: {len(sites):,} active structures · {len(tiles):,} tiles · source {source_date} · import {imported_at}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as exc:
        print(f"FCC ASR import failed: {exc}", file=sys.stderr)
        sys.exit(1)
