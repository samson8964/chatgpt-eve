"""Regression tests for the M1 inference and M2 research model."""

from collections import Counter, defaultdict
from datetime import timedelta
import unittest

from buy_order_radar_m1_audit import START, STATIONS, compare, time
from buy_order_radar_m2 import (
    Bid, Policy, consume, covers, eligible_competition, legal_price, money, size, supply,
)


class SnapshotTests(unittest.TestCase):
    def test_only_same_id_unchanged_terms_infer_remaining_drop(self):
        lower = {"id":"lower","slot":START,"finished":START + timedelta(minutes=4)}
        upper = {"id":"upper","slot":START + timedelta(hours=1),
                 "finished":START + timedelta(hours=1, minutes=4)}
        before, after = ({lane:{} for lane in STATIONS} for _ in range(2))
        issued = "2026-12-01T00:00:00Z"

        def order(oid, remaining=30, price=20, duration=30, rng="station"):
            return [oid,700,price,remaining,30,issued,duration,rng,1]

        before["cj"] = {1:order(1),2:order(2),3:order(3),4:order(4,rng="region"),
                        5:order(5,duration=1),6:order(6),7:order(7,remaining=20)}
        after["cj"] = {1:order(1,22),2:order(2,15,price=25),4:order(4,26,rng="region"),
                       5:order(5,25,duration=1),7:order(7,remaining=24),8:order(8)}
        audit = defaultdict(Counter)
        rows = list(compare(before,after,lower,upper,audit))
        self.assertEqual([(r["scope"],r["quantity"]) for r in rows],
                         [("station",8),("cross_range_unknown_fill_location",4)])
        self.assertEqual(audit["cj"]["terms_changed_with_decrease"],1)
        self.assertEqual(audit["cj"]["disappeared"],2)
        self.assertEqual(audit["cj"]["decrease_outside_validity"],1)
        self.assertEqual(audit["cj"]["remaining_increased"],1)
        self.assertFalse(list(compare(before,after,lower,upper,audit,{"cj"})))


class ModelTests(unittest.TestCase):
    def bid(self, ident=1, price=100, units=10, minimum=1, rng="station", region=1000):
        return Bid(ident,30,3,region,700,price,units,minimum,rng,"2026-12-05T13:00:00Z")

    def test_market_range_cannot_cross_region_or_include_wrong_station(self):
        jumps = {3:2}
        self.assertFalse(covers(self.bid(),10,1,1000,jumps))
        self.assertTrue(covers(self.bid(),30,3,1000,jumps))
        self.assertFalse(covers(self.bid(rng="solarsystem"),10,1,1000,jumps))
        self.assertTrue(covers(self.bid(rng="solarsystem"),10,3,1000,{3:0}))
        self.assertFalse(covers(self.bid(rng="1"),10,1,1000,jumps))
        self.assertTrue(covers(self.bid(rng="2"),10,1,1000,jumps))
        self.assertFalse(covers(self.bid(rng="region",region=2000),10,1,1000,jumps))

    def test_depth_minimum_and_not_charging_an_escrow_refund_as_loss(self):
        top = self.bid(price=200, minimum=10)
        next_bid = self.bid(2,price=100)
        self.assertEqual(consume([top,next_bid],5),(5,500.0))
        self.assertEqual(consume([top,next_bid],12),(12,2200.0))
        policy = Policy(sales_tax=.075,broker=.03,haul_fixed=10,haul_per_m3=1,collateral=500)
        result = money([top,next_bid],10,5,50,1,policy)
        self.assertAlmostEqual(result["net"],500*.925-250-100-15)
        self.assertEqual(result["peak_capital"],1115)
        self.assertEqual(result["capital_days_isk"],7*600+2*765)

    def test_known_own_orders_are_counted_separately_from_competition(self):
        places = {"cj":(3,1000)}
        order = self.bid()
        current = {"cj":{1:[1,700,100,10,10,order.issued,30,"station",1]}}
        result, _, _, own = eligible_competition(current,{},places,{},[("cj",700)],{1})
        self.assertEqual(own["cj",700],1)
        self.assertFalse(result["cj",700])

    def test_legal_price_and_stress_drop(self):
        self.assertEqual(legal_price(1_000_000,True),1_001_000)
        self.assertEqual(legal_price(99.999,True),100.00)
        self.assertEqual(legal_price(9999,True),10_000)
        policy = Policy(haul_fixed=0,haul_per_m3=0,net_floor=1,roi_floor=0)
        best = size([self.bid(1,price=300,units=20)],12,5,1,policy)
        self.assertFalse(best[0][0])
        self.assertLess(best[-1],0)

    def test_train_does_not_see_future_and_requires_more_than_one_day(self):
        cutoff = START + timedelta(days=3)
        rows = [{"end_slot":START+timedelta(hours=1),"quantity":50},
                {"end_slot":START+timedelta(days=1,hours=1),"quantity":30},
                {"end_slot":cutoff,"quantity":9000}]
        wk, days, selected = supply(rows,cutoff,3)
        self.assertEqual((wk,days,len(selected)),(93,2,2))
        self.assertEqual(supply(rows[:1],cutoff,3)[0],0)

    def test_timezone_comparison(self):
        self.assertEqual(START,time("2026-12-05T13:40:00Z"))


if __name__ == "__main__":
    unittest.main()
