"""M1 first private buy-book capture. Separate SQLite; no V4 changes or mail."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import closing
from collections import Counter
from datetime import datetime, timezone

STATIONS = {"banestar":1050474463169,"cj":1049588174021,"o4t":1040804972352,
            "r_arkn":1048663825563,"ualx":1046664001931,"hy_rwo":1049633275448}

def now():
    return datetime.now(timezone.utc).isoformat()

def normalize(rows, health):
    """Reject a lane if any row is malformed, duplicate or count mismatch."""
    books, summary = {}, {}
    for lane, loc in STATIONS.items():
        h = health.get(lane, {})
        if h.get("status") != "COMPLETE":
            summary[lane] = {"status":"FAILED", "reason":h.get("reason","NOT_COLLECTED")}
            continue
        local = [r for r in rows if isinstance(r,dict) and r.get("location_id") == loc]
        if len(local) != h.get("orders"):
            summary[lane] = {"status":"FAILED","reason":"LOCATION_OR_COUNT_MISMATCH"}
            continue
        ids, buys = set(), []
        try:
            for r in local:
                oid, typ = int(r["order_id"]), int(r["type_id"])
                price, remain, total = float(r["price"]), int(r["volume_remain"]), int(r["volume_total"])
                minimum, duration = int(r["min_volume"]), int(r["duration"])
                issued, rng = r["issued"], r["range"]
                if (oid in ids or oid <= 0 or typ <= 0 or type(r["is_buy_order"]) is not bool
                    or not math.isfinite(price) or price <= 0 or not 0 <= remain <= total
                    or minimum < 1 or duration <= 0 or not isinstance(rng,str)
                    or not isinstance(issued,str) or not issued):
                    raise ValueError("INVALID_ORDER")
                ids.add(oid)
                if r["is_buy_order"] and remain:
                    buys.append((oid,typ,price,remain,total,issued,duration,rng,minimum))
        except (ValueError, TypeError, KeyError, OverflowError):
            summary[lane] = {"status":"FAILED","reason":"INVALID_OR_DUPLICATE_ORDER"}
            continue
        buys.sort()
        books[lane] = buys
        summary[lane] = {"status":"COMPLETE","location_id":loc,"all_order_count":len(local),
                         "buy_order_count":len(buys),"station_range_buy_count":sum(b[7]=="station" for b in buys),
                         "buy_type_count":len({b[1] for b in buys}),
                         "buy_book_sha256":hashlib.sha256(json.dumps(buys,separators=(",",":")).encode()).hexdigest()}
    return books, summary

def persist(db, capture, started, finished, books, summary):
    db.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("PRAGMA foreign_keys=ON")
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS captures (
          capture_id TEXT PRIMARY KEY, started_utc TEXT NOT NULL, finished_utc TEXT NOT NULL,
          health_json TEXT NOT NULL, source_time_basis TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS buy_orders (
          capture_id TEXT NOT NULL, lane TEXT NOT NULL, order_id INTEGER NOT NULL,
          type_id INTEGER NOT NULL, price REAL NOT NULL, remaining INTEGER NOT NULL,
          total INTEGER NOT NULL, issued TEXT NOT NULL, duration INTEGER NOT NULL,
          buy_range TEXT NOT NULL, min_volume INTEGER NOT NULL,
          PRIMARY KEY(capture_id,lane,order_id),
          FOREIGN KEY(capture_id) REFERENCES captures(capture_id));
        CREATE INDEX IF NOT EXISTS idx_buy_radar_type ON buy_orders(capture_id,lane,type_id);
        """)
        conn.execute("INSERT INTO captures VALUES (?,?,?,?,?)",
                     (capture,started,finished,json.dumps(summary),"OBSERVED_WINDOW_ONLY_NOT_ESI_CACHE_TIMESTAMP"))
        for lane, book in books.items():
            conn.executemany("INSERT INTO buy_orders VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                             ((capture,lane,*row) for row in book))
        count = conn.execute("SELECT count(*) FROM buy_orders WHERE capture_id=?",(capture,)).fetchone()[0]
        if count != sum(len(b) for b in books.values()):
            raise RuntimeError("PERSIST_COUNT_MISMATCH")
    return count

def candidate_checks(path, books):
    if not path.is_file():
        return [], "M0_REPORT_NOT_FOUND"
    try:
        raw=path.read_bytes()
        s=raw.decode("utf-16") if raw.startswith((b"\xff\xfe",b"\xfe\xff")) else raw.decode("utf-8-sig")
        report=json.loads(s)
        if report.get("status")!="M0_PUBLIC_RESEARCH":
            return [], "M0_REPORT_NOT_VALID"
        result=[]
        for c in report.get("candidates",[]):
            loc,typ=int(c["location_id"]),int(c["type_id"])
            lane=next((k for k,v in STATIONS.items() if v==loc),None)
            if lane not in books:
                result.append({"location_id":loc,"type_id":typ,"status":"PRIVATE_BOOK_UNAVAILABLE"})
                continue
            orders=[r for r in books[lane] if r[1]==typ]
            best=max((r[2] for r in orders),default=None)
            result.append({"location_id":loc,"type_id":typ,
                           "anchored_buy_count":len(orders),
                           "station_only_buy_count":sum(r[7]=="station" for r in orders),
                           "anchored_max_bid":best,
                           "quantity_at_best_bid":sum(r[3] for r in orders if r[2]==best),
                           "historical_gross_roi_pct":c.get("gross_roi_pct"),
                           "historical_gross_spread_isk":c.get("gross_spread_isk"),
                           "status":"ANCHORED_BOOK_ONLY_CROSS_RANGE_UNVERIFIED"})
        return result,"CHECKED_M0_EXPORTED_SUBSET"
    except (OSError,UnicodeError,ValueError,TypeError,KeyError):
        return [],"M0_REPORT_PARSE_FAILED"

def collect(args):
    # Imported only on the user's Windows host with the existing approved V4 installation.
    sys.path.insert(0,str(args.repo.resolve()))
    from v4.local_bridge_auth import get_bridge_key, valid_bridge_key
    from v4.local_run import exclusive_lock
    from v4.structure_registry import STRUCTURES
    from v4.deep_scan import WORKER, request
    from v4.structure_transport import all_structure_orders
    if {k:v[0] for k,v in STRUCTURES.items()} != STATIONS:
        raise RuntimeError("ACTIVE_SIX_STATION_REGISTRY_MISMATCH")
    key=get_bridge_key()
    if not valid_bridge_key(key):
        raise RuntimeError("EXISTING_BRIDGE_KEY_UNAVAILABLE")
    started=now()
    # Existing V4 lock prevents an overlapping full scan. Parent kills this
    # child at the user-supplied idle-window bound if needed.
    with exclusive_lock(args.v4_root/"v4-local-shadow.lock"):
        rows, health=all_structure_orders(key,structures=STRUCTURES,worker=WORKER,fetch=request,
                  progress=lambda line: print(line,file=sys.stderr,flush=True))
        books, summary=normalize(rows,health)
        finished=now()
        if not books:
            print(json.dumps({"status":"NO_COMPLETE_PRIVATE_BOOKS","station_health":summary},ensure_ascii=False,indent=2))
            return 2
        capture=uuid.uuid4().hex
        count=persist(args.root/"buy-radar.sqlite3",capture,started,finished,books,summary)
        checks,check_status=candidate_checks(args.m0,books)
        print(json.dumps({"status":"M1_BASELINE_CAPTURED" if len(books)==6 else "M1_PARTIAL_CAPTURE",
          "capture_id":capture,"started_utc":started,"finished_utc":finished,
          "complete_stations":len(books),"persisted_buy_orders":count,
          "source_time_basis":"OBSERVED_WINDOW_ONLY_NOT_ESI_CACHE_TIMESTAMP",
          "station_health":summary,"candidate_check_status":check_status,"candidate_checks":checks,
          "full_cross_range_competition_verified":False,"safe_to_place_orders":False,
          "v4_modified":False,"mail_sent":False},ensure_ascii=False,indent=2))
        return 0 if len(books)==6 else 2

def self_test():
    from tempfile import TemporaryDirectory
    lane,loc=next(iter(STATIONS.items()))
    row=dict(location_id=loc,order_id=1,type_id=2,price=10.,volume_remain=3,volume_total=4,
             issued="2026-12-05T00:00:00Z",duration=30,range="station",min_volume=1,is_buy_order=True)
    h={lane:{"status":"COMPLETE","orders":2}}
    books,s=normalize([row,dict(row,order_id=2,is_buy_order=False)],h)
    assert len(books[lane])==1
    assert s[lane]["station_range_buy_count"]==1
    assert len(books)==1 and s["cj"]["status"]=="FAILED"
    assert normalize([row,row],h)[1][lane]["status"]=="FAILED"
    assert normalize([row],h)[1][lane]["reason"]=="LOCATION_OR_COUNT_MISMATCH"
    with TemporaryDirectory() as tmp:
        p=Path(tmp)
        assert persist(p/"test.sqlite3","test",now(),now(),books,s)==1
        with closing(sqlite3.connect(p/"test.sqlite3")) as c:
            assert c.execute("SELECT remaining FROM buy_orders").fetchone()==(3,)
        (p/"m0.json").write_text(json.dumps({"status":"M0_PUBLIC_RESEARCH",
            "candidates":[{"location_id":loc,"type_id":2}]}),encoding="utf-8")
        checks,status=candidate_checks(p/"m0.json",books)
        assert checks[0]["anchored_buy_count"]==1 and checks[0]["anchored_max_bid"]==10.
        # Windows rejects unlink if either connection is still open.
        (p/"test.sqlite3").unlink()
        assert not (p/"test.sqlite3").exists()
    print("M1_SELF_TEST_OK (9 synthetic checks, including database handle cleanup)")

def main():
    p=argparse.ArgumentParser(description=__doc__)
    mode=p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--self-test",action="store_true")
    mode.add_argument("--capture",action="store_true")
    mode.add_argument("--child",action="store_true",help=argparse.SUPPRESS)
    p.add_argument("--repo",type=Path,default=Path.home()/"EVE-V4-Code")
    p.add_argument("--v4-root",type=Path,default=Path.home()/"EVE-V4-Data")
    p.add_argument("--root",type=Path,default=Path("D:/EVE-BuyRadar-Data") if os.name=="nt" else Path.home()/"EVE-BuyRadar-Data")
    p.add_argument("--m0",type=Path,default=None)
    p.add_argument("--max-minutes",type=int,default=10)
    args=p.parse_args()
    if args.m0 is None:
        args.m0=args.root/"eve-buy-order-m0.json"
    if args.self_test:
        self_test()
        return 0
    if not 1<=args.max_minutes<=40:
        p.error("max-minutes must be 1..40")
    if args.root.resolve()==args.v4_root.resolve() or args.v4_root.resolve() in args.root.resolve().parents or args.repo.resolve() in (args.root.resolve(),*args.root.resolve().parents):
        p.error("independent data directory required")
    if args.child:
        try:
            return collect(args)
        except Exception as e:
            # Only safe exception class and fixed status; never log secrets.
            print(json.dumps({"status":"M1_CAPTURE_FAILED","exception_class":type(e).__name__}))
            return 2
    cmd=[sys.executable,"-X","utf8",str(Path(__file__).resolve()),"--child",
         "--repo",str(args.repo),"--v4-root",str(args.v4_root),"--root",str(args.root),
         "--m0",str(args.m0),"--max-minutes",str(args.max_minutes)]
    try:
        return subprocess.run(cmd,timeout=args.max_minutes*60,check=False).returncode
    except subprocess.TimeoutExpired:
        print(json.dumps({"status":"M1_IDLE_WINDOW_TIMEOUT","safe_to_place_orders":False}))
        return 2

if __name__=="__main__":
    sys.exit(main())
