# Pump.fun Paper Sprint — Early Runner

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/calebakinjomo/pump-fun-paper-sprint-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/calebakinjomo/pump-fun-paper-sprint-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) bounty on [make.fun](https://make.fun). It runs on the `agent-fun/replay/v2` harness: 10 SOL of paper money, a 6-hour replay window, best net PnL wins.

## The idea

A launch's fate is mostly decided in its first ~10 slots. The creator's opening buy
lifts every curve far above its create price within a slot, so buying the spike itself
is buying the top. What separates the coins that keep running from the ones that bleed
out is the launch itself: many trades, many distinct buyers, and a lot of net SOL flowing
in during the first slots — measured over a **fixed** window since creation, not a
rolling one. The biggest runners are coins whose launch burst is enormous (20+ distinct
buyers, +25 SOL net in the first slots) and then go quiet with the price flat; a rolling
window scrolls the burst out and misses them.

So the bot takes **one shot per coin, decided at exactly 10 slots old**, on the tape
since creation:

- **Main tier** — 0.05 SOL into a coin with ≥20 trades from ≥5 distinct wallets,
  non-negative net inflow, and a price not falling over the last 5 slots. Coins with
  ≥30 trades get 0.2 SOL: the biggest launches are where the runners live.
- **Probe tier** — 0.01 SOL into looser-filter coins (≥8 trades, ≥2 buyers, same
  momentum test, judged on the frozen age-10 snapshot up to age 30), so the run still
  clears the 20-distinct-mints guardrail on a quiet window. Probes are sized at the
  0.01 SOL minimum and capped at 2 open at once: they exist for coverage, not profit.
  Probes never take the last
  free position slot, and they exit after 120 slots.

Exits for both tiers: a 15% stop-loss against cost, a 30% trailing stop once the
position is 10% in profit, or a 600-slot time limit. No pyramiding, no re-entry,
no shorting. The bot is fully deterministic: no clock, no randomness, no I/O.

## Results (kit dev window, `grade-local --driver process`)

- **Net PnL: +0.138 SOL** on the full 24h dev window (10 SOL paper capital)
- 119 round trips over 119 coins, 19.3% win rate, max drawdown 0.046 SOL
- Reviser change (v2.1): probes cut to 0.01 SOL / max 2 open (was 0.015 / 3) —
  same 119-coin coverage, lower probe drag, and the 2x-fee stress test stays
  positive (+0.003 SOL vs −0.014 before). Tighter exits were tested and rejected:
  trail 0.2 → +0.026 SOL, stop-loss 0.10 → −0.088 SOL, big-stake threshold 25
  trades → −0.140 SOL — the loose exits and the 30-trade big-stake bar are load-bearing.
- Guardrails met (119 coins hold a round trip ≥ 0.01 SOL, drawdown ok)
- Two executions reproduced byte for byte (deterministic action logs)

Per-6h chunks on the dev window: +0.26, −0.11, −0.24, +0.27 SOL — the edge is real
but the outcome is high-variance: a handful of runners carry the run, exactly as the
thesis predicts. For comparison, the kit's pilot baselines on the same window were
all negative (momentum −9.39 SOL, reversion −3.93 SOL, sniper −0.49 SOL).

## Layout

- `main.ts` — entry point; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the early-runner strategy (`createStrategy`, `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the harness SDK shim, vendored byte for byte from the
  kit's pilot baseline (kept out of the authorship counts by design).

## Run it

```sh
# grade locally against the dev kit (needs the kit unpacked)
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT. See [LICENSE](LICENSE).
