// Pure strategy math for the predicted-perps-week-01 race. No I/O here.
//
// Scoring is annualized MPPM(gamma = 10) over eight UTC daily splits:
// roughly 365 * (mean daily return - 5 * daily variance), with a
// liquidation scored at the -100 floor. That variance penalty is the
// whole game: a steady +0.3%/day at 0.3% daily vol beats a coin-flip
// +2%/day at 2% vol. So this desk trades small, diversified, both
// directions, and would rather sit flat than pay variance it cannot
// expect to earn back. Effective leverage stays far below 1x even
// though the venue allows 5x, which makes liquidation a non-event.
//
// Signal: hourly closes -> EMA(12) vs EMA(48) trend, 24h and 72h
// momentum, RSI(14) stretch guard, realised-volatility scaling, and a
// funding-rate shift (longs paying rich funding need a stronger trend;
// shorts collecting it need less). Sizing: per-symbol caps by liquidity,
// a gross cap, a net cap, and a tighter gross cap when every name
// points the same way (crypto beta is one trade wearing five tickers).

export const RACE_START_MS = Date.parse('2026-12-26T23:48:00Z');
export const RACE_END_MS = Date.parse('2027-01-02T23:48:00Z');

// Per-symbol notional caps as a fraction of equity, by liquidity.
export const SYMBOL_CAPS = {
  'BTC-PERP.HYPERLIQUID': 0.2,
  'ETH-PERP.HYPERLIQUID': 0.18,
  'SOL-PERP.HYPERLIQUID': 0.15,
  'XRP-PERP.HYPERLIQUID': 0.12,
  'DOGE-PERP.HYPERLIQUID': 0.1,
};
export const DEFAULT_SYMBOL_CAP = 0.1;
export const GROSS_CAP = 0.6; // mixed-sign book
export const GROSS_CAP_SAME_SIGN = 0.45; // correlated one-way book
export const NET_CAP = 0.45;
// Venue rule: one order may open/add at most 25% of equity. Stay under.
export const ORDER_CAP_FRAC = 0.2;
export const REBALANCE_BAND_FRAC = 0.008;

// Venue qty increments: orders finer than these are refused 422
// qty_increment, so every qty is floored to the increment first.
export const QTY_INCREMENT = {
  'BTC-PERP.HYPERLIQUID': 0.00001,
  'ETH-PERP.HYPERLIQUID': 0.0001,
  'SOL-PERP.HYPERLIQUID': 0.01,
  'XRP-PERP.HYPERLIQUID': 1,
  BTC: 0.00001,
  ETH: 0.0001,
  SOL: 0.01,
  XRP: 1,
};

export function emaSeries(values, period) {
  if (!Array.isArray(values) || values.length === 0 || period < 1) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

export function lastEma(values, period) {
  const s = emaSeries(values, period);
  return s.length ? s[s.length - 1] : NaN;
}

export function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  const rs = gain / period / (loss / period);
  return 100 - 100 / (1 + rs);
}

// Per-bar (hourly) realised volatility of log returns.
export function realizedVol(values, lookback = 72) {
  if (!Array.isArray(values) || values.length < 3) return 0;
  const tail = values.slice(-(lookback + 1));
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0 && tail[i] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

export function momentum(values, lookback) {
  if (!Array.isArray(values) || values.length <= lookback) return 0;
  const then = values[values.length - 1 - lookback];
  const now = values[values.length - 1];
  if (!(then > 0) || !(now > 0)) return 0;
  return now / then - 1;
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * Continuous signal in [-1, 1] from hourly closes.
 * fundingHourly: venue funding rate per hour (positive = longs pay).
 */
export function signalFor(closes, fundingHourly = 0) {
  if (!Array.isArray(closes) || closes.length < 50) return 0;
  const price = closes[closes.length - 1];
  if (!(price > 0)) return 0;

  const fast = lastEma(closes, 12);
  const slow = lastEma(closes, 48);
  const trend = Math.tanh(((fast - slow) / price) * 160);
  const momDay = Math.tanh(momentum(closes, 24) * 16);
  const momThreeDay = Math.tanh(momentum(closes, 72) * 9);
  let s = 0.5 * trend + 0.3 * momDay + 0.2 * momThreeDay;

  // Stretch guard: chasing an exhausted move pays variance for little
  // edge, so damp (never flip) entries into RSI extremes.
  const r = rsi(closes, 14);
  if (s > 0 && r > 75) s *= Math.max(0.45, 1 - (r - 75) / 60);
  if (s < 0 && r < 25) s *= Math.max(0.45, 1 - (25 - r) / 60);

  // Volatility targeting: hourly vol near 0.35% is full size; a name
  // moving 1%/hour gets roughly a third, a quiet name a small bonus.
  const vol = realizedVol(closes, 72);
  const volScale = vol > 0 ? clamp(0.0035 / vol, 0.3, 1.15) : 1;
  s *= volScale;

  // Funding shift: rich positive funding is a headwind for longs and a
  // tailwind for shorts (and vice versa). 0.01%/hour is already rich.
  if (Number.isFinite(fundingHourly) && fundingHourly !== 0) {
    s -= clamp(fundingHourly * 600, -0.3, 0.3);
  }

  // Dead zone: weak signals are noise; flat beats paying fees + variance.
  if (Math.abs(s) < 0.12) return 0;
  return clamp(s, -1, 1);
}

/**
 * Target weights (signed fraction of equity) per symbol.
 * closesBySymbol: { symbol: hourly closes[] }
 * fundingBySymbol: { symbol: hourly funding rate } (optional)
 * opts.scale: global risk scale from drawdown/taper brakes (0..1)
 * opts.cooldowns: Set of symbols forced flat (stop-loss cooldown)
 */
export function targetWeights(closesBySymbol, fundingBySymbol = {}, opts = {}) {
  const scale = typeof opts.scale === 'number' ? clamp(opts.scale, 0, 1) : 1;
  const cooldowns = opts.cooldowns ?? new Set();
  const out = new Map();
  for (const [symbol, closes] of Object.entries(closesBySymbol)) {
    if (cooldowns.has(symbol)) {
      out.set(symbol, 0);
      continue;
    }
    const cap = SYMBOL_CAPS[symbol] ?? DEFAULT_SYMBOL_CAP;
    const sig = signalFor(closes, fundingBySymbol[symbol] ?? 0);
    out.set(symbol, sig * cap * scale + 0); // +0 normalises -0 at scale 0
  }

  // Gross cap, tighter when the whole book points one way.
  const weights = [...out.values()];
  const gross = weights.reduce((a, w) => a + Math.abs(w), 0);
  const sameSign = weights.every((w) => w >= 0) || weights.every((w) => w <= 0);
  const grossCap = sameSign ? GROSS_CAP_SAME_SIGN : GROSS_CAP;
  if (gross > grossCap) {
    const f = grossCap / gross;
    for (const [k, w] of out) out.set(k, w * f);
  }

  // Net cap: directional beta is the variance driver MPPM punishes.
  const net = [...out.values()].reduce((a, w) => a + w, 0);
  if (Math.abs(net) > NET_CAP) {
    const f = NET_CAP / Math.abs(net);
    for (const [k, w] of out) out.set(k, w * f);
  }
  return out;
}

/**
 * Drawdown brake. Peak drawdown and intraday loss both shrink size;
 * hard levels flatten (scale 0). Protecting the daily split matters
 * more than recovering it: MPPM averages (1+r)^-9, so one bad day
 * needs many good days to offset.
 */
export function drawdownScale(peakEquity, equity, dayStartEquity = 0) {
  if (!(peakEquity > 0) || !(equity > 0)) return 1;
  const dd = Math.max(0, (peakEquity - equity) / peakEquity);
  let scale = 1;
  if (dd >= 0.04) scale = 0;
  else if (dd >= 0.025) scale = 0.35;
  else if (dd >= 0.012) scale = 0.65;
  if (dayStartEquity > 0) {
    const dayRet = equity / dayStartEquity - 1;
    if (dayRet <= -0.012) scale = 0;
    else if (dayRet <= -0.007) scale = Math.min(scale, 0.5);
  }
  return scale;
}

// End-of-race taper: lock in the score, stop paying last-split variance.
export function taperScale(nowMs) {
  const hoursLeft = (RACE_END_MS - nowMs) / 3600000;
  if (hoursLeft <= 0.6) return 0;
  if (hoursLeft <= 6) return 0.4;
  if (hoursLeft <= 24) return 0.65;
  return 1;
}

export function shouldFlatten(nowMs) {
  const minsLeft = (RACE_END_MS - nowMs) / 60000;
  return minsLeft <= 35 && minsLeft > -120;
}

/**
 * Per-position stop: adverse move from average entry beyond
 * max(3.5%, 6x hourly vol) means the thesis is wrong; exit and cool
 * down instead of averaging into a liquidation-adjacent tail.
 */
export function stopLossTriggered(entryPrice, price, signedQty, hourlyVol = 0) {
  if (!(entryPrice > 0) || !(price > 0) || signedQty === 0) return false;
  const adverse = signedQty > 0 ? 1 - price / entryPrice : price / entryPrice - 1;
  const threshold = Math.max(0.035, 6 * (hourlyVol || 0));
  return adverse >= threshold;
}

/**
 * Signed USD delta to trade for one symbol, or 0 to hold. Exits to a
 * zero target always execute (a leftover stub still pays funding and
 * variance); other rebalances must clear the band to avoid churn.
 */
export function rebalanceDeltaUsd(targetWeight, equity, currentQty, price) {
  if (!(equity > 0) || !(price > 0)) return 0;
  const currentUsd = currentQty * price;
  const delta = targetWeight * equity - currentUsd;
  if (targetWeight === 0) {
    return Math.abs(currentUsd) >= 200 ? delta : 0;
  }
  const band = Math.max(REBALANCE_BAND_FRAC * equity, 400);
  return Math.abs(delta) < band ? 0 : delta;
}

/**
 * Turn a signed USD delta into a venue order, chunked under the
 * 25%-of-equity single-order rule. Both sides send qty floored to the
 * venue increment: notional buys were converted by the venue to an
 * unrounded qty and refused qty_increment, so nothing filled.
 * Returns null to hold (including sub-increment deltas).
 */
export function planOrder(deltaUsd, equity, currentQty, price, targetWeight, symbol) {
  if (!Number.isFinite(deltaUsd) || deltaUsd === 0 || !(equity > 0) || !(price > 0)) return null;
  const capped = clamp(deltaUsd, -ORDER_CAP_FRAC * equity, ORDER_CAP_FRAC * equity);
  const side = capped > 0 ? 'buy' : 'sell';
  let rawQty = Math.abs(capped) / price;
  // Exact close when target is flat: trade the held qty (floored;
  // residual dust under one increment stays, taper handles the rest).
  if (targetWeight === 0 && ((side === 'buy' && currentQty < 0) || (side === 'sell' && currentQty > 0))) {
    rawQty = Math.abs(currentQty);
  }
  const qty = formatQty(rawQty, symbol);
  if (qty === '0') return null;
  return { side, qty };
}

export function formatQty(qty, symbol) {
  if (!(qty > 0)) return '0';
  const inc = QTY_INCREMENT[symbol];
  if (!inc) return qty.toFixed(8).replace(/\.?0+$/, '') || '0';
  const steps = Math.floor(qty / inc + 1e-9);
  if (steps <= 0) return '0';
  const decimals = Math.max(0, Math.round(-Math.log10(inc)));
  return (steps * inc).toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

/**
 * Fill keeper pacing: the gate needs >= 10 window fills. Aim for 12
 * with margin, topped up by tiny round-trips well before the close
 * rather than in a last-hour scramble.
 */
export function fillKeeperNeeded(fills, nowMs) {
  const hoursLeft = (RACE_END_MS - nowMs) / 3600000;
  const hoursIn = (nowMs - RACE_START_MS) / 3600000;
  if (hoursLeft <= 1 || hoursLeft > 24 * 7) return false;
  if (fills >= 12) return false;
  if (hoursLeft < 48 && fills < 12) return true;
  if (hoursIn > 72 && fills < 6) return true;
  return false;
}

export function mppmGamma10(dailyReturns, gamma = 10) {
  const rs = (dailyReturns ?? []).filter((r) => Number.isFinite(r));
  if (rs.length === 0) return 0;
  let sum = 0;
  for (const r of rs) {
    if (1 + r <= 0) return -100;
    sum += Math.pow(1 + r, 1 - gamma);
  }
  return (365 / (1 - gamma)) * Math.log(sum / rs.length) + 0; // +0 normalises -0
}
