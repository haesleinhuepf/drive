"""Download a grid of OpenStreetMap tiles around a start coordinate into mapdata/.

Mirrors the tiling in js/world.js / js/geo.js and the Overpass query in js/osm.js,
so the resulting files are picked up by the game as cached tiles.

Usage:
    python scripts/download_tiles.py                     # default start (Leipzig Hbf)
    python scripts/download_tiles.py 51.34366 12.38193   # custom start
    python scripts/download_tiles.py --size 7 --force    # 7x7 grid, overwrite existing
"""
import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

# keep in sync with js/main.js, js/world.js, js/geo.js and js/osm.js
DEFAULT_LAT, DEFAULT_LON = 51.34366, 12.38193
TILE = 600  # meters
M_PER_DEG_LAT = 110574
M_PER_DEG_LON = 111320
ENDPOINTS = [
    #"https://overpass-api.de/api/interpreter",
    #"https://overpass.kumi.systems/api/interpreter",
    #"https://overpass.private.coffee/api/interpreter",
    "https://ovp.dresel.systems/api/interpreter",
]
MAX_ATTEMPTS_PER_SERVER = 2
REQUEST_TIMEOUT = 20  # seconds

MAPDATA = Path(__file__).resolve().parent.parent / "mapdata"


class Projection:
    """Local metric projection around an origin (x = east, z = south)."""

    def __init__(self, lat, lon):
        self.lat0 = lat
        self.lon0 = lon
        self.kx = M_PER_DEG_LON * math.cos(math.radians(lat))

    def to_geo(self, x, z):
        return self.lat0 - z / M_PER_DEG_LAT, self.lon0 + x / self.kx


def tile_bounds(proj, i, j):
    """(south, west, north, east) of tile (i, j), as World.tileBounds does."""
    south, west = proj.to_geo(i * TILE, (j + 1) * TILE)
    north, east = proj.to_geo((i + 1) * TILE, j * TILE)
    return south, west, north, east


def tile_filename(south, west, north, east):
    lat = (south + north) / 2
    lon = (west + east) / 2
    return f"{lat:.5f}_{lon:.5f}.json"


def overpass_query(south, west, north, east):
    bb = f"{south},{west},{north},{east}"
    return f"""[out:json][timeout:30];(
    way["highway"]["highway"!~"^(steps|proposed|construction|corridor|elevator)$"]["tunnel"!="yes"]({bb});
    way["railway"~"^(tram|light_rail)$"]["tunnel"!="yes"]({bb});
    way["building"]({bb});
    relation["building"]["type"="multipolygon"]({bb});
    way["waterway"~"^(river|stream|canal)$"]({bb});
    way["natural"~"^(water|wood)$"]({bb});
    way["landuse"~"^(forest|grass|meadow|recreation_ground|village_green|cemetery|farmland|residential|industrial|commercial|retail)$"]({bb});
    way["leisure"~"^(park|garden|pitch|playground|golf_course)$"]({bb});
    node["natural"="tree"]({bb});
  );out geom;"""


def download(bounds, rotation):
    """Fetch the tile's elements, trying each server up to MAX_ATTEMPTS_PER_SERVER times."""
    body = urllib.parse.urlencode({"data": overpass_query(*bounds)}).encode()
    attempts = [(rotation + k) % len(ENDPOINTS) for k in range(len(ENDPOINTS))] * MAX_ATTEMPTS_PER_SERVER
    last_error = None
    for n, idx in enumerate(attempts, 1):
        url = ENDPOINTS[idx]
        host = urllib.parse.urlparse(url).hostname
        print(f"  … {host} (attempt {n}/{len(attempts)})", flush=True)
        t0 = time.time()
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Content-Type": "application/x-www-form-urlencoded",
                "User-Agent": "drive-tile-downloader/1.0",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT) as res:
                data = json.load(res)
            elements = data.get("elements", [])
            print(f"  ✓ {host} ({len(elements)} elements, {time.time() - t0:.1f} s)")
            return elements
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, OSError) as e:
            print(f"  ✗ {host}: {e}")
            last_error = e
            time.sleep(0.4 * n)
    raise RuntimeError(f"all Overpass servers failed: {last_error}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("lat", nargs="?", type=float, default=DEFAULT_LAT, help="start latitude")
    parser.add_argument("lon", nargs="?", type=float, default=DEFAULT_LON, help="start longitude")
    parser.add_argument("--size", type=int, default=5, help="grid size (odd number, default 5)")
    parser.add_argument("--force", action="store_true", help="re-download tiles that already exist")
    args = parser.parse_args()

    if args.size < 1 or args.size % 2 == 0:
        parser.error("--size must be a positive odd number")

    proj = Projection(args.lat, args.lon)
    MAPDATA.mkdir(exist_ok=True)
    r = args.size // 2
    tiles = [(i, j) for j in range(-r, r + 1) for i in range(-r, r + 1)]
    failed = []

    print(f"Start {args.lat:.5f}, {args.lon:.5f} — {args.size}x{args.size} tiles into {MAPDATA}")
    for n, (i, j) in enumerate(tiles, 1):
        bounds = tile_bounds(proj, i, j)
        path = MAPDATA / tile_filename(*bounds)
        prefix = f"[{n}/{len(tiles)}] tile ({i:+d},{j:+d}) {path.name}"
        if path.exists() and not args.force:
            print(f"{prefix}: exists, skipped")
            continue
        print(prefix)
        try:
            elements = download(bounds, rotation=n % len(ENDPOINTS))
        except RuntimeError as e:
            print(f"  ✗ giving up: {e}")
            failed.append(path.name)
            continue
        path.write_text(json.dumps({"elements": elements}, separators=(",", ":")), encoding="utf-8")
        time.sleep(1)  # be polite to the public Overpass servers

    if failed:
        print(f"\n{len(failed)} tile(s) failed: {', '.join(failed)}")
        sys.exit(1)
    print("\nDone.")


if __name__ == "__main__":
    main()
