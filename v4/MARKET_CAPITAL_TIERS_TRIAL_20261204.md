# Market capital-tier trial — user approved 2026-12-04

Only the scheduled V4 deep market scan and its unified research digest use this
policy. Ordinary cash contracts, BPC manufacturing, formal mail quarantine,
Gmail delivery settings, disabled game mail, collection locations, taxes,
haul estimates, exclusions, 10-per-category display cap, and scheduling are
unchanged. No purchases are automated.

Capital = purchase cost + estimated freight. ROI = modeled net profit/capital.

| Capital (ISK) | Net floor inclusive | ROI strict | Stress net strict |
|---|---:|---:|---:|
| <500m (both original <100m and 100–500m tiers) | 20m | >10% | >20m |
| 500m to <1b | 50m | >7.5% | >50m |
| 1b to <3b | 50m | >5% | >50m |
| >=3b | 150m | >5% | >150m |

Exactly 500m, 1b, 3b belong to the next tier. Density remains >=2000
ISK/m3; losing the best Jita buy order must leave full selected-lot exit
depth and stress profit above that tier's floor. Gross matched depth
prefilter is now 20m for market only, not a guarantee of net profit.
The quantity optimizer checks all tier-specific economic crossings and
integer neighbors of capital boundaries. Marked market proofs and reports
carry MARKET_CAPITAL_TIERS_20261204_V1; the digest uses the same shared
gate, and historical unmarked runs retain their original rules.

Historical 20-run sensitivity test (2026-12-03 06:23Z–12-04 01:23Z):
baseline 55 observations/10 distinct station+type targets; 50m/5% 135/15;
20m/10% 97/19; 20m/5% 257/28. These are saved-lot estimates, not this exact
tier policy replay or realized profit. Private historical order books were
not retained, and old 50m gross prefilter excluded some possible new leads.

Deployment: only after tests pass, fast-forward the Windows production
checkout while the scan is idle; run regression tests and verify game mail
remains disabled. No scheduler changes needed. On the first natural scan,
check the new policy marker, prefilter floor, six-lane coverage, and research
mail delivery; compare the first 72 completed scans to historical candidates.
Track distinct targets, capital, expected net, stress and actual manually
verified fills separately. No automatic live orders. Review after 72 complete
scans (trial window suggested, not an approved permanent policy). If failures,
restore the known-good code revision without deleting data or mail settings.
