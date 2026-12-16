"""Read-only research model for supply, competition, ISK and capital turnover."""

import argparse
import bz2
from collections import Counter, defaultdict, deque
from contextlib import closing
import csv
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal, ROUND_DOWN
import gzip
import json
import math
from pathlib import Path
import zipfile

from buy_order_radar_m1_audit import (
    CHINA, END, RANGES, START, STATIONS, load_book, read_json, read_only,
    sha_file, time, weighted_price, write_csv, write_json,
)


JITA = 60003760
JITA_SYSTEM = 30000142
GLOBAL_PLEX_REGION = 19000001
PLEX_TYPE = 44992
SYSTEM_NAMES = {"banestar":"74L2-U", "cj":"C-J6MT", "o4t":"O4T-Z5",
                "r_arkn":"R-ARKN", "ualx":"UALX-3", "hy_rwo":"HY-RWO"}
FRESH = timedelta(hours=2)


@dataclass(frozen=True)
class Bid:
    order_id: int
    location: int
    system: int
    region: int
    type_id: int
    price: float
    units: int
    minimum: int
    buy_range: str
    issued: str


@dataclass(frozen=True)
class Policy:
    sales_tax: float = .075
    broker: float = .03
    relist_reserve: float = .01
    haul_fixed: float = 10_000_000
    haul_per_m3: float = 500
    collateral: float = 0
    capital_limit: float = 500_000_000
    cargo_limit: float = 60_000
    transit_days: float = 2
    net_floor: float = 20_000_000
    roi_floor: float = .30


def static_map(path):
    with zipfile.ZipFile(path) as archive:
        with archive.open("types.jsonl") as file:
            names = {str(row["_key"]):row.get("name", {}) for row in map(json.loads, file)}
        with archive.open("mapSolarSystems.jsonl") as file:
            systems = {row["_key"]:row for row in map(json.loads, file)}
        graph = defaultdict(set)
        with archive.open("mapStargates.jsonl") as file:
            for row in map(json.loads, file):
                a, b = row["solarSystemID"], row["destination"]["solarSystemID"]
                graph[a].add(b)
                graph[b].add(a)
    name_ids = {row["name"]["en"]:key for key,row in systems.items()}
    places = {lane:(name_ids[name], systems[name_ids[name]]["regionID"])
              for lane,name in SYSTEM_NAMES.items()}
    return places, graph, names


def distances(graph, origin):
    known, queue = {origin:0}, deque([origin])
    while queue:
        place = queue.popleft()
        if known[place] == 40:
            continue
        for other in graph.get(place, ()):
            if other not in known:
                known[other] = known[place] + 1
                queue.append(other)
    return known


def covers(bid, location, system, region, jumps):
    if bid.location == location:
        return True
    if not bid.region:
        return None if bid.buy_range != "station" else False
    if bid.region != region or bid.buy_range == "station":
        return False
    if bid.buy_range == "region":
        return True
    if not bid.system:
        return None
    if bid.buy_range == "solarsystem":
        return bid.system == system
    if bid.buy_range not in RANGES:
        return None
    return jumps.get(bid.system, 41) <= int(bid.buy_range)


def ordered(bids):
    return sorted(bids, key=lambda bid: (-bid.price, time(bid.issued), bid.order_id))


def book_input(run, wanted, places, decision=None):
    manifest = read_json(run / "manifest.json")
    asof = time(manifest["finished_at"])
    if decision:
        asof = max(asof, decision)
    path = run / "source" / "market_orders.csv.bz2"
    integrity = manifest["snapshot_hashes"]["market_orders"]
    if path.stat().st_size != integrity["bytes"] or sha_file(path) != integrity["sha256"]:
        raise ValueError("V4 public archive does not match manifest")
    public, jita, anchor_systems = defaultdict(dict), {}, defaultdict(set)
    region_times, jita_times = defaultdict(set), set()
    regional_stale, stats = Counter(), Counter()
    market_regions = {region for _, region in places.values()}
    with bz2.open(path, "rt", encoding="utf-8-sig", newline="") as file:
        for row in csv.DictReader(file):
            stats["archive_rows"] += 1
            loc = int(row["location_id"] or 0)
            region, system = int(row["region_id"] or 0), int(row["system_id"] or 0)
            if region == GLOBAL_PLEX_REGION or int(row["type_id"]) == PLEX_TYPE:
                stats["global_plex_rows_excluded"] += 1
                continue
            if loc in STATIONS.values() and region and system:
                anchor_systems[loc].add((system, region))
            at_jita = loc == JITA
            if not at_jita and region and region not in market_regions:
                continue
            if row["is_buy_order"].lower() not in {"true", "1"}:
                continue
            typ = int(row["type_id"])
            units = int(row["volume_remain"])
            if units <= 0:
                continue
            stamp = row.get("http_last_modified")
            is_fresh = stamp and timedelta(0) <= asof - time(stamp) <= FRESH
            if at_jita:
                stats["jita_positive_buy_orders"] += 1
                if stamp:
                    jita_times.add(stamp)
                stats["jita_stale_or_undated"] += not is_fresh
            else:
                stats["regional_positive_buy_orders"] += 1
                stats["regional_unknown_system"] += not system
                stats["regional_unknown_region"] += not region
                if stamp:
                    region_times[region].add(stamp)
                regional_stale[region] += not is_fresh
            if typ not in wanted or not is_fresh:
                continue
            bid = Bid(int(row["order_id"]), loc, system, region, typ, float(row["price"]),
                      units, int(row["min_volume"]), row["range"], row["issued"])
            if not math.isfinite(bid.price) or bid.price <= 0 or bid.minimum < 1:
                raise ValueError("Malformed relevant public bid")
            bucket = jita if at_jita else public[region]
            if bid.order_id in bucket and bucket[bid.order_id] != bid:
                raise ValueError("Conflicting duplicate public order")
            bucket[bid.order_id] = bid
    for lane, place in places.items():
        actual = anchor_systems.get(STATIONS[lane])
        if actual and actual != {place}:
            raise ValueError(f"Archive and SDE station system differ for {lane}")
    books = defaultdict(list)
    for bid in jita.values():
        books[bid.type_id].append(bid)
    for typ, bids in books.items():
        books[typ] = ordered(bids)
    info = {"run":run.name, "asof_utc":asof,"sha256":integrity["sha256"],
            "jita_source_utc":sorted(jita_times), "regional_source_utc":{
                region:sorted(stamps) for region,stamps in region_times.items()},
            "regional_stale_or_undated":regional_stale, "counts":stats,
            "public_anchor_systems_confirmed":[lane for lane, loc in STATIONS.items() if loc in anchor_systems]}
    return books, public, info


def eligible_competition(book, public, places, graph, products, own_ids=()):
    private = {}
    results = defaultdict(list)
    for lane, lane_book in book.items():
        system, region = places[lane]
        for order_id, typ, price, units, _, issued, _, buy_range, minimum in lane_book.values():
            private[order_id] = Bid(order_id, STATIONS[lane], system, region, typ,
                                    price, units, minimum, buy_range, issued)
    merged = {bid.order_id:bid for book in public.values() for bid in book.values()}
    overlap = len(private.keys() & merged.keys())
    conflicts = sum(merged[key] != private[key] for key in merged.keys() & private.keys())
    merged.update(private)
    eligible_products = set(products)
    unknown, own = set(), Counter()
    for lane, (system, region) in places.items():
        jumps = distances(graph, system)
        for bid in merged.values():
            key = lane, bid.type_id
            if key not in eligible_products:
                continue
            state = covers(bid, STATIONS[lane], system, region, jumps)
            if state:
                if bid.order_id in own_ids:
                    own[key] += 1
                else:
                    results[key].append(bid)
            elif state is None:
                unknown.add(key)
    return results, unknown, {"public_private_duplicates":overlap,
                              "public_private_version_conflicts":conflicts}, own


def consume(bids, quantity, haircut=1.0):
    left, gross = quantity, 0.0
    for bid in bids:
        if left < bid.minimum or bid.units < bid.minimum:
            continue
        fill = min(left, bid.units)
        gross += fill * bid.price * haircut
        left -= fill
        if not left:
            break
    return quantity - left, gross


def legal_price(value, advance=False):
    price = Decimal(str(value))
    tick = Decimal(1).scaleb(max(-2, price.adjusted() - 3))
    rounded = (price / tick).to_integral_value(rounding=ROUND_DOWN) * tick
    return float(rounded + tick if advance else rounded)


def supply(rows, end, days):
    start = end - timedelta(days=days)
    daily = [0] * days
    selected = []
    for row in rows:
        if start <= row.get("start_slot", row["end_slot"]) and row["end_slot"] < end:
            daily[(row["end_slot"] - start).days] += row["quantity"]
            selected.append(row)
    repeat_days = sum(units > 0 for units in daily)
    daily_cap = sorted(daily, reverse=True)[1] if len(daily) >= 2 else 0
    weekly = min(math.floor(sum(daily) * 7 / days / 2), daily_cap * 7)
    return weekly, repeat_days, selected


def money(bids, offered, bought, price, volume, policy, haircut=1.0, relist=False):
    sold, gross = consume(bids, bought, haircut)
    fee = max(100.0, offered * price * policy.broker)
    repricing = max(100.0, offered * price * policy.relist_reserve) if relist else 0
    haul = policy.haul_fixed + bought * volume * policy.haul_per_m3 if bought else 0
    peak = offered * price + fee + repricing + haul + (policy.collateral if bought else 0)
    capital_days = ((offered * price + fee + repricing) * 7
                    + (bought * price + haul + (policy.collateral if bought else 0)) * policy.transit_days)
    net = gross * (1-policy.sales_tax) - bought * price - fee - repricing - haul
    return {"bought":bought,"sold":sold,"gross_jita":gross,"jita_sales_tax":gross * policy.sales_tax,
            "buy_broker":fee,"relist_reserve":repricing,"haul":haul,
            "collateral":policy.collateral if bought else 0,"peak_capital":peak,
            "capital_days_isk":capital_days, "net":net,"net_roi":net / peak,
            "net_per_isk_day":net / capital_days}


def size(bids, limit, price, volume, policy):
    # Test total caps and depth breakpoints. Verify every selected lot against each bid's minimum.
    depth, options = 0, {limit}
    for bid in bids:
        if bid.units >= bid.minimum:
            options.update((min(limit, depth + bid.minimum), min(limit, depth + bid.units)))
            depth += bid.units
        if depth >= limit:
            break
    best = None
    for quantity in sorted(options):
        if quantity < 1:
            continue
        normal = money(bids, quantity, quantity, price, volume, policy)
        if normal["sold"] != quantity or normal["peak_capital"] > policy.capital_limit:
            continue
        stresses = {
            "price_minus_10pct":money(bids,quantity,quantity,price,volume,policy,.9,True),
            "top_order_removed":money(bids[1:],quantity,quantity,price,volume,policy,relist=True),
            "supply_half":money(bids,quantity,quantity//2,price,volume,policy,relist=True),
            "combined":money(bids[1:],quantity,quantity//2,price,volume,policy,.9,True),
        }
        downside = min(stress["net"] for stress in stresses.values())
        if any(s["sold"] != s["bought"] for s in stresses.values()):
            downside = min(0, downside)
        passes = normal["net"] >= policy.net_floor and normal["net_roi"] >= policy.roi_floor and downside > 0
        rank = passes, normal["net"], normal["net_per_isk_day"]
        if best is None or rank > best[0]:
            best = rank, normal, stresses, downside
    return best


def analyze(rows, offers, books, catalog, names, market, missing, policy,
            end=END, days=7, price_edits=None, horizon=7, own=None):
    for (lane, typ), history in sorted(rows.items()):
        wk, repeats, training = supply(history, end, days)
        if not training:
            continue
        entry = legal_price(weighted_price(training, .5))
        competing = offers.get((lane, typ), [])
        queue = sum(bid.units for bid in competing if bid.price >= entry)
        edits = price_edits.get((lane, typ), 0) if price_edits is not None else None
        bid_book = books.get(typ, [])
        meta = catalog.get(str(typ), [None])
        volume = meta[0]
        label = names.get(str(typ), {})
        row = {
            "lane":lane, "type_id":typ, "name":label.get("zh") or label.get("en"),
            "name_en":label.get("en"),"research_bid_isk":entry,
            "historical_station_inferred_units":sum(event["quantity"] for event in training),
            "historical_station_inferred_events":len(training), "training_supply_days":repeats,
            "estimated_7d_supply":wk, "linear_30d_supply_scenario":math.floor(wk*30/7),
            "eligible_competitor_orders":len(competing),
            "known_own_orders_excluded":own.get((lane, typ),0) if own is not None else None,
            "outside_anchor_competitors":sum(bid.location != STATIONS[lane] for bid in competing),
            "max_competing_bid":max((bid.price for bid in competing),default=None),
            "units_queued_at_or_above_entry":queue,"queue_days_at_conservative_rate":queue*7/wk if wk else None,
            "anchor_price_edits":edits,"jita_top_bid":bid_book[0].price if bid_book else None,
            "jita_depth_units":sum(bid.units for bid in bid_book),"packaged_volume_m3":volume,
        }
        known = (lane, typ) not in missing and market[lane]
        row["competition_tier"] = ("UNKNOWN" if not known else "S" if not competing else
                                   "A" if wk > queue and edits is not None and edits <= 2 else "B")
        if queue and competing:
            next_bid = legal_price(max(bid.price for bid in competing), advance=True)
            row["outbid_price_reference_isk"] = (
                next_bid if next_bid <= weighted_price(training, .75) else None
            )
        row["result"] = "INSUFFICIENT_REPEAT_SUPPLY"
        if not wk or repeats < 2:
            yield row
            continue
        if not volume or not bid_book or (len(meta) > 1 and meta[1] == "blueprint_type"):
            row["result"] = "JITA_OR_PACKAGED_VOLUME_UNAVAILABLE"
            yield row
            continue
        sizing_cash = policy.capital_limit - policy.collateral - policy.haul_fixed
        cap = max(0, math.floor(sizing_cash / (entry * (1+policy.broker) + volume*policy.haul_per_m3)))
        quantity = min(max(0, wk * horizon // 7 - queue), cap, math.floor(policy.cargo_limit / volume),
                       row["jita_depth_units"])
        best = size(bid_book, quantity, entry, volume, policy) if quantity else None
        row["result"] = "BLOCKED_BY_QUEUE_CAPITAL_OR_DEPTH"
        if best:
            (passes, _, _), normal, stresses, downside = best
            row.update(normal, stress_floor=downside,
                       stress_jita_minus10=stresses["price_minus_10pct"]["net"],
                       stress_drop_top_order=stresses["top_order_removed"]["net"],
                       stress_half_quantity=stresses["supply_half"]["net"],
                       stress_combined=stresses["combined"]["net"])
            row["result"] = ("MODEL_PASS_REVIEW" if row["competition_tier"] in {"S","A"} else
                             "PROFIT_PASS_COMPETITION_UNRESOLVED") if passes else "PROFIT_OR_STRESS_FAIL"
        yield row


def groups(path):
    grouped = defaultdict(list)
    with path.open(encoding="utf-8-sig", newline="") as file:
        for row in csv.DictReader(file):
            if row["scope"] != "station":
                continue
            row.update(start_slot=time(row["start_slot"]),end_slot=time(row["end_slot"]),
                       quantity=int(row["quantity"]),price=float(row["price"]))
            grouped[row["lane"],int(row["type_id"])].append(row)
    return grouped


def supply_holdout(history, pairs):
    output = []
    for train_days in (3,4,5,6):
        cutoff = START + timedelta(days=train_days)
        until = cutoff + timedelta(days=1)
        forecasts = []
        for rows in history.values():
            weekly, _, _ = supply(rows, cutoff, train_days)
            pred = weekly // 7
            actual = sum(row["quantity"] for row in rows
                         if cutoff <= row["start_slot"] and row["end_slot"] < until)
            if pred:
                forecasts.append((pred,actual))
        output.append({"cutoff_cst":cutoff,"holdout_end_cst":until,"products_predicted":len(forecasts),
                       "products_at_least_forecast":sum(actual >= pred for pred,actual in forecasts),
                       "products_zero_observed":sum(actual == 0 for _,actual in forecasts),
                       "holdout_adjacent_full_pairs":sum(cutoff <= a and b < until for a,b in pairs)})
    return output


def replay_public(v4, pilot, history, places, graph, catalog, names, policy):
    archived = [run for run in sorted((v4/"runs").iterdir())
                if run.is_dir() and (run/"manifest.json").is_file()
                and (run/"source/market_orders.csv.bz2").is_file()
                and START <= time(read_json(run/"manifest.json")["started_at"]) < END]
    if not archived:
        return []
    snapshots = []
    for run in archived:
        books, public, info = book_input(run,{typ for _,typ in history},places)
        snapshots.append((books,public,info))
    rows = []
    with closing(read_only(pilot)) as db:
        for books, public, info in snapshots:
            train_end = info["asof_utc"] - timedelta(hours=1)
            days = min(6, (train_end - START).days)
            if days < 2:
                continue
            future = next((sample for sample in snapshots
                           if sample[2]["asof_utc"] >= info["asof_utc"] + timedelta(hours=24)), None)
            if not future:
                continue
            end = min(future[2]["asof_utc"] - timedelta(hours=1),
                      info["asof_utc"] + timedelta(hours=24))
            if end >= END:
                continue
            candidates = db.execute("SELECT capture_id,finished_utc,health_json FROM captures "
                                    "WHERE finished_utc <= ? ORDER BY finished_utc DESC",
                                    (info["asof_utc"].isoformat(),))
            current = next(((key, time(finished),json.loads(raw)) for key,finished,raw in candidates
                            if all(s["status"]=="COMPLETE" for s in json.loads(raw).values())), None)
            if not current or info["asof_utc"] - current[1] > FRESH:
                rows.append({"evaluation_utc":info["asof_utc"],"exit_quote_utc":future[2]["asof_utc"],
                             "status":"NO_FRESH_HISTORICAL_PRIVATE_BOOK"})
                continue
            anchor = load_book(db,current[0],current[2])
            offers, missing, _, _ = eligible_competition(anchor, public, places, graph, history)
            now = analyze(history,offers,books,catalog,names,market_coverage(info,places),
                          missing,policy,train_end,days,horizon=1)
            decisions = [r for r in now if r.get("net",0) > 0]
            checked = positive = with_observed_units = 0
            for row in decisions:
                key = row["lane"],row["type_id"]
                actual = sum(event["quantity"] for event in history[key]
                             if info["asof_utc"] <= event["start_slot"] and event["end_slot"] < end
                             and event["price"] <= row["research_bid_isk"])
                quantity = min(actual, row["bought"])
                if not quantity:
                    continue
                with_observed_units += 1
                future_book = future[0].get(row["type_id"], [])
                exit_money = money(future_book,row["bought"],quantity,row["research_bid_isk"],
                                   row["packaged_volume_m3"],policy)
                if exit_money["sold"] == quantity:
                    checked += 1
                    positive += exit_money["net"] > 0
            rows.append({"evaluation_utc":info["asof_utc"],"exit_quote_utc":future[2]["asof_utc"],
                         "status":"QUOTED_EXIT_AND_INFERRED_SUPPLY_ONLY","entry_models_positive":len(decisions),
                         "models_with_observed_price_qualified_units":with_observed_units,
                         "models_with_matching_exit_depth":checked,"models_with_positive_exit_estimate":positive})
    return rows


def market_coverage(info, places):
    return {lane:bool(info["regional_source_utc"].get(region))
            and not info["regional_stale_or_undated"][region]
            for lane,(_,region) in places.items()}


def main(args, policy):
    with closing(read_only(args.current)) as db:
        items = db.execute("SELECT capture_id,finished_utc,health_json FROM captures").fetchall()
        [(capture, finish, health)] = items
        health = json.loads(health)
        if not all(row["status"] == "COMPLETE" for row in health.values()):
            raise ValueError("Need six fresh complete private books for the full competition screen")
        current = load_book(db,capture,health)
    places, graph, names = static_map(args.sde)
    history = groups(args.out/"m1-order-decreases.csv")
    market_run = args.public_run or max(p.parent for p in (args.v4/"runs").glob("*/manifest.json"))
    bids, public, info = book_input(market_run,{typ for _,typ in history},places,time(finish))
    if info["asof_utc"] - time(finish) > FRESH:
        raise ValueError("Private/market book comparison exceeds the two-hour age limit")
    own_ids = None
    if args.own_order_ids:
        raw = read_json(args.own_order_ids)
        if not isinstance(raw,list) or any(type(value) is not int or value <= 0 for value in raw):
            raise ValueError("--own-order-ids must be a JSON list of positive integer IDs")
        own_ids = set(raw)
    competition, missing, merged, own = eligible_competition(
        current,public,places,graph,history,own_ids or ()
    )
    with gzip.open(args.catalog,"rt",encoding="utf-8") as file:
        catalog = json.load(file)
    with (args.out/"m1-products.csv").open(encoding="utf-8-sig",newline="") as file:
        edits = {(row["lane"],int(row["type_id"])):int(row["adjacent_price_edits"])
                 for row in csv.DictReader(file) if row["scope"] == "station"}
    coverage = market_coverage(info,places)
    if info["counts"]["jita_stale_or_undated"] or not info["jita_source_utc"]:
        raise ValueError("Jita source contains stale/undated positive bids")
    result = sorted(analyze(history,competition,bids,catalog["items"],names,coverage,missing,policy,
                            price_edits=edits, own=own if own_ids is not None else None),
                    key=lambda row:(row["result"] == "MODEL_PASS_REVIEW",
                                    row.get("net",0),row.get("net_per_isk_day",0)),reverse=True)
    fields = list(dict.fromkeys(key for row in result for key in row))
    write_csv(args.out/"m2-screen.csv",fields,result)
    with (args.out/"m1-complete-pairs.csv").open(encoding="utf-8-sig",newline="") as file:
        pair_times = [(time(row["before"]),time(row["after"])) for row in csv.DictReader(file)]
    evidence = {
        "private_current_book":{"capture_id":capture,"finished_utc":finish,
                                "buy_orders":sum(map(len,current.values()))},
        "public_archive":info,"station_system_and_region":places,"regional_freshness":coverage,
        "deduplication":merged,"policy_scenario":vars(policy),"catalog_source":catalog["meta"],
        "order_ownership":"USER_SUPPLIED_ID_MATCH_ONLY" if own_ids is not None else "UNKNOWN_ALL_ELIGIBLE_COUNTED",
        "sde_sha256":sha_file(args.sde), "screen_counts":Counter(row["result"] for row in result),
        "observed_tiers":Counter(row["competition_tier"] for row in result),
        "gross_gap_research_count":sum((row["jita_top_bid"] or 0)>row["research_bid_isk"] for row in result),
        "model_pass": [row for row in result if row["result"]=="MODEL_PASS_REVIEW"],
        "supply_walk_forward":supply_holdout(history,pair_times),
        "public_archive_walk_forward":replay_public(args.v4,args.pilot,history,places,graph,
                                                    catalog["items"],names,policy),
    }
    write_json(args.out/"m2-summary.json",evidence)
    return evidence


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("v4","pilot","current","out","catalog","sde"):
        cli.add_argument("--"+name,type=Path,required=True)
    cli.add_argument("--public-run",type=Path)
    cli.add_argument("--own-order-ids",type=Path,help="optional local JSON list of your current buy order IDs")
    for name,default in vars(Policy()).items():
        cli.add_argument("--"+name.replace("_","-"),type=float,default=default)
    args = cli.parse_args()
    config = {name:getattr(args,name) for name in vars(Policy())}
    if (any(not math.isfinite(value) or value < 0 for value in config.values())
            or config["sales_tax"] >= 1 or config["broker"] >= 1
            or config["capital_limit"] == 0 or config["cargo_limit"] == 0):
        cli.error("invalid model assumptions")
    print(json.dumps(main(args,Policy(**config)),default=str,ensure_ascii=False))
