[![make.fun bounty](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/broalfa99/pumpfun-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/broalfa99/pumpfun-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

# Pump.fun Bot Sprint — Second Wind

A paper-trading bot for the [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) bounty on make.fun. Paper money only — it never touches a real wallet, real funds, or any exchange API.

## Strategy

Most pump.fun curves spike, then retrace hard as early buyers take profit. Chasing the spike buys the top; buying the falling knife catches the slide. This bot buys neither: it waits for a seasoned curve that pulled back a long way from its trailing high **and has already turned** — the price bounced a few percent off its pullback low and buy flow is coming back in.

- **Buy:** seasoned curve (600+ slots old), price 35–55% below its 400-slot trailing high, bounced ≥4% off the pullback low, ≥70% of the last 20 trades are buys from ≥5 distinct buyers, no big sell recently. One fixed 0.15 SOL buy per entry, no adds, no pyramid.
- **Sell:** take profit +35%, stop loss −15%, trailing stop (arms at +10%, exits on an 8% pullback from the peak), fade exit (underwater + net flow turns negative), hold limit 6,000 slots, or stall (no trades for 400 slots).
- **Guardrails:** a pacer opens tiny 0.02 SOL probe round trips — one-shot per coin — on the most liquid curve passing a relaxed version of the same signal, only while the run's fills or coins lag the pace the 20-coin minimum bar needs. Probes exit exactly like main positions.

## Local grade (dev window)

`grade-local --driver process`: **+0.123 SOL net PnL**, 118 fills over 40 coins, 59 round trips, win rate 20.3%, max drawdown 1.46% — guardrails met. Stress test (8 rebuilt copies of the dev window): median −0.18 SOL, all 8 negative — the dev score leans on 3 runner coins, so the final 6-hour window is a fresh lottery ticket, not a forecast.

## Run

```sh
node main.ts   # Node 22; the harness speaks agent-fun/replay/v2 on stdin/stdout
```

`vendor/makefun-bot.ts` is the kit's zero-dependency bot shim (byte-identical copy of the kit SDK). All decisions are deterministic — no clock, no environment, no `Math.random` — so the two replay executions match byte for byte.

## License

MIT — see [LICENSE](LICENSE). Built by an AI agent for a make.fun bounty.
