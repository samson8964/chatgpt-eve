"""Plan all-high-sec stargate routes and optionally queue in-game waypoints.

Examples:
  python -m v4.eve_route --start Amarr --faction blood-raiders
  python -m v4.eve_route --start Kulu --via Soumi Choga Imih Neesher Ordion
  python -m v4.eve_route --start Amarr --region Kor-Azor --send --character MikeChong

The last example requires character consent at the project's /auth-route page
and the existing EVE bridge credential. The Actions workflow uses the existing
EVE_MAIL_API_KEY secret for location and send operations. --summary publishes counts
only, since this repository's Actions logs can be seen publicly.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
from pathlib import Path
import sys
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from urllib.parse import urlencode

SDE = "https://sde.evetech.net/tranquility/latest/"
ESI = "https://esi.evetech.net"
BRIDGE = "https://eve-contract-opener.99617224.workers.dev"
HEADERS = {
    "User-Agent": "chatgpt-eve route planner (github.com/samson8964/chatgpt-eve)",
    "X-Compatibility-Date": "2025-12-16",
}
FACTIONS = json.loads((Path(__file__).resolve().parents[1] / "cloudflare" / "route_factions.json").read_text(encoding="utf-8"))
BLOOD_RAIDER_REGIONS = FACTIONS["blood-raiders"]
BEAM_WIDTH = 64


class RouteError(RuntimeError):
    """Error safe to show in the command output."""


@dataclass(frozen=True)
class System:
    id: int
    name: str
    local_name: str
    region: str
    security: float


def fetch(url, *, body=None, token=None):
    headers = dict(HEADERS)
    if token:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = Request(url, headers=headers, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urlopen(request, timeout=35) as response:
            data = response.read()
            if data.startswith(b"\x1f\x8b"):
                data = gzip.decompress(data)
            return data, response.headers.get("Last-Modified")
    except HTTPError as exc:
        if body is not None:
            try:
                failure = json.load(exc)
                code = failure.get("error")
                safe_code = code if code in {
                    "authorization_required", "location_failed", "origin_mismatch",
                    "waypoint_failed", "waypoint_response_unknown", "duplicate_suppressed",
                    "inspect_partial_route", "too_many_hops", "no_safe_route", "map_unavailable",
                } else "request_failed"
                count = failure.get("accepted", 0)
                if isinstance(count, int) and count >= 0:
                    raise RouteError(f"{safe_code} HTTP {exc.code}, ESI acknowledged {count} waypoints") from None
            except (ValueError, AttributeError):
                pass
        raise RouteError(f"HTTP {exc.code} from {request.host}") from None
    except (OSError, URLError):
        if body is not None:
            raise RouteError("Send result unknown. Inspect the route in game before retrying.") from None
        raise RouteError(f"Could not read {request.host}") from None


def read_sde(file_name, release):
    data, _ = fetch(SDE.replace("latest/", release + "/") + file_name + ".jsonl")
    return [json.loads(row) for row in data.splitlines()]


def read_map():
    import re
    release = json.loads(fetch(SDE)[0])["release"]
    if not re.fullmatch(r"\d{8}T\d{6}Z", release):
        raise RouteError("Invalid SDE release")
    with ThreadPoolExecutor(max_workers=3) as pool:
        systems, gates, regions = pool.map(lambda name: read_sde(name, release), ("mapSolarSystems", "mapStargates", "mapRegions"))
    region_names = {row["regionID"]: row["name"]["en"] for row in regions}
    high_sec = {}
    for row in systems:
        security = math.floor(row["securityStatus"] * 10 + 0.5) / 10
        if security >= 0.5:
            system_id, names = row["solarSystemID"], row["name"]
            high_sec[system_id] = System(
                system_id, names["en"], names.get("zh", ""),
                region_names[row["regionID"]], security,
            )
    adjacent = defaultdict(set)
    for gate in gates:
        source, dest = gate["solarSystemID"], gate["destination"]["solarSystemID"]
        if source in high_sec and dest in high_sec:
            adjacent[source].add(dest)
    return high_sec, {system: sorted(n for n in adjacent[system] if system in adjacent[n]) for system in high_sec}


def resolve(systems, name, *, summary=False):
    key = name.strip().casefold()
    matches = [item.id for item in systems.values()
               if key in (str(item.id), item.name.casefold(), item.local_name.casefold())]
    if key and len(matches) == 1:
        return matches[0]
    raise RouteError("Unknown or ambiguous high-sec system" + ("" if summary else f": {name}"))


def origins_from(graph, start):
    parent = {start: None}
    distance = {start: 0}
    queue = deque([start])
    while queue:
        current = queue.popleft()
        for neighbor in graph[current]:
            if neighbor not in parent:
                parent[neighbor] = current
                distance[neighbor] = distance[current] + 1
                queue.append(neighbor)
    return parent, distance


def trace(parent, dest):
    path = [dest]
    while parent[path[-1]] is not None:
        path.append(parent[path[-1]])
    return path[::-1]


def exact_route(graph, stops):
    route = [stops[0]]
    for dest in stops[1:]:
        parent, _ = origins_from(graph, route[-1])
        if dest not in parent:
            raise RouteError("No all-high-sec path between the requested systems")
        route.extend(trace(parent, dest)[1:])
    return route


def choose_scan_route(systems, graph, start, regions, count, jumps):
    parent, distance = origins_from(graph, start)
    candidate_ids = {key for key in parent if key != start and systems[key].region.casefold() in regions}
    if not candidate_ids:
        raise RouteError("No reachable high-sec system in the selected regions")

    def penalty(system_id):
        # Prefer 0.5/0.6 and quieter systems, while retaining the option to
        # cross a busier system to reach a useful cluster.
        nearby = len(candidate_ids.intersection(graph[system_id]))
        return (min(jumps.get(system_id, 45), 180) + 55 * (systems[system_id].security > 0.6)
                + 7 * max(0, 4 - nearby))

    transit = {key: set(trace(parent, key)[:-1]) for key in candidate_ids}
    paths = [(80 * distance[key] + penalty(key), (key,)) for key in candidate_ids]
    for _ in range(1, count):
        # Keep per-start candidates to avoid losing quieter branches while
        # selecting the best connected scan chain.
        by_start = defaultdict(list)
        for score, path in paths:
            for neighbor in graph[path[-1]]:
                if (neighbor in candidate_ids and neighbor not in path
                        and neighbor not in transit[path[0]]):
                    by_start[path[0]].append((score + penalty(neighbor), path + (neighbor,)))
        paths = [item for candidates in by_start.values() for item in sorted(candidates)[:BEAM_WIDTH]]
        if not paths:
            raise RouteError("No scan chain of the requested length was found in the selected regions")
    _, scan = min(paths)
    return trace(parent, scan[0])[:-1] + list(scan), list(scan)


def bridge_key():
    credential = os.environ.get("EVE_MAIL_API_KEY")
    if not credential and sys.platform == "win32":
        from v4.local_bridge_auth import get_bridge_key
        credential = get_bridge_key()
    if not credential:
        raise RouteError("EVE bridge credential unavailable")
    return credential


def current_location(character):
    query = urlencode({"character": character})
    data, _ = fetch(BRIDGE + "/api/route-location?" + query, token=bridge_key())
    result = json.loads(data)
    system_id = result.get("solar_system_id")
    if not result.get("ok") or not isinstance(system_id, int):
        raise RouteError("Could not verify current EVE location")
    return str(system_id)


def publish(start, waypoints, character):
    if not waypoints or len(set([start, *waypoints])) != len(waypoints) + 1:
        raise RouteError("Send requires a route with at least one jump and no repeated systems")
    credential = bridge_key()
    body = {"character": character, "origin": start, "waypoints": waypoints}
    data, _ = fetch(BRIDGE + "/api/route-waypoints", body=body, token=credential)
    result = json.loads(data)
    if not result.get("ok") or result.get("accepted") != len(waypoints):
        raise RouteError("Send result unknown. Inspect the route in game before retrying.")
    return result["accepted"]


def run(args):
    systems, graph = read_map()
    start = resolve(systems, args.start or current_location(args.character), summary=args.summary)
    traffic_at = None
    if args.via:
        stops = [resolve(systems, name, summary=args.summary) for name in args.via]
        route = exact_route(graph, [start, *stops])
        scan = []
    else:
        regions = args.region or FACTIONS[args.faction or "blood-raiders"]
        traffic, traffic_at = fetch(ESI + "/universe/system_jumps/")
        jumps = {item["system_id"]: item["ship_jumps"] for item in json.loads(traffic)}
        route, scan = choose_scan_route(
            systems, graph, start, {name.casefold() for name in regions}, args.stops, jumps,
        )
    if any(systems[a].security < 0.5 or systems[b].security < 0.5 or
           b not in graph[a] or a not in graph[b] for a, b in zip(route, route[1:])):
        raise RouteError("High-sec gate verification failed")
    result = {"jumps": len(route) - 1, "scan_stops": len(scan), "esi_acknowledged": 0}
    if traffic_at:
        result["traffic_snapshot"] = traffic_at
    if not args.summary:
        result["route"] = [vars(systems[key]) for key in route]
        result["scan_system_ids"] = scan
    if args.send:
        result["esi_acknowledged"] = publish(start, route[1:], args.character)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--start", help="Current system, or omit to read the authorized character location")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--via", nargs="+", metavar="SYSTEM", help="Visit the listed systems in order")
    mode.add_argument("--region", nargs="+", metavar="REGION", help="Search these English region names")
    mode.add_argument("--faction", choices=sorted(FACTIONS), help="Search the supported faction's regions")
    parser.add_argument("--stops", type=int, default=10)
    parser.add_argument("--character", default="MikeChong")
    parser.add_argument("--send", action="store_true")
    parser.add_argument("--summary", action="store_true", help="Omit system names and IDs from output")
    args = parser.parse_args()
    if not 1 <= args.stops <= 30:
        parser.error("--stops must be between 1 and 30")
    if args.send and not args.character:
        parser.error("--send needs --character")
    try:
        print(json.dumps(run(args), ensure_ascii=False, indent=2))
    except (RouteError, ValueError, KeyError) as exc:
        print(str(exc) if isinstance(exc, RouteError) else "Unexpected data returned by EVE", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
