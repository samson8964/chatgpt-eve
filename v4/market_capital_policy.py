"""Market-only capital tier trial; contracts and BPC keep the legacy Policy.

Capital is purchase price plus estimated haul, not sale value or wallet size.
At exactly 500m/1b/3b use the next tier. ROI and stress are strict;
normal profit and density are inclusive. No live execution is implied.
"""
from __future__ import annotations

import math

MARKET_CAPITAL_POLICY = "MARKET_CAPITAL_TIERS_20261204_V1"
MARKET_PREFILTER_FLOOR = 20_000_000
CAPITAL_CUTS = (500_000_000, 1_000_000_000, 3_000_000_000)


def capital_tier(cost):
    if isinstance(cost, bool) or not math.isfinite(cost) or cost <= 0:
        raise ValueError("INVALID_MARKET_CAPITAL")
    if cost < CAPITAL_CUTS[0]:
        return ("UNDER_500M", 20_000_000, .10)
    if cost < CAPITAL_CUTS[1]:
        return ("500M_TO_1B", 50_000_000, .075)
    if cost < CAPITAL_CUTS[2]:
        return ("1B_TO_3B", 50_000_000, .05)
    return ("3B_PLUS", 150_000_000, .05)


def eligible_market_lot(net, roi, cost, density, stress, *, min_density=2000):
    """Shared scanner and research-digest gate, with finite-value validation."""
    try:
        if not all(math.isfinite(x) and not isinstance(x, bool)
                   for x in (net, roi, cost, density, stress, min_density)):
            return False
        _, floor, minimum_roi = capital_tier(cost)
        return (math.isclose(roi, net / cost, rel_tol=1e-8, abs_tol=1e-10)
                and net >= floor and roi > minimum_roi
                and density >= min_density and stress > floor)
    except (ValueError, TypeError, OverflowError):
        return False


def tier_metadata(cost):
    label, floor, roi = capital_tier(cost)
    return {"market_capital_tier": label,
            "market_min_profit_isk": floor, "market_min_roi": roi,
            "market_stress_floor_isk": floor}


def crossing_margins(net, cost, density_margin, stress):
    """Affine crossings for ALL tiers, plus capital discontinuities.

    A single variable tier's margin is not affine across tier boundaries.
    Inspect every tier's gate crossing and adjacent integer capital-cut
    quantities, so an eligible smaller lot is not hidden by the full lot.
    """
    floors = (20_000_000, 50_000_000, 150_000_000)
    rates = (.10, .075, .05)
    return (tuple(cost - limit for limit in CAPITAL_CUTS)
            + tuple(net - floor for floor in floors)
            + tuple(net - rate * cost for rate in rates)
            + (density_margin,)
            + tuple(stress - floor for floor in floors))
