"""V4 independent candidate proof demonstrator (SHADOW ONLY).

Every invocation uses the current run's full-universe market/contract snapshots.
All source/type combinations are reconsidered. Only known, authorised locations
can produce a formal candidate; all other potential sources remain RESEARCH.
No mail is sent; output is intended for regression and live-permission auditing.
"""
from __future__ import annotations
import json
import math
import hashlib
import os
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

import pandas as pd
import requests

from v4.engine import Order, Policy, contract_proof, market_proof, profitable_trade, quarantine_snapshot_candidate, parse_orders_with_quarantine
from v4.catalog import ensure_catalog, blueprint_instance_kind
from v4.market_depth import STATIONS, top_price_levels, station_sell_census
from v4.npc_hub_health import from_orders as npc_hub_snapshot
from v4.contract_station_monitor import station_contract_summary
from v4.structure_registry import STRUCTURES
from v4.market_execution import gross_depth_upper_bound
from v4.market_capital_policy import MARKET_CAPITAL_POLICY, MARKET_PREFILTER_FLOOR
from v4.sources import market_dataframe, contract_dataframes
from v4.npc_station_catalog import load_catalog
from v4.contract_content_policy import CRYSTAL_SHARE_BASIS
from v4.contract_partial import partial_cash_contract_proof, CONTRACT_VALUATION_BASIS, CONTRACT_REFERENCE_BASIS
from v4.blueprint_recipes import load as load_blueprint_recipes
from v4.blueprint_manufacturing import evaluate_blueprint_contract
from v4.industry_fees import load_jita_npc_fee_context
from v4.ship_alert_exclusions import BOOSTER_BLUEPRINT_GROUP_ID
from v4.forge_history_reference import load as load_forge_history, SOURCE as FORGE_HISTORY_SOURCE

JITA = 60003760
KNOWN_STATIONS = {'jita': JITA, 'amarr': 60008494, 'dodixie':60011866}
WORKER = 'https://eve-contract-opener.99617224.workers.dev'
ESI = 'https://esi.evetech.net/latest'
UA = 'EVE-V4 shadow verification (github.com/samson8964/chatgpt-eve)'
POLICY = Policy()


def request(url, params=None, headers=None, timeout=50):
    r=requests.get(url,params=params,headers={'User-Agent':UA,**(headers or {})},timeout=timeout)
    r.raise_for_status()
    return r.json(),r.headers


def all_structure_orders(api_key):
    """Fresh complete private-market pagination with bounded page-level retries."""
    from v4.structure_transport import all_structure_orders as fetch_all
    return fetch_all(api_key, structures=STRUCTURES, worker=WORKER, fetch=request,
                     progress=lambda line: print(line, flush=True))

def to_orders(rows, *, source):
    # Every raw row is accounted for as a valid order or an explicit proof.
    return parse_orders_with_quarantine(rows, source=source)


def known_station_regions():
    """Region and solar-system returned by public station metadata."""
    output={JITA:{'region':10000002,'system':30000142}}
    for station in (60008494,60011866):
        try:
            s,_=request(ESI+'/universe/stations/%s/'%station)
            system=int(s['system_id'])
            solar,_=request(ESI+'/universe/systems/%s/'%system)
            constellation,_=request(ESI+'/universe/constellations/%s/'%solar['constellation_id'])
            output[station]={'system':system,'region':int(constellation['region_id'])}
        except Exception as exc:
            output[station]={'error':str(exc)[:120]}
    return output


@lru_cache(maxsize=32)
def _secure_route_jumps(source_system, dest_system):
    """Cache ESI secure-route hop count once per station pair per process.

    A failed route lookup stays unverified for this scan, not free transport.
    """
    try:
        route,_=request(ESI+'/route/%s/%s/'%(source_system,dest_system),
            params={'flag':'secure','datasource':'tranquility'})
        jumps=max(0,len(route)-1)
        return jumps if jumps>0 else None
    except Exception:
        return None


def haul(source,dest,volume,stations,npc_stations=None):
    """Research-only transport estimate, never a verified route quotation."""
    if source==dest:
        return 0
    if source in KNOWN_STATIONS.values() and dest in KNOWN_STATIONS.values():
        a,b=stations.get(source,{}),stations.get(dest,{})
        if not a.get('system') or not b.get('system'):
            return None
        jumps=_secure_route_jumps(int(a['system']),int(b['system']))
        return 2_000_000+200*volume*jumps if jumps is not None else None
    if dest==JITA and npc_stations and source in npc_stations:
        band=npc_stations[source].get('band')
        if band=='HIGH':
            return 15_000_000+750*volume
        if band=='LOW':
            # Lowsec hauling risk buffer: safe route/transport not verified.
            return 50_000_000+2500*volume
        return None
    if source in (x[0] for x in STRUCTURES.values()) or dest in (x[0] for x in STRUCTURES.values()):
        return 10_000_000+500*volume
    return None



def run(market_path,contract_path,output,api_key=''):
    # CCP SDE installed once in EVE-V4-Data/reference. Never fetched hourly.
    target=Path(output).resolve()
    data_root=(target.parent.parent.parent if target.parent.parent.name=='runs'
               else target.parent)
    npc_reference=load_catalog(data_root)
    # Local read-only ESI regional-history cache. The deep scan never queries
    # one ESI history endpoint per missing Jita bid; missing cache => zero value.
    forge_historical_quotes=load_forge_history(data_root)
    npc_stations=({int(k):v for k,v in npc_reference['stations'].items()}
                  if npc_reference else {})
    raw_market=market_dataframe(Path(market_path))
    contracts,items=contract_dataframes(Path(contract_path))
    structures,structure_health=all_structure_orders(api_key)
    # Take ALL rows; no previous history/seen/TOP state consulted.
    present={c for c in raw_market.columns}
    needed={'order_id','type_id','location_id','price','volume_remain','is_buy_order'}
    if needed-present: raise RuntimeError('order_fields_missing')
    public_orders,public_inactive=to_orders(raw_market.to_dict('records'),source='PUBLIC')
    npc_trade_hub_health = npc_hub_snapshot(public_orders)
    authorized_orders,structure_inactive=to_orders(structures,source='STRUCTURE')
    # Every snapshot row is either an actionable order, an audited non-actionable
    # zero-remaining order, or an invalid quarantined input.
    zero_public=[row for row in public_inactive if row['reason']=='SOURCE_ORDER_ZERO_REMAINING']
    zero_structure=[row for row in structure_inactive if row['reason']=='SOURCE_ORDER_ZERO_REMAINING']
    public_rejects=[row for row in public_inactive if row['reason']=='SOURCE_ORDER_INVALID']
    structure_rejects=[row for row in structure_inactive if row['reason']=='SOURCE_ORDER_INVALID']
    quarantined=public_rejects+structure_rejects
    non_actionable=zero_public+zero_structure
    if len(public_orders)+len(public_inactive)!=len(raw_market) or (
            len(authorized_orders)+len(structure_inactive)!=len(structures)):
        raise RuntimeError('SOURCE_ORDER_ACCOUNTING_MISMATCH')
    all_orders=public_orders+authorized_orders
    # Hash each complete private ESI structure book without persisting
    # individual order details. Stable ordering makes cross-run equality
    # meaningful. A SHA match means the tracked active book did not change.
    # This telemetry is informational, not a trade/live freshness gate.
    private_market_hashes={}
    for name,(station_id,_) in STRUCTURES.items():
        if (structure_health.get(name) or {}).get('status') != 'COMPLETE':
            private_market_hashes[name]=None
            continue
        rows=sorted((o for o in authorized_orders if o.location_id==station_id),
                    key=lambda o:o.order_id)
        fields=[(o.order_id,o.type_id,o.buy,o.price,o.remaining,
                 o.minimum,o.range) for o in rows]
        private_market_hashes[name]=hashlib.sha256(
            json.dumps(fields,separators=(',',':')).encode('utf-8')).hexdigest()
    markets=defaultdict(list)
    for o in all_orders:
        markets[(o.location_id,o.type_id,o.buy)].append(o)
    for (location,typ,buy),book in markets.items():
        book.sort(key=lambda r: (-r.price if buy else r.price, r.order_id))
    approved=set(KNOWN_STATIONS.values())
    approved.update(row['location'] for row in structure_health.values() if row['status']=='COMPLETE')
    # All approved private-station sell types are counted and benchmarked.
    # This census includes even products excluded by the profit prefilter.
    station_census = station_sell_census(
        markets, locations=STATIONS,
        jita=JITA, floor=MARKET_PREFILTER_FLOOR)
    # Market cash exit is ALWAYS the Jita 4-4 station's BUY depth, just
    # like contracts; do not value any item at remote stations' local bids.
    # Full raw market inputs remain audited in this run.
    sources=[key for key in markets if not key[2] and key[0] in approved
             and key[0] != JITA]
    potential_pairs=[]
    for (source,typ,buy) in sources:
        asks=markets[(source,typ,False)]
        bids=markets.get((JITA,typ,True),[])
        if not asks or not bids or asks[0].price>=bids[0].price:
            continue
        # Use matched Jita BUY liquidity on the other side, never local bids.
        # This is a safe ceiling: fees, haul and min-volume can only LOWER it.
        if gross_depth_upper_bound(asks,bids)>=MARKET_PREFILTER_FLOOR:
            potential_pairs.append((source,JITA,typ))
    # Expand CONTRACT source scope only. Keep MARKET approval unchanged.
    # NPC high/low security verified by CCP SDE, never ID-range guesses.
    approved_contracts=approved | set(npc_stations)
    cash_contracts=contracts[(contracts['type'].astype(str).str.lower()=='item_exchange')
                             & contracts['start_location_id'].isin(approved_contracts)].copy()
    ids=set(t for _,_,t in potential_pairs)
    # EVE item-exchange contracts can also REQUEST additional items. Treating
    # only the included side as a cash-only purchase would invent profit.
    # Any requested, ambiguous, or missing inclusion flag fails closed.
    if 'is_included' not in items.columns:
        raise RuntimeError('CONTRACT_ITEM_INCLUSION_FLAG_MISSING')
    included_flags=items['is_included'].astype(str).str.lower().isin(['true','1','t'])
    requested_ids=set(items.loc[~included_flags, 'contract_id'].dropna().tolist())
    requested_contracts_excluded=int(cash_contracts['contract_id'].isin(requested_ids).sum())
    cash_contracts=cash_contracts[~cash_contracts['contract_id'].isin(requested_ids)].copy()
    # Additional term-sensitive cost models belong in a separate barter engine.
    inc=items.loc[included_flags].copy()
    inc=inc[inc['contract_id'].isin(set(cash_contracts['contract_id'].tolist()))]
    ids.update(int(t) for t in inc['type_id'].dropna().unique())
    catalog=ensure_catalog()
    coverage=catalog.coverage(ids)
    volumes={int(t):catalog.volume(t) for t in ids if catalog.volume(t) is not None}
    missing=coverage['missing_volume']
    stations=known_station_regions()
    proofs=list(quarantined)+list(non_actionable);reasons=defaultdict(int)
    for invalid in proofs:
        reasons[invalid['reason']]+=1
    for source,dest,typ in potential_pairs:
        unit=volumes.get(int(typ))
        asks=markets[(source,typ,False)]
        jita_bids=markets[(JITA,typ,True)]
        # Price every candidate lot with its OWN total cargo volume.
        # Avoid optimizing on a fixed transport charge for the full book.
        haul_for_units=(lambda n,src=source,v=unit:
                        haul(src,JITA,float(v)*n,stations) if v else None)
        proof=market_proof(asks,jita_bids,
            source_location=source,destination_location=JITA,type_id=int(typ),
            volume_m3=unit,haul_isk=None,haul_for_units=haul_for_units,
            policy=POLICY,allowed=True,fresh=True,capital_tiers=True)
        selected=proof.get('quantity') or 0
        cargo_m3=(float(unit)*selected if unit and selected else None)
        proof.update(volume_m3=unit,cargo_volume_m3=cargo_m3,
                     haul_isk=proof.get('haul'),
                     source_top5_sell=top_price_levels(asks,buy=False),
                     jita_top5_buy=top_price_levels(jita_bids,buy=True),
                     valuation_location_id=JITA,
                     valuation_basis='JITA_4_4_BUY_DEPTH_SNAPSHOT_NOT_LIVE',
                     source_location=source,destination_location=JITA,
                     source_region=stations.get(source,{}).get('region'),
                     destination_region=stations.get(JITA,{}).get('region'))
        quarantine_snapshot_candidate(proof)
        proofs.append(proof)
        reasons[proof['reason']]+=1
    # User-approved fixed valuation benchmark: Jita IV - Moon 4 - Caldari
    # Navy Assembly Plant (60003760), its real BUY ORDER DEPTH only.
    # Contract location is a source/pickup point; haul must be charged for
    # non-Jita contracts, never silently treated as zero or as Jita inventory.
    # This is snapshot RESEARCH, never a live executable contract assertion.
    local_contracts=cash_contracts
    jita_contract_count=int((local_contracts['start_location_id']==JITA).sum())
    by_contract=defaultdict(dict)
    bp_states=defaultdict(lambda:defaultdict(int))
    bp_instances=defaultdict(list)
    # An absent or invalid optional recipe dictionary must never disrupt
    # normal contract scanning or market mail. Do not download every hour.
    blueprint_recipe_error=None
    try:
        blueprints_reference=load_blueprint_recipes()
    except (OSError,ValueError,TypeError,KeyError,RuntimeError) as e:
        blueprints_reference=None
        blueprint_recipe_error=type(e).__name__
    manufacturing_recipes=((blueprints_reference or {}).get('manufacturing_recipes') or {})
    # One pair of public ESI requests per completed scan, not per blueprint.
    # On fetch failure retain explicitly marked legacy research estimates.
    fee_context=None
    fee_context_error=None
    if manufacturing_recipes:
        try:
            fee_context=load_jita_npc_fee_context(fetch=request)
        except (requests.RequestException,ValueError,TypeError,KeyError,RuntimeError) as exc:
            fee_context_error=type(exc).__name__
    blueprint_recipe_valuation_errors=0
    booster_blueprint_contracts_excluded=0
    for row in inc[inc['contract_id'].isin(set(local_contracts['contract_id']))].itertuples(index=False):
        key=int(row.contract_id);typ=int(row.type_id);qty=int(row.quantity)
        if qty>0:by_contract[key][typ]=by_contract[key].get(typ,0)+qty
        if qty>0 and catalog.classification(typ)=='blueprint_type':
            kind=blueprint_instance_kind(getattr(row,'is_blueprint_copy',None),getattr(row,'runs',None))
            bp_states[key][kind]+=qty
            bp_instances[key].append({
                'type_id':typ,'quantity':qty,
                'is_blueprint_copy':getattr(row,'is_blueprint_copy',None),
                'runs':getattr(row,'runs',None),
                'material_efficiency':getattr(row,'material_efficiency',None),
                'time_efficiency':getattr(row,'time_efficiency',None),
            })
    for row in local_contracts.to_dict('records'):
        cid=int(row['contract_id'])
        if cid not in by_contract:continue
        if 'date_expired' in row and str(row['date_expired'])[:19] < datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S'):
            continue
        # Group-718 Booster Blueprint in a contract excludes BOTH scenarios.
        # Keep one explicit rejection proof, never a profitable research lead.
        if any(catalog.classification(typ)=='blueprint_type'
               and catalog.group_id(typ)==BOOSTER_BLUEPRINT_GROUP_ID
               for typ in by_contract[cid]):
            excluded=dict(kind='contract',contract_id=cid,
                          family='contract:'+str(cid),instance='contract:'+str(cid),
                          status='WATCH',model_candidate=False,
                          reason='BOOSTER_BLUEPRINT_CONTRACT_EXCLUDED',
                          included_items=by_contract[cid],
                          contract_price=float(row.get('price') or 0),
                          source_location=int(row['start_location_id']),
                          valuation_location_id=JITA,destination_location=JITA,
                          contract_access_verified=False)
            proofs.append(excluded)
            reasons[excluded['reason']]+=1
            booster_blueprint_contracts_excluded+=1
            continue
        # Blueprint types are excluded from ordinary cash-value credit,
        # regardless of BPO/BPC instance state.
        contract_location=int(row['start_location_id'])
        jita_bids={t:markets.get((JITA,int(t),True),[])
                   for t in by_contract[cid]}
        jita_asks={t:markets.get((JITA,int(t),False),[])
                   for t in by_contract[cid]}
        # The whole contract price is paid, but uncredited goods are left at
        # source and valued zero. Only the credited subset is hauled.
        def subset_haul(cargo_m3, src=contract_location):
            if src in npc_stations and src not in KNOWN_STATIONS.values():
                return haul(src,JITA,cargo_m3,stations,npc_stations)
            return haul(src,JITA,cargo_m3,stations)
        proof=partial_cash_contract_proof(
            row,by_contract[cid],jita_bids,catalog,subset_haul,
            policy=POLICY,ask_books=jita_asks,
            historical_quotes=forge_historical_quotes)
        cargo_m3=proof.get('cargo_volume_m3')
        haul_estimate=proof.get('haul_isk')
        crystal_share=proof.get('energy_crystal_value_share')
        proof.update(energy_crystal_value_share=crystal_share,
                     energy_crystal_share_verified=(crystal_share is not None),
                     included_items=by_contract[cid],
                     contract_price=float(row.get('price') or 0),
                     contract_title=str(row.get('title') or '')[:180],
                     valuation_basis=CONTRACT_VALUATION_BASIS,
                     valuation_location_id=JITA,
                     contract_access_verified=False,
                     haul_cost_estimate_isk=haul_estimate,
                     haul_route_verified=False,
                     volume_m3=cargo_m3,
                     requested_items_present=False,
                     contract_blueprint_evidence=dict(bp_states[cid]),
                     included_volumes={str(i):volumes.get(i) for i in by_contract[cid]},
                     source_location=contract_location,
                     source_security=(npc_stations.get(contract_location) or {}).get('security'),
                     source_security_band=(npc_stations.get(contract_location) or {}).get('band'),
                     source_station_name=(npc_stations.get(contract_location) or {}).get('name'),
                     haul_model=('NPC_HIGHSEC_CONSERVATIVE_UNVERIFIED'
                                 if (npc_stations.get(contract_location) or {}).get('band')=='HIGH'
                                 and contract_location not in KNOWN_STATIONS.values() else
                                 'NPC_LOWSEC_RISK_BUFFER_UNVERIFIED'
                                 if (npc_stations.get(contract_location) or {}).get('band')=='LOW'
                                 else 'LEGACY_STATION_OR_STRUCTURE_ESTIMATE'),
                     destination_location=JITA,
                     jita_exit_buy_orders_only=proof.get('jita_buy_depth_sufficient_for_credited_items',False),
                     expires_at=str(row.get('date_expired','')))
        quarantine_snapshot_candidate(proof)
        proofs.append(proof)
        reasons[proof['reason']]+=1
        # Separate, explicitly bounded blueprint manufacturing research lane.
        # No manufacturing recipes -> no fabricated BOM or blueprints email.
        if bp_instances.get(cid) and manufacturing_recipes:
            # BPOs remain in the purchased contract but contribute zero
            # manufacturing value and are not assumed to be transported.
            bp_ship_volume=sum(
                (catalog.volume(x['type_id']) or 0)*int(x['quantity'])
                for x in bp_instances[cid]
                if blueprint_instance_kind(x.get('is_blueprint_copy'),
                                           x.get('runs'))=='BPC')
            # Building is modelled at Jita: ship only purchased blueprints
            # to Jita, materials and output trades take place at Jita.
            ship=subset_haul(bp_ship_volume) if bp_ship_volume>0 else None
            try:
                bp=evaluate_blueprint_contract(
                    row,bp_instances[cid],manufacturing_recipes,markets,ship,
                    policy=POLICY,fee_context=fee_context)
            except (ValueError,TypeError,KeyError,OverflowError):
                blueprint_recipe_valuation_errors+=1
                bp=None
            if bp:
                bp['instance']='blueprint-manufacture:'+str(cid)
                bp['family']=bp['instance']
                bp['blueprint_reference_source']=blueprints_reference.get('source')
                bp['expires_at']=str(row.get('date_expired',''))
                # Research-only, never formal execution outbox.
                if bp.get('status')=='MAIL':
                    quarantine_snapshot_candidate(bp)
                proofs.append(bp)
                reasons[bp['reason']]+=1
    report=dict(status='SHADOW_ONLY_NO_LIVE_ALERTS',run_id='v4-'+uuid.uuid4().hex,
       market_orders=len(all_orders),public_market_orders=len(public_orders),
       authorized_structure_orders=len(authorized_orders),
       rejected_input_orders=len(quarantined),
       invalid_public_orders=len(public_rejects),
       invalid_structure_orders=len(structure_rejects),
       zero_remaining_public_orders=len(zero_public),
       zero_remaining_structure_orders=len(zero_structure),
       non_actionable_zero_remaining_orders=len(non_actionable),
       public_market_rows_raw=len(raw_market),
       structure_market_rows_raw=len(structures),
       source_input_integrity=('PARTIAL_QUARANTINED' if quarantined else 'ALL_PARSED'),
       source_locations_total=len({o.location_id for o in all_orders}),
       source_types_total=len({o.type_id for o in all_orders}),contract_rows=len(contracts),
       structure_health=structure_health,
       private_market_order_book_sha256=private_market_hashes,
       metadata_missing=missing,metadata_requested=len(ids),
       catalog_meta=catalog.meta,catalog_coverage=coverage,
       verified_approved_locations=len(approved),market_potential_pairs=len(potential_pairs),
       market_pricing_basis='JITA_4_4_BUY_DEPTH_SNAPSHOT',
       market_prefilter_basis='TWO_SIDED_MATCHED_DEPTH_GROSS_MARGIN_BEFORE_FEES',
       market_capital_policy=MARKET_CAPITAL_POLICY,
       market_prefilter_min_gross_isk=MARKET_PREFILTER_FLOOR,
       market_execution_basis='OPTIMIZED_MATCHED_QUANTITY_AND_VWAP',
       market_station_sell_census=station_census,
       npc_trade_hub_health=npc_trade_hub_health,
       market_top5_price_definition='UNWEIGHTED_MEAN_OF_DISTINCT_PRICE_LEVELS',
       market_proofs_examined=sum(p.get('kind')=='market' for p in proofs),
       contract_cash_known_location=len(cash_contracts),
       contract_requested_items_excluded=requested_contracts_excluded,
       contract_jita_examined=jita_contract_count,
       contract_approved_locations_examined=len(local_contracts),
       booster_blueprint_contracts_excluded=booster_blueprint_contracts_excluded,
       contract_station_summary=station_contract_summary(
           local_contracts['start_location_id'].tolist(), proofs),
       npc_catalog_status=('INSTALLED_SDE_FULL_NPC_HIGH_LOW'
                           if npc_reference else 'NOT_INSTALLED_LEGACY_CONTRACT_SCOPE'),
       npc_catalog_sde_version=(npc_reference or {}).get('sde_version'),
       npc_catalog_highsec_stations=(npc_reference or {}).get('highsec_stations'),
       npc_catalog_lowsec_stations=(npc_reference or {}).get('lowsec_stations'),
       npc_contracts_approved_for_deep_analysis=int(
           local_contracts['start_location_id'].isin(set(npc_stations)).sum()),
       npc_contract_scope_definition='CCP_SDE_NPC_STATIONS_WITH_POSITIVE_SYSTEM_SECURITY',
       contract_pricing_basis='JITA_BUY_OR_FORGE_LATEST_TRADED_DAY_AVG_RESEARCH',
       forge_history_source=FORGE_HISTORY_SOURCE,
       forge_history_region_id=10000002,
       forge_history_cache_types=len(forge_historical_quotes),
       forge_history_station_trade_tape_available=False,
       blueprint_manufacturing_recipe_status=(
           'INVALID' if blueprint_recipe_error else
           'INSTALLED' if manufacturing_recipes else 'NOT_INSTALLED'),
       blueprint_manufacturing_recipe_error_type=blueprint_recipe_error,
       blueprint_manufacturing_valuation_errors=blueprint_recipe_valuation_errors,
       blueprint_manufacturing_recipe_count=len(manufacturing_recipes),
       blueprint_manufacturing_cost_basis=(
           'BPC_ACTUAL_LICENSED_RUNS_JITA_TOP5_DISTINCT_ASK_BID_MEAN_ESI_NPC_FEE_BUNDLE_TOP30'
           if fee_context else 'BPC_TOP5_BUNDLE_TOP30_LEGACY_UNVERIFIED_FEE'),
       blueprint_manufacturing_price_basis='JITA_TOP5_DISTINCT_PRICE_LEVELS_SIMPLE_MEAN_NO_DEPTH_GATE',
       blueprint_manufacturing_bundle_basis='TOP_CEIL_30PCT_POSITIVE_CONTRIBUTION_FULL_CONTRACT_PRICE_ONCE',
       blueprint_manufacturing_bpo_included=False,
       blueprint_manufacturing_resale_included=False,
       blueprint_manufacturing_time_or_capital_cost_included=False,
       blueprint_manufacturing_fee_source=('ESI_JITA_NPC_REFERENCE' if fee_context else 'UNVERIFIED_20PCT_MATERIAL_RESERVE'),
       blueprint_manufacturing_fee_source_error=fee_context_error,
       blueprint_manufacturing_fee_snapshot_observed_at_utc=(
           fee_context.observed_at_utc if fee_context else None),
       blueprint_manufacturing_candidates=sum(
           p.get('kind')=='blueprint_manufacturing' and p.get('model_candidate') is True
           for p in proofs),
       contract_partial_credited_proofs=sum(
           p.get('kind')=='contract' and bool(p.get('credited_items'))
           for p in proofs),
       contract_partial_forge_history_reference_proofs=sum(
           p.get('kind')=='contract'
           and float(p.get('contract_history_reference_share') or 0)>0
           for p in proofs),
       contract_partial_ignored_blueprint_item_types=sum(
           p.get('ignored_blueprint_types',0)
           for p in proofs if p.get('kind')=='contract'),
       contract_partial_ignored_unclassified_item_types=sum(
           p.get('ignored_unclassified_types',0)
           for p in proofs if p.get('kind')=='contract'),
       contract_partial_ignored_no_jita_buy_item_types=sum(
           p.get('ignored_no_bid_types',0)
           for p in proofs if p.get('kind')=='contract'),
       contract_partial_valuation_basis=CONTRACT_REFERENCE_BASIS,
       contract_partial_ignored_no_reference_item_types=sum(
           p.get('ignored_no_reference_types',0) for p in proofs if p.get('kind')=='contract'),
       contract_partial_ask_only_reference_proofs=sum(
           p.get('kind')=='contract' and p.get('contract_ask_only_reference_share',0)>0
           for p in proofs),
       contract_partial_insufficient_jita_buy_depth_proofs=sum(
           p.get('kind')=='contract' and
           'JITA_BUY_DEPTH_INSUFFICIENT' in p.get('contract_liquidity_risk_flags',())
           for p in proofs),
       contract_ordinary_min_stress_not_required=True,
       contract_crystal_screen_basis=CRYSTAL_SHARE_BASIS,
       contract_min_net_profit_isk=50_000_000,
       contract_crystal_majority_share=0.50,
       contract_blueprint_states={state:sum(states.get(state,0) for states in bp_states.values())
                                  for state in ('BPC','BPO','UNKNOWN_BLUEPRINT')},
       proof_count=len(proofs),model_candidates=sum(x.get('model_candidate') is True for x in proofs),
       formal_candidates=sum(x.get('status')=='MAIL' for x in proofs),
       reason_counts=dict(reasons),candidate_preview=[p for p in proofs if p.get('status')=='MAIL'][:10],
       warnings=([] if npc_reference else
                 ['NPC SDE catalog not installed; contract coverage is LEGACY ONLY'])
                + ['All snapshot-derived model candidates downgraded to WATCH: no live ESI order verification',
                 'Full-universe public contracts/markets census succeeded separately',
                 'Non-verified destination routes and BPC are not production mail-eligible',
                 'Ordinary contracts: full Jita BUY depth when available; else top-five bid or ask-only RESEARCH reference, never an executable quote',
                 'Non-Jita estimated haul is deducted when calculable, otherwise HAUL_UNVERIFIED; no live delivery/access verification'] +
                 (['Malformed input orders were explicitly quarantined; this is PARTIAL source input coverage']
                  if quarantined else []) +
                 (['Blueprint fee ESI snapshot unavailable; old 20% cost reserve remains RESEARCH ONLY']
                  if fee_context_error else []) +
                 (['Blueprint fees use Jita NPC ESI reference, NOT a live industry-job quote or structure-specific fee']
                  if fee_context else []))
    path=Path(output);path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(report,ensure_ascii=False,indent=2,default=str,allow_nan=False),encoding='utf-8')
    proof_path=path.with_name('all_proofs.jsonl')
    with proof_path.open('w',encoding='utf-8') as fh:
        for row in proofs:
            fh.write(json.dumps(row,ensure_ascii=False,default=str,separators=(',',':'),allow_nan=False)+'\n')
    return report


def main():
    from argparse import ArgumentParser
    p=ArgumentParser()
    p.add_argument('--market',default='/tmp/v4-market/market_orders.csv.bz2')
    p.add_argument('--contracts',default='/tmp/v4-market/public_contracts.tar.bz2')
    p.add_argument('--output',default='v4_output/latest/deep_shadow.json')
    args=p.parse_args()
    result=run(args.market,args.contracts,args.output,os.getenv('EVE_MARKET_API_KEY',''))
    print(json.dumps({k:v for k,v in result.items() if k!='candidate_preview'},ensure_ascii=False,indent=2))

if __name__=='__main__':main()
