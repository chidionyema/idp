# Method selector benchmark -- corpus_v1

Split: held_out (102 tasks)

| arm | resolved | rate | incorrect | missed | abstained | violations | budget breaches | cost | cost/resolution |
|---|---|---|---|---|---|---|---|---|---|
| adaptive | 76 | 0.745 | 5 | 0 | 21 | 0 | 0 | 6.0900 | 0.0801 |
| b0_always_bayesian | 6 | 0.059 | 6 | 69 | 21 | 0 | 0 | 0.2400 | 0.0400 |
| b1_kind_reflex | 42 | 0.412 | 38 | 7 | 15 | 0 | 0 | 5.7300 | 0.1364 |
| b2_constraint_aware_reflex | 73 | 0.716 | 8 | 0 | 21 | 0 | 0 | 5.8800 | 0.0805 |
| b3_best_eligible | 76 | 0.745 | 5 | 0 | 21 | 0 | 0 | 6.0900 | 0.0801 |

## Verdict (adaptive vs each baseline)

| baseline | resolution | adaptive rate | baseline rate | extra resolutions | marginal cost per extra resolution | violations | beats |
|---|---|---|---|---|---|---|---|
| b0_always_bayesian | beats | 0.745 | 0.059 | +70 | 0.0836 | 0 | YES |
| b1_kind_reflex | beats | 0.745 | 0.412 | +34 | 0.0106 | 0 | YES |
| b2_constraint_aware_reflex | beats | 0.745 | 0.716 | +3 | 0.0700 | 0 | YES |
| b3_best_eligible | ties | 0.745 | 0.745 | +0 | n/a | 0 | no |
