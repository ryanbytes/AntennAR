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
from collections import OrderedDict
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


def registrations_from_archive(zf: zipfile.ZipFile, states: set[str]) -> tuple[dict[str, bytes], str]:
    stamps = [datetime(*f.date_time, tzinfo=timezone.utc) for f in zf.infolist() if f.filename.lower().endswith(".dat")]
    source_date = max(stamps, default=datetime.now(timezone.utc)).date().isoformat()
    # Keep only the small fields needed for bearing cards. Streaming the output
    # by tile avoids holding 160k full Python dictionaries in memory on the VPS.
    registrations: dict[str, bytes] = {}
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
        state, city, address = row[25].strip().upper(), row[24].strip(), row[23].strip()
        fields = (row[4].strip(), row[8].strip(), state, city, address, row[28].strip(), "")
        registrations[reg] = "\0".join(fields).encode("latin-1")
    for row in rows(zf, "en"):
        if len(row) < 10 or row[0] != "EN" or row[1].strip() != "REG":
            continue
        reg = row[3].strip()
        if reg in registrations and row[5].strip() == "O" and row[9].strip():
            existing = registrations[reg]
            if existing.endswith(b"\0"):
                registrations[reg] = existing + row[9].strip().encode("latin-1")
    return registrations, source_date


def stream_tiles(zf: zipfile.ZipFile, registrations: dict[str, bytes], version_dir: Path, shared: dict, tile_size: float) -> tuple[list[dict], int]:
    handles: OrderedDict[str, object] = OrderedDict()
    touched: set[str] = set()
    tile_counts: dict[str, int] = {}
    count = 0

    def write_site(tile_id: str, site: dict) -> None:
        handle = handles.pop(tile_id, None)
        if handle is None:
            path = version_dir / f"{tile_id}.json.tmp"
            if tile_id in touched:
                handle = path.open("a", encoding="utf-8")
            else:
                touched.add(tile_id)
                handle = path.open("w", encoding="utf-8")
                header = {**shared, "scope": f"FCC ASR structure tile {tile_id}", "siteCount": 0, "sites": []}
                handle.write(json.dumps({k:v for k,v in header.items() if k != "sites"}, separators=(",", ":"))[:-1] + ',"sites":[')
            if len(handles) >= 64:
                _, old = handles.popitem(last=False)
                old.close()
        elif handles:
            pass
        if tile_counts.get(tile_id, 0):
            handle.write(",")
        handle.write(json.dumps(site, ensure_ascii=False, separators=(",", ":")))
        handles[tile_id] = handle
        tile_counts[tile_id] = tile_counts.get(tile_id, 0) + 1

    for row in rows(zf, "co"):
        if len(row) < 15 or row[0] != "CO" or row[1].strip() != "REG" or row[5].strip() != "T":
            continue
        reg = row[3].strip()
        raw = registrations.pop(reg, None)
        if raw is None:
            continue
        lat, lon = dms(row[6], row[7], row[8], row[9]), dms(row[11], row[12], row[13], row[14])
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        lat, lon = round(lat, 6), round(lon, 6)
        reg_no = reg
        system_id, status, state, city, address, height, owner = (value.decode("latin-1") for value in raw.split(b"\0"))
        site = {
            "id": f"US:ASR:{reg_no}", "recordType": "asr-structure", "country": "US",
            "registrationNumber": reg_no, "systemId": system_id, "statusCode": status,
            "statusName": "Constructed" if status == "C" else "Granted · construction not confirmed",
            "licensee": owner, "callSign": reg_no, "service": "ASR", "serviceName": "Antenna structure registration",
            "state": state, "city": city, "siteName": address, "lat": lat, "lon": lon,
            "frequencies": [], "heightMeters": _num(height),
            "recordUrl": f"https://wireless2.fcc.gov/UlsApp/AsrSearch/asrRegistrationSearch.jsp?regKey={reg_no}",
        }
        tile_id = f"{math.floor(lat / tile_size)}_{math.floor(lon / tile_size)}"
        write_site(tile_id, site)
        count += 1
    for handle in handles.values():
        handle.close()
    tiles: list[dict] = []
    for tile_id in sorted(touched):
        path = version_dir / f"{tile_id}.json.tmp"
        with path.open("a", encoding="utf-8") as stream:
            stream.write("]}")
        text = path.read_text(encoding="utf-8").replace('"siteCount":0', f'"siteCount":{tile_counts[tile_id]}', 1)
        path.write_text(text, encoding="utf-8")
        final = version_dir / f"{tile_id}.json"
        path.replace(final)
        compressed = gzip.compress(final.read_bytes(), compresslevel=9, mtime=0)
        final.with_suffix(".json.gz").write_bytes(compressed)
        tiles.append({"id": tile_id, "path": f"data/asr/{version_dir.name}/{tile_id}.json", "siteCount": tile_counts[tile_id], "bytes": final.stat().st_size, "transferBytes": len(compressed)})
    return tiles, count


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
    zf = zipfile.ZipFile(BytesIO(payload))
    registrations, source_date = registrations_from_archive(zf, states)
    del payload
    imported_at = datetime.now(timezone.utc).date().isoformat()
    out = args.output
    tile_size = 0.5
    version = f"{source_date}-{imported_at}-{datetime.now(timezone.utc):%H%M%S}"
    version_dir = out.parent / "asr" / version
    version_dir.mkdir(parents=True, exist_ok=True)
    shared = {
        "schemaVersion": 1, "country": "US", "source": "FCC Antenna Structure Registration (ASR) complete registration public access file",
        "sourceUrl": "https://data.fcc.gov/download/pub/uls/complete/r_tower.zip", "sourceDate": source_date,
        "importedAt": imported_at, "scope": "Active FCC antenna-structure registrations with FCC tower coordinates",
    }
    tiles, site_count = stream_tiles(zf, registrations, version_dir, shared, tile_size)
    catalog = {**shared, "version": version, "tileSizeDegrees": tile_size, "siteCount": site_count, "tileCount": len(tiles), "tiles": tiles}
    raw = (json.dumps(catalog, separators=(",", ":")) + "\n").encode()
    out.parent.mkdir(parents=True, exist_ok=True)
    gz = out.parent / "asr-catalog.json.gz"
    tmp = out.parent / "asr-catalog.json.tmp"
    gztmp = gz.with_suffix(".json.gz.tmp")
    gztmp.write_bytes(gzip.compress(raw, compresslevel=9, mtime=0)); tmp.write_bytes(raw)
    gztmp.replace(gz); tmp.replace(out.parent / "asr-catalog.json")
    prune_old_versions(out.parent, catalog)
    print(f"FCC ASR: {site_count:,} active structures · {len(tiles):,} tiles · source {source_date} · import {imported_at}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as exc:
        print(f"FCC ASR import failed: {exc}", file=sys.stderr)
        sys.exit(1)
