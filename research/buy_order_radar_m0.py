"""M0 public snapshot audit, independent of V4. Read only; no credentials, mail or trading."""
from __future__ import annotations
import argparse
import bz2
import csv
import hashlib
import json
import math
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from functools import lru_cache
from pathlib import Path

STATIONS = {
    1050474463169: "74L2-U BANESTAR", 1049588174021: "C-J6MT",
    1040804972352: "O4T", 1048663825563: "R-ARKN",
    1046664001931: "UALX-3", 1049633275448: "HY-RWO",
}
JITA = 60003760
REQUIRED = {"order_id", "type_id", "location_id", "is_buy_order", "price",
            "volume_remain", "volume_total", "issued", "duration", "range",
            "min_volume", "http_last_modified", "region_id"}

@lru_cache(maxsize=8192)
def timestamp(s):
    try:
        t = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        try:
            t = parsedate_to_datetime(s)
        except (ValueError, TypeError):
            return None
    if t.tzinfo is None:
        return None
    return t.astimezone(timezone.utc)

def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024*1024), b""):
            h.update(block)
    return h.hexdigest()

def verify_snapshot(path, manifest):
    record = manifest.get("snapshot_hashes", {}).get("market_orders")
    if not isinstance(record, dict):
        raise ValueError("missing/invalid market snapshot manifest object")
    expected = record.get("sha256")
    size = record.get("bytes")
    if not isinstance(expected, str) or len(expected) != 64:
        raise ValueError("missing/invalid manifest SHA256")
    if not path.is_file() or path.is_symlink():
        raise ValueError("public snapshot file missing/not regular")
    if not isinstance(size, int) or path.stat().st_size != size:
        raise ValueError("public snapshot size mismatch")
    if digest(path) != expected:
        raise ValueError("public snapshot SHA256 mismatch")
    return expected

def parse(row):
    return dict(id=int(row["order_id"]), typ=int(row["type_id"]),
                loc=int(row["location_id"]), price=float(row["price"]),
                rem=int(row["volume_remain"]), total=int(row["volume_total"]),
                issued=row["issued"], duration=int(row["duration"]),
                range=row["range"], minimum=int(row["min_volume"]),
                region=int(row["region_id"]), at=timestamp(row["http_last_modified"]))

def read_book(path):
    target, jita = {}, {}
    count = 0
    with bz2.open(path, "rt", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        if not REQUIRED.issubset(reader.fieldnames or []):
            raise ValueError("missing CSV fields: " + str(REQUIRED - set(reader.fieldnames or [])))
        for row in reader:
            count += 1
            if row["is_buy_order"].strip().lower() not in {"true", "1", "t"}:
                continue
            loc = int(row["location_id"])
            if loc not in STATIONS and loc != JITA:
                continue
            o = parse(row)
            if (not math.isfinite(o["price"]) or o["price"] <= 0 or
                not 0 <= o["rem"] <= o["total"] or o["minimum"] < 1):
                raise ValueError("invalid selected order")
            if o["rem"] == 0:
                continue
            book = jita if loc == JITA else target
            if o["id"] in book and book[o["id"]] != o:
                raise ValueError("conflicting duplicate selected order")
            book[o["id"]] = o
    return target, jita, count

def reduction(old, new):
    # A surviving order with unchanged terms and a strictly newer source snapshot.
    if any(old[k] != new[k] for k in
           ("id", "typ", "loc", "price", "total", "issued", "duration", "range", "minimum", "region")):
        return 0
    if not old["at"] or not new["at"]:
        return 0
    gap = (new["at"] - old["at"]).total_seconds()
    if not 0 < gap <= 3*3600:
        return 0
    return max(0, old["rem"] - new["rem"])

def median_price(events):
    half = sum(e["qty"] for e in events) / 2
    running = 0
    for e in sorted(events, key=lambda e: e["price"]):
        running += e["qty"]
        if running >= half:
            return e["price"]
    raise ValueError("empty events")

def jita_exit(book, quantity):
    # Conservative observed depth; no claim the historical liquidity survives.
    remaining = quantity
    gross = 0.0
    for o in sorted(book, key=lambda o: -o["price"]):
        n = min(o["rem"], remaining)
        if n < o["minimum"]:
            continue
        gross += n * o["price"]
        remaining -= n
        if remaining == 0:
            break
    return quantity - remaining, gross

def audit(root, last, top):
    folders = sorted((root / "runs").glob("*"), key=lambda p: p.name)[-last:]
    valid, skipped, duplicate = [], [], []
    prev, current, jita = {}, {}, {}
    seen = set()
    events = defaultdict(list)
    stations_seen = Counter()
    ranges_seen = defaultdict(set)
    first, latest = None, None
    for index, folder in enumerate(folders, 1):
        print(f'M0 {index}/{len(folders)} {folder.name}', file=sys.stderr, flush=True)
        try:
            m = json.loads((folder / "manifest.json").read_text(encoding="utf-8-sig"))
            if m.get("status") != "SHADOW_RECORDED" or m.get("source_input_integrity") != "ALL_PARSED":
                raise ValueError("run not completed/parsed")
            path = folder / "source" / "market_orders.csv.bz2"
            expected = verify_snapshot(path, m)
            if expected in seen:
                duplicate.append(folder.name)
                continue
            cur, bids, rows = read_book(path)
            if m.get("source_market_orders") is not None and rows != int(m["source_market_orders"]):
                raise ValueError("public raw row count mismatch")
            if not bids:
                raise ValueError("no Jita buy orders")
        except (OSError, ValueError, TypeError, KeyError, EOFError, csv.Error) as e:
            skipped.append({"run": folder.name, "reason": str(e)[:160]})
            prev = {}
            continue
        seen.add(expected)
        valid.append(folder.name)
        first = first or folder.name
        latest = folder.name
        for oid, o in cur.items():
            stations_seen[o["loc"]] += 1
            ranges_seen[o["loc"]].add(o["range"])
            if oid not in prev:
                continue
            n = reduction(prev[oid], o)
            if n:
                events[(o["loc"], o["typ"])].append(
                    {"order_id": oid, "qty": n, "price": o["price"], "range": o["range"],
                     "from": prev[oid]["at"].isoformat(), "to": o["at"].isoformat()})
        current, jita, prev = cur, bids, cur
    current_by = defaultdict(list)
    jita_by = defaultdict(list)
    for o in current.values():
        current_by[(o["loc"], o["typ"])].append(o)
    for o in jita.values():
        jita_by[o["typ"]].append(o)
    ranked = []
    for (loc, typ), es in events.items():
        q = sum(e["qty"] for e in es)
        p = median_price(es)
        available, gross = jita_exit(jita_by[typ], q)
        if not available:
            continue
        cost = available * p
        spread = gross - cost
        if spread <= 0:
            continue
        local = current_by[(loc, typ)]
        ranked.append({"station": STATIONS[loc], "location_id": loc, "type_id": typ,
                       "inferred_quantity": q, "event_count": len(es),
                       "historical_weighted_median": p,
                       "historical_range_values": sorted({e["range"] for e in es}),
                       "last_event_at": max(e["to"] for e in es),
                       "latest_public_anchored_buy_count": len(local),
                       "latest_public_anchored_max_bid": max((o["price"] for o in local), default=None),
                       "latest_jita_matched_quantity": available,
                       "latest_jita_vwap": round(gross/available, 2),
                       "gross_spread_isk": round(spread, 2),
                       "gross_roi_pct": round(100*spread/cost, 2),
                       "event_examples": es[-3:],
                       "competition": "UNKNOWN_PUBLIC_ONLY",
                       "actual_trade_station": "UNKNOWN_FOR_RANGED_ORDERS",
                       "status": "RESEARCH_ONLY_BEFORE_FEES_HAUL_AND_FULL_BOOK"})
    ranked.sort(key=lambda x: (-x["gross_spread_isk"], -x["gross_roi_pct"]))
    coverage = []
    for loc, name in STATIONS.items():
        local = [o for o in current.values() if o["loc"] == loc]
        es = [e for (s, _), v in events.items() if s == loc for e in v]
        coverage.append({"station": name, "location_id": loc,
                         "historical_public_order_observations": stations_seen[loc],
                         "public_ranges_seen": sorted(ranges_seen[loc]),
                         "latest_public_anchored_orders": len(local),
                         "distinct_types_with_reductions": sum(s == loc for s, _ in events),
                         "reduction_events": len(es), "inferred_quantity": sum(e["qty"] for e in es),
                         "actual_full_book_coverage": "UNKNOWN"})
    latest_jita = min((o["at"] for o in jita.values() if o["at"]), default=None)
    return {"status": "M0_PUBLIC_RESEARCH" if valid else "NO_VALID_SNAPSHOTS",
            "scope": "PUBLIC_SNAPSHOTS_ONLY; ranged order trade location and full competition unverified",
            "requested_runs": last, "found_runs": len(folders), "valid_runs": len(valid),
            "duplicate_runs": len(duplicate), "skipped_runs": skipped,
            "first_run": first, "latest_run": latest,
            "latest_jita_source_at": latest_jita.isoformat() if latest_jita else None,
            "jita_source_age_hours": round((datetime.now(timezone.utc)-latest_jita).total_seconds()/3600, 2) if latest_jita else None,
            "latest_jita_buy_count": len(jita),
            "latest_target_missing_source_timestamps": sum(o["at"] is None for o in current.values()),
            "latest_jita_missing_source_timestamps": sum(o["at"] is None for o in jita.values()),
            "station_coverage": coverage,
            "positive_gross_candidates": len(ranked), "candidates": ranked[:top],
            "safe_to_place_orders_from_this_report": False}

def self_test():
    from datetime import timedelta
    t = datetime(2026, 12, 5, tzinfo=timezone.utc)
    base = dict(id=1, typ=2, loc=3, price=10., rem=100, total=100,
                issued="2026-12-04T00:00:00Z", duration=30, range="region",
                minimum=1, region=4, at=t)
    new = dict(base, rem=70, at=t+timedelta(hours=1))
    assert reduction(base, new) == 30
    assert reduction(base, dict(new, price=11.)) == 0
    assert reduction(base, dict(new, at=t)) == 0
    assert reduction(base, dict(new, at=t+timedelta(hours=4))) == 0
    assert reduction(base, dict(new, rem=100)) == 0
    assert reduction(base, dict(new, issued="different")) == 0
    assert median_price([{"qty": 2, "price": 10.}, {"qty": 5, "price": 20.}]) == 20.
    assert jita_exit([dict(base, price=20., rem=2), dict(base, price=10., rem=4)], 5) == (5, 70.)
    assert jita_exit([dict(base, price=20., rem=2, minimum=2)], 1) == (0, 0.)
    from tempfile import TemporaryDirectory
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        loc = next(iter(STATIONS))
        for i, remaining in enumerate((100, 70)):
            folder = root / "runs" / f"20261205T0{i}2301Z-test"
            path = folder / "source" / "market_orders.csv.bz2"
            path.parent.mkdir(parents=True)
            row = dict(order_id=1, type_id=2, location_id=loc,
                       is_buy_order="True", price=10, volume_remain=remaining,
                       volume_total=100, issued="2026-12-04T00:00:00Z",
                       duration=30, range="region", min_volume=1,
                       http_last_modified=(t+timedelta(hours=i)).isoformat(),
                       region_id=4)
            with bz2.open(path, "wt", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=sorted(REQUIRED))
                writer.writeheader()
                writer.writerow(row)
                writer.writerow(dict(row, order_id=2, location_id=JITA,
                                     price=20, volume_remain=100, region_id=10000002))
            manifest = {"status":"SHADOW_RECORDED", "source_input_integrity":"ALL_PARSED",
                        "source_market_orders":2,
                        "snapshot_hashes":{"market_orders":{"bytes":path.stat().st_size,
                                                            "sha256":digest(path)}}}
            (folder/"manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        result = audit(root, 2, 20)
        assert result["valid_runs"] == 2
        assert result["candidates"][0]["inferred_quantity"] == 30
        assert result["candidates"][0]["gross_spread_isk"] == 300
        assert not result["safe_to_place_orders_from_this_report"]
        bad = json.loads((folder/"manifest.json").read_text(encoding="utf-8"))
        bad["snapshot_hashes"]["market_orders"]["sha256"] = "0"*64
        (folder/"manifest.json").write_text(json.dumps(bad), encoding="utf-8")
        rejected = audit(root, 2, 20)
        assert rejected["valid_runs"] == 1
        assert rejected["skipped_runs"][0]["reason"] == "public snapshot SHA256 mismatch"
        assert rejected["positive_gross_candidates"] == 0
    print("M0_SELF_TEST_OK (9 unit + 7 manifest integration checks; synthetic only)")

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, default=Path.home()/"EVE-V4-Data")
    p.add_argument("--last", type=int, default=72)
    p.add_argument("--top", type=int, default=20)
    p.add_argument("--self-test", action="store_true")
    args = p.parse_args()
    if args.self_test:
        self_test()
        return
    if not 1 <= args.last <= 500 or not 1 <= args.top <= 200:
        p.error("invalid bounds")
    print(json.dumps(audit(args.root, args.last, args.top), ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
