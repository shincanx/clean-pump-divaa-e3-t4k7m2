# Clean Pump.fun 6H Paper Trading Bot (e3)

[![make.fun bounty](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e3-t4k7m2/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/shincanx/clean-pump-divaa-e3-t4k7m2/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the make.fun bounty
[Clean Pump.fun 6H Paper Trading Benchmark](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
(`pumpfun-replay/v2`, 10 SOL capital, max 5 open positions, per-order cap 1% of real
reserve, guardrails: round trips on at least 20 mints, drawdown at most 50%).
The final phase runs on a fresh 6-hour window, so the design favours robustness
over squeezing the dev window.

## Strategy: ignition plus ladder

- **Ignition entry (45-slot window):** at least 60 buys, buy flow at least 8 SOL and
  at least 1.54x sell flow, real reserve up at least 18% over the window, reserve
  6–50 SOL, curve age at most 1200 slots, at least 25 first-time buyers.
- **Ladder adds:** rungs of 90% of the per-order reserve cap, one slot apart, only
  while price holds at or above 0.985x the last rung and the tape still passes
  ignition scaled by 0.95. Per-mint cap tiers from 0.4 to 0.6 of equity
  (power 1.8), clamped to 3–7 SOL. A 0.3 SOL cash reserve is kept unless the
  position is already up more than 1.25x. Re-entry needs reserve above the prior
  exit peak plus 8%.
- **Exits:** virtual-reserve trailing stop at -15% from peak, hard stop at -25%
  under cost, time stop after 900 slots below 2.5x, stall exit after 700 slots
  without a new peak, and positions with reserve above 74 SOL are ridden toward
  completion instead of trailed.
- **Scouts:** every 6th create is scout-eligible; a 0.015 SOL probe is bought once
  reserve is 2.5–30 SOL and age under 900 slots, sold within 260 slots unless full
  ignition promotes it into a ladder position (max 2 concurrent, 60 total). Scouts
  keep the distinct-mint guardrail safe on quiet windows.

## Dev metrics (grade-local, fresh kit)

- Net PnL **+26.11 SOL** (return 2.61), max drawdown 33.9%
- 464 fills over 95 coins, 97 round trips, 0 rejected, 12 failed
- Top 3 coins made 60% of gains; without them net PnL is +5.14 SOL
- At 2x fees net PnL is +23.40 SOL
- Guardrails met; two executions reproduced byte for byte
- Local simulator quarter split (by close slot): +4.48 / +1.64 / +0.36 / +19.95 SOL,
  every quarter positive

## Sweep summary

Fine sweeps around the previous entry's region (simulator first, finalists checked
with grade-local): add-gate scale 0.65–1.0 (0.95 chosen; below ~0.9 the second dev
quarter collapses), flow ratio 1.42–1.58 (1.54), min buys 58–66 (60; 58 breaks the
second quarter), trail 0.13–0.16 (0.15), reserve ceiling 44–58 (50), per-mint cap
ceiling 5–8 (7; larger caps only add concentration), tier base / cap fraction
0.4–0.55 / 0.6–0.75 (cap ceiling binds, kept at 0.4/0.6), scout pace every 6–12
creates and probe 0.015–0.04 (every 6, 0.015), plus stop-loss 0.2–0.4 (0.25),
window 35–55 (45), cooldown 1–3 (1), time-stop and ride thresholds. Variants with
higher headline dev but a negative quarter or extreme top-3 concentration were
rejected in favour of the balanced cell above.

## Layout

- `main.ts` — the whole strategy (exports `createStrategy`/`DEFAULT_PARAMS` for
  offline sweeps; runs the bot when executed directly)
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte
- `prompt.txt` — the verbatim task prompt this entry was built from
