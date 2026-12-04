"""Market-only trial: tiers, integer lot crossings, mail and isolation."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from v4.engine import Order, Policy, market_proof, profitable_trade, quarantine_snapshot_candidate
from v4.market_capital_policy import (MARKET_CAPITAL_POLICY, MARKET_PREFILTER_FLOOR,
                                      capital_tier, eligible_market_lot, tier_metadata)
from v4.unified_review import make_review, research_mail_eligible, digest_counts
from v4.tests.test_unified_review import mocked_contract

JITA = 60003760
SOURCE = 1049588174021
TYPE = 41058


def order(i, price, qty, buy=False):
    return Order(i, TYPE, JITA if buy else SOURCE, buy, price, qty)


def proof_for(asks, bids, **kw):
    return market_proof(asks, bids, source_location=SOURCE,
                        destination_location=JITA, type_id=TYPE,
                        volume_m3=1, haul_isk=0, policy=Policy(sales_tax=0),
                        allowed=True, fresh=True, capital_tiers=True, **kw)


class CapitalTierTests(unittest.TestCase):
    def test_exact_boundaries_and_legacy_contract_policy(self):
        for capital, floor, rate in (
            (1, 20_000_000, .10),
            (100_000_000, 20_000_000, .10),
            (499_999_999, 20_000_000, .10),
            (500_000_000, 50_000_000, .075),
            (999_999_999, 50_000_000, .075),
            (1_000_000_000, 50_000_000, .05),
            (2_999_999_999, 50_000_000, .05),
            (3_000_000_000, 150_000_000, .05),
            (3_000_000_001, 150_000_000, .05)):
            self.assertEqual(capital_tier(capital)[1:], (floor, rate))
        self.assertEqual(MARKET_PREFILTER_FLOOR, 20_000_000)
        self.assertEqual(Policy().profit_floor, 50_000_000)
        self.assertEqual(Policy().min_roi, .10)
        self.assertFalse(research_mail_eligible({"net_profit_snapshot": 30_000_000,
                                                 "roi_snapshot": .3}))
        self.assertFalse(research_mail_eligible({"net_profit_snapshot": 60_000_000,
                                                 "roi_snapshot": .06}))

    def test_strict_roi_and_stress_and_density(self):
        for cap, net in ((200_000_000, 20_000_000),
                         (800_000_000, 60_000_000),
                         (2_000_000_000, 100_000_000),
                         (3_000_000_000, 150_000_000)):
            _, floor, _ = capital_tier(cap)
            self.assertFalse(eligible_market_lot(net, net/cap, cap, 2000, floor+1))
            self.assertFalse(eligible_market_lot(net+1, (net+1)/cap, cap, 2000, floor))
            self.assertFalse(eligible_market_lot(net+1, (net+1)/cap, cap, 1999, floor+1))
            self.assertTrue(eligible_market_lot(net+1, (net+1)/cap, cap, 2000, floor+1))
        self.assertFalse(eligible_market_lot(30e6, .30, 0, 2000, 30e6))
        self.assertFalse(eligible_market_lot(30e6, .99, 100e6, 2000, 30e6))

    def test_optimizer_matches_exhaustive_integer_lots_across_tiers(self):
        # Compare all integers, including non-order-boundary capital jumps,
        # with the new optimizer. Costs have affine per-unit haul.
        for price, qty, bid1, bid2, haul_fixed, haul_unit in (
            (10e6, 55, 11.4e6, 11.2e6, 0, 0),
            (10e6, 130, 10.70e6, 10.61e6, 0, 0),
            (25e6, 130, 26.45e6, 26.3e6, 0, 0),
            (30e6, 110, 33e6, 32.25e6, 1e6, 2000),
            (5e6, 48, 6.5e6, 6.2e6, 1e6, 500)):
            with self.subTest(price=price, qty=qty):
                asks=[order(1, price, qty)]
                bids=[order(2, bid1, qty, True), order(3, bid2, qty, True)]
                haul=lambda q: haul_fixed+haul_unit*q
                actual=proof_for(asks,bids,haul_for_units=haul)
                passing=[]
                for q in range(1,qty+1):
                    cost=price*q+haul(q)
                    net=bid1*q-cost
                    stress=bid2*q-cost
                    if eligible_market_lot(net,net/cost,cost,net/q,stress):
                        passing.append((net,net/cost,q))
                if passing:
                    self.assertEqual(actual["status"],"MAIL")
                    self.assertEqual(actual["quantity"],max(passing)[2])
                    self.assertAlmostEqual(actual["profit"],max(passing)[0])
                else:
                    self.assertNotEqual(actual["status"],"MAIL")

    def test_stress_cannot_use_smaller_quantity(self):
        a=[order(1, 10e6, 5)]
        b=[order(2, 30e6, 5, True), order(3, 29e6, 2, True)]
        p=proof_for(a,b)
        self.assertEqual(p["quantity"],2)
        self.assertEqual(p["status"],"MAIL")
        self.assertEqual(p["stress_profit"],38e6)

    def test_marked_scan_market_mail_bypasses_old_gate_only(self):
        with tempfile.TemporaryDirectory() as td:
            root=Path(td)
            folder=root/"runs"/mocked_contract()["run_folder"]
            folder.mkdir(parents=True)
            p=proof_for([order(1,10e6,1)],
                        [order(2,45e6,1,True),order(3,35e6,1,True)])
            self.assertEqual(p["status"],"MAIL")
            self.assertEqual(p["profit"],35e6)
            quarantine_snapshot_candidate(p)
            p.update(source_location=SOURCE, destination_location=JITA,
                     valuation_location_id=JITA,
                     valuation_basis="JITA_4_4_BUY_DEPTH_SNAPSHOT_NOT_LIVE",
                     volume_m3=1, cargo_volume_m3=1)
            # A fabricated candidate whose stress only reaches the floor
            # must be rejected by the digest's own shared gate.
            bad=dict(p,type_id=TYPE+1,stress_profit=20e6)
            d={"status":"SHADOW_ONLY_NO_LIVE_ALERTS",
               "market_pricing_basis":"JITA_4_4_BUY_DEPTH_SNAPSHOT",
               "market_execution_basis":"OPTIMIZED_MATCHED_QUANTITY_AND_VWAP",
               "market_capital_policy":MARKET_CAPITAL_POLICY,
               "market_prefilter_min_gross_isk":MARKET_PREFILTER_FLOOR,
               "market_proofs_examined":2}
            (folder/"deep_shadow.json").write_text(json.dumps(d),encoding="utf-8")
            (folder/"all_proofs.jsonl").write_text(
                "".join(json.dumps(x)+"\n" for x in (p,bad)),encoding="utf-8")
            contract=mocked_contract()
            contract["research_leads"].append(dict(contract["research_leads"][0],
                contract_id=123,net_profit_snapshot=35e6,roi_snapshot=.3))
            with patch("v4.unified_review.contract_review",return_value=contract):
                review=make_review(root)
            self.assertEqual(review["market_research_leads_total"],1)
            self.assertEqual(review["market_research_leads"][0]["market_min_profit_isk"],20e6)
            self.assertEqual(digest_counts(review),{"market":1,"contract":1,"blueprint":0})

            # No new proof may be consumed under an unmarked old report.
            d.pop("market_capital_policy")
            (folder/"deep_shadow.json").write_text(json.dumps(d),encoding="utf-8")
            with patch("v4.unified_review.contract_review",return_value=contract):
                with self.assertRaisesRegex(RuntimeError,"MARKET_POLICY_PROOF_VERSION_MISMATCH"):
                    make_review(root)


if __name__ == "__main__":
    unittest.main()
