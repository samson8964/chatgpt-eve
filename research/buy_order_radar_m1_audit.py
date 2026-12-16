"""Audit the independent seven-day pilot from read-only SQLite and local logs."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import csv
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3

from buy_order_radar_m1_capture import STATIONS


CHINA = timezone(timedelta(hours=8))
HOUR = timedelta(hours=1)
START = datetime(2026, 12, 5, 21, 40, tzinfo=CHINA)
END = START + timedelta(days=7)
RANGES = {"station", "solarsystem", "region", "1", "2", "3", "4", "5", "10", "20", "30", "40"}
EVENT_FIELDS = ("scope", "lane", "type_id", "order_id", "before", "after", "start_slot", "end_slot",
                "quantity", "price", "issued", "duration", "range", "minimum", "total",
                "remaining_before", "remaining_after")


def time(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def slot_at(observed):
    return START + (observed - START) // HOUR * HOUR


def read_json(path):
    data = path.read_bytes()
    return json.loads(data.decode("utf-16") if data.startswith((b"\xff\xfe", b"\xfe\xff"))
                      else data.decode("utf-8-sig"))


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, default=str) + "\n", encoding="utf-8")


def write_csv(path, fields, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def sha_file(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def read_only(path):
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)


def load_book(db, capture, health):
    books = defaultdict(dict)
    for lane, *row in db.execute(
        """SELECT lane,order_id,type_id,price,remaining,total,issued,duration,buy_range,min_volume
           FROM buy_orders WHERE capture_id=? ORDER BY lane,order_id""", (capture,)
    ):
        books[lane][row[0]] = row
    for lane in STATIONS:
        reported = health[lane]
        rows = list(books[lane].values())
        if reported["status"] != "COMPLETE":
            if rows:
                raise ValueError(f"{capture} {lane} failed lane has persisted orders")
            continue
        digest = hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()
        if (digest != reported["buy_book_sha256"] or len(rows) != reported["buy_order_count"]
                or len({r[1] for r in rows}) != reported["buy_type_count"]
                or sum(r[7] == "station" for r in rows) != reported["station_range_buy_count"]
                or reported["location_id"] != STATIONS[lane]
                or any(r[7] not in RANGES for r in rows)):
            raise ValueError(f"{capture} {lane} buy book metadata mismatch")
    if set(books) != set(STATIONS):
        raise ValueError(f"{capture} unexpected lane")
    return books


def compare(before, after, lower, upper, audit, excluded_lanes=()):
    for lane in STATIONS:
        if lane in excluded_lanes:
            continue
        first, second = before[lane], after[lane]
        count = audit[lane]
        count["added"] += len(second.keys() - first.keys())
        for order_id, row in first.items():
            _, type_id, price, remaining, total, issued, duration, order_range, minimum = row
            other = second.get(order_id)
            expiry = time(issued) + timedelta(days=duration)
            if other is None:
                count["disappeared"] += 1
                if expiry <= upper["finished"]:
                    count["disappeared_at_or_after_indicated_expiry"] += 1
                continue
            if row[1:3] != other[1:3] or row[4:] != other[4:]:
                count["terms_changed"] += 1
                count["price_changed"] += price != other[2]
                count["terms_changed_with_decrease"] += remaining > other[3]
                continue
            if remaining <= other[3]:
                count["remaining_increased"] += remaining < other[3]
                continue
            if not time(issued) <= lower["finished"] or expiry <= upper["finished"]:
                count["decrease_outside_validity"] += 1
                continue
            scope = "station" if order_range == "station" else "cross_range_unknown_fill_location"
            yield dict(zip(EVENT_FIELDS, (scope, lane, type_id, order_id, lower["id"], upper["id"],
                                           lower["slot"], upper["slot"], remaining - other[3], price,
                                           issued, duration, order_range, minimum, total, remaining, other[3])))


def weighted_price(events, percentile):
    target = sum(row["quantity"] for row in events) * percentile
    cumulative = 0
    for row in sorted(events, key=lambda row: row["price"]):
        cumulative += row["quantity"]
        if cumulative >= target:
            return row["price"]
    return None


def grouped_products(events, observed, latest, competition, price_edits):
    by_key = defaultdict(list)
    for event in events:
        by_key[event["lane"], event["type_id"], event["scope"]].append(event)
    for lane, type_id in sorted(observed):
        bids = latest.get((lane, type_id), [])
        station_bids = [row for row in bids if row[7] == "station"]
        for scope in ("station", "cross_range_unknown_fill_location"):
            group = by_key[lane, type_id, scope]
            median = weighted_price(group, .50)
            counts = competition[lane, type_id]
            yield {
                "lane": lane, "type_id": type_id, "scope": scope,
                "inferred_units": sum(row["quantity"] for row in group), "decrease_events": len(group),
                "distinct_orders": len({row["order_id"] for row in group}),
                "active_hours_cst": len({row["end_slot"] for row in group}),
                "active_days_cst": len({row["end_slot"].date() for row in group}),
                "last_seen_decrease_cst": max((row["end_slot"] for row in group), default=None),
                "price_min": min((row["price"] for row in group), default=None),
                "price_p25_weighted": weighted_price(group, .25), "price_p50_weighted": median,
                "price_p75_weighted": weighted_price(group, .75),
                "price_max": max((row["price"] for row in group), default=None),
                "last_pilot_anchor_buy_orders": len(bids),
                "last_pilot_station_only_orders": len(station_bids),
                "last_pilot_anchor_best_bid": max((row[2] for row in bids), default=None),
                "last_pilot_anchor_units_at_or_above_p50": (
                    sum(row[3] for row in bids if row[2] >= median) if median is not None else None),
                "complete_book_hours_with_anchors": counts["book_hours"],
                "mean_anchors_when_present": counts["anchor_orders"] / counts["book_hours"],
                "adjacent_price_edits": price_edits[lane, type_id],
            }


def read_logs(root):
    slots, receipts, stderrs = defaultdict(list), {}, {}
    for path in sorted(root.glob("*.log")):
        observed = datetime.strptime(path.stem, "%Y%m%d-%H%M%S").replace(tzinfo=CHINA)
        slots[slot_at(observed)].append(path.read_text(encoding="utf-8-sig").strip())
    for path in sorted(root.glob("*.json")):
        observed = datetime.strptime(path.stem, "%Y%m%d-%H%M%S").replace(tzinfo=CHINA)
        slot = slot_at(observed)
        if slot in receipts:
            raise ValueError(f"duplicate JSON receipts in {slot}")
        try:
            receipts[slot] = read_json(path)
        except (ValueError, UnicodeError):
            receipts[slot] = {}
        stderrs[slot] = path.with_suffix(".json.stderr")
    return slots, receipts, stderrs


def audit_v4(root):
    results, mail, slots = {}, {}, defaultdict(list)
    marker = re.compile(r"^(RESULT|REVIEW_MAIL)\s+(\{.*\})$")
    with (root / "logs" / "shadow-task.log").open(encoding="utf-8-sig", errors="replace") as file:
        for line in file:
            match = marker.match(line.strip())
            if not match:
                continue
            row = json.loads(match[2])
            name = row.get("run_folder_name")
            if not name:
                continue
            if match[1] == "RESULT":
                results[name] = row
            else:
                mail[name] = row
    for name, row in results.items():
        observed = datetime.strptime(name.split("-")[0], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
        if START <= observed < END:
            local = observed.astimezone(CHINA)
            slot = local.replace(minute=23, second=0, microsecond=0)
            if local < slot:
                slot -= HOUR
            slots[slot].append((name, row))
    complete = partial = complete_slots = 0
    lane_status = defaultdict(Counter)
    v4_rows = []
    for offset in range(168):
        expected = START + timedelta(minutes=43) + offset * HOUR
        runs = slots.get(expected, [])
        complete_slots += any(all((row.get("structure_status") or {}).get(lane) == "COMPLETE"
                                  for lane in STATIONS) for _, row in runs)
        for name, row in runs:
            states = row.get("structure_status") or {}
            for lane in STATIONS:
                lane_status[lane][states.get(lane, "UNRECORDED")] += 1
            is_complete = all(states.get(lane) == "COMPLETE" for lane in STATIONS)
            complete += is_complete
            partial += not is_complete
            v4_rows.append({"slot_cst":expected, "run":name, "status":row.get("status"),
                            "coverage_gate":row.get("coverage_gate"), "complete":is_complete,
                            "mail_status":mail.get(name, {}).get("status"),
                            **{lane:states.get(lane) for lane in STATIONS}})
        if not runs:
            v4_rows.append({"slot_cst":expected,"status":"NO_RESULT_LOG"})
    latest_path = max((root / "runs").glob("*/manifest.json"))
    latest = read_json(latest_path)
    evidence = {"complete_results":complete,"complete_slots":complete_slots,
                "other_results":partial,"slots_without_result":168 - len(slots),
                "extra_results":sum(map(len, slots.values())) - len(slots), "lane_status":lane_status,
                "mail_statuses":Counter(row.get("mail_status") for row in v4_rows if row.get("run")),
                "latest_manifest":latest_path.parent.name, "latest_status":latest["status"],
                "latest_lane_status":{k:v["status"] for k,v in latest["structure_health"].items()},
                "latest_audit_ok":latest["shadow_audit"]["ok"],
                "latest_mail":mail.get(latest_path.parent.name, {}).get("status")}
    return evidence, v4_rows


def run(pilot, v4, out):
    db_path = pilot / "buy-radar.sqlite3"
    logs, receipts, stderrs = read_logs(pilot / "pilot" / "logs")
    captures, hashes, counts = {}, Counter(), Counter()
    compare_audit, competitions = defaultdict(Counter), defaultdict(Counter)
    seen, price_edits, events, latest = set(), Counter(), [], defaultdict(list)
    seen_hashes, last_hashes, replays = defaultdict(set), {}, Counter()
    rounds, pair_rows, baselines = [], [], []
    previous = previous_book = None
    previous_replays = set()
    out.mkdir(parents=True, exist_ok=True)
    with closing(read_only(db_path)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchone():
            raise ValueError("SQLite quick/foreign-key check failed")
        for identity, start, finish, health, source_basis in db.execute(
            "SELECT * FROM captures ORDER BY started_utc"
        ):
            started, finished = time(start), time(finish)
            item = dict(id=identity, started=started, finished=finished, slot=slot_at(started),
                        health=json.loads(health), source_time_basis=source_basis)
            if not START <= started < END:
                baselines.append(item)
                continue
            if item["slot"] in captures:
                raise ValueError(f"duplicate planned slot {item['slot']}")
            captures[item["slot"]] = item
        for base in baselines:
            base_book = load_book(db, base["id"], base["health"])
            base["rows"] = sum(map(len, base_book.values()))
        for offset in range(168):
            slot = START + HOUR * offset
            item = captures.get(slot)
            receipt = receipts.get(slot)
            note = "|".join(logs.get(slot, []))
            stderr = stderrs.get(slot)
            runtime_errors = []
            if stderr and receipt and receipt.get("status") != "M1_BASELINE_CAPTURED":
                for line in stderr.read_text(encoding="utf-8-sig", errors="replace").splitlines():
                    if re.search(r"\bFAIL\w*|\bERROR\b|HTTPError|Timeout|AUTH", line, re.I):
                        runtime_errors.append(line[:240])
            complete_lanes = set()
            lane_failures = {}
            replay_lanes = set()
            if item:
                complete_lanes = {lane for lane, status in item["health"].items()
                                  if status["status"] == "COMPLETE"}
                lane_failures = {lane:status["reason"] for lane,status in item["health"].items()
                                 if status["status"] != "COMPLETE"}
                if not receipt or receipt.get("capture_id") != item["id"]:
                    raise ValueError(f"database and JSON receipts disagree for {slot}")
                book = load_book(db, item["id"], item["health"])
                if sum(map(len, book.values())) != receipt["persisted_buy_orders"]:
                    raise ValueError(f"database and JSON counts disagree for {slot}")
                for lane, lane_book in book.items():
                    if lane in complete_lanes:
                        digest = item["health"][lane]["buy_book_sha256"]
                        if digest in seen_hashes[lane] and digest != last_hashes.get(lane):
                            replay_lanes.add(lane)
                            replays[lane] += 1
                        seen_hashes[lane].add(digest)
                        last_hashes[lane] = digest
                    groups = Counter(row[1] for row in lane_book.values())
                    seen.update((lane, type_id) for type_id in groups)
                    for type_id, n in groups.items():
                        competitions[lane, type_id].update(book_hours=1, anchor_orders=n)
                status = "COMPLETE_6" if len(complete_lanes) == len(STATIONS) else "PARTIAL"
                counts["observations"] += sum(map(len, book.values()))
            else:
                lane_failures = {lane:status.get("reason") for lane,status in
                                 (receipt or {}).get("station_health", {}).items()}
                status = ("SKIPPED" if note.startswith("SKIP_") else
                          "NO_COMPLETE_BOOK" if receipt or note else "NO_LOG_OR_CAPTURE")
            counts[status] += 1
            counts["complete_station_slots"] += len(complete_lanes)
            counts["hashed_station_books"] += len(complete_lanes)
            rounds.append({"slot_cst":slot,"status":status,"capture_id":item["id"] if item else None,
                           "complete_stations":len(complete_lanes), "note":note,
                           "receipt_status":(receipt or {}).get("status"),
                           "failures":json.dumps(lane_failures), "stderr_evidence":" | ".join(runtime_errors)})
            if status != "COMPLETE_6":
                previous = previous_book = None
                continue
            if previous:
                lane_duplicates = [
                    lane for lane in STATIONS if item["health"][lane]["buy_book_sha256"]
                    == previous["health"][lane]["buy_book_sha256"]
                ]
                counts["adjacent_complete_round_pairs"] += 1
                for lane in lane_duplicates:
                    hashes[lane] += 1
                excluded = previous_replays | replay_lanes | set(lane_duplicates)
                pair_rows.append({"before":previous["slot"], "after":slot,
                                  "identical_lanes":"|".join(lane_duplicates),
                                  "replay_boundaries":"|".join(sorted(previous_replays | replay_lanes))})
                events.extend(compare(previous_book, book, previous, item, compare_audit, excluded))
                for lane in STATIONS:
                    if lane in excluded:
                        continue
                    for oid, row in previous_book[lane].items():
                        other = book[lane].get(oid)
                        if other and other[1] == row[1] and other[2] != row[2]:
                            price_edits[lane, row[1]] += 1
            previous, previous_book = item, book
            previous_replays = replay_lanes
            last_full, last_full_book = item, book
    for lane, lane_book in last_full_book.items():
        for row in lane_book.values():
            latest[lane, row[1]].append(row)
    products = list(grouped_products(events, seen, latest, competitions, price_edits))
    v4_evidence, v4_rows = audit_v4(v4)
    with closing(read_only(db_path)) as db:
        db_facts = {key: db.execute("PRAGMA " + key).fetchone()[0]
                    for key in ("page_count", "page_size", "freelist_count")}
    summary = {
        "window_cst":[START,END], "scheduled_rounds":168,"sqlite_quick_check":"ok",
        "database_bytes":db_path.stat().st_size, "database_sha256":sha_file(db_path),
        "sqlite_storage":db_facts, "baselines":[{k:v for k,v in i.items() if k!="health"} for i in baselines],
        "counts":counts,"last_full_cst":last_full["slot"],"identical_adjacent_lane_books":hashes,
        "nonconsecutive_hash_replays":replays,
        "source_time_basis":last_full["source_time_basis"], "exclusions":compare_audit,
        "station":{lane:{scope:{
            "units":sum(row["inferred_units"] for row in products if row["lane"] == lane and row["scope"] == scope),
            "events":sum(row["decrease_events"] for row in products if row["lane"] == lane and row["scope"] == scope),
            "types_with_decrease":sum(row["decrease_events"] > 0 for row in products
                                      if row["lane"] == lane and row["scope"] == scope),
        } for scope in ("station","cross_range_unknown_fill_location")} for lane in STATIONS},
        "station_complete_slots":{lane:sum(item["health"][lane]["status"] == "COMPLETE"
                                           for item in captures.values()) for lane in STATIONS},
        "products":len(products)//2, "v4":v4_evidence,
    }
    write_csv(out / "m1-rounds.csv", rounds[0].keys(), rounds)
    write_csv(out / "m1-complete-pairs.csv", pair_rows[0].keys(), pair_rows)
    write_csv(out / "m1-order-decreases.csv", EVENT_FIELDS, events)
    write_csv(out / "m1-products.csv", products[0].keys(), products)
    write_csv(out / "m1-v4-runs.csv",
              ("slot_cst", "run", "status", "coverage_gate", "complete", "mail_status", *STATIONS), v4_rows)
    write_json(out / "m1-summary.json", summary)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pilot", type=Path, required=True)
    parser.add_argument("--v4-data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(run(args.pilot, args.v4_data, args.out), default=str))
