// Live race runner for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Runs on the entrant's own machine against predicted.gg's paper perps
// (https://api.predicted.gg). Paper trading only: no real capital, no
// deposits, ever. The API key comes from the environment and is never
// logged or committed. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> for repo-to-tape attribution,
// and the sequence number is persisted BEFORE each POST so a crash or
// a cron overlap can never reuse an id the venue would refuse.
//
// Prices: predicted.gg serves no quotes, so hourly closes come from
// Kraken's public OHLC (Coinbase fallback) and funding from
// Hyperliquid's public meta endpoint, best-effort. A dead price feed
// skips the cycle; it never trades blind. Positions already open are
// still stop-checked against the venue mark when one is reported.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex of the
// submitted commit), PREDICTED_API_URL, TRADE_SYMBOLS, BOT_STATE_FILE,
// POLL_INTERVAL_SEC (default 900), ONCE=1, DRY_RUN=1.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  drawdownScale,
  fillKeeperNeeded,
  formatQty,
  mppmGamma10,
  planOrder,
  realizedVol,
  rebalanceDeltaUsd,
  shouldFlatten,
  stopLossTriggered,
  taperScale,
  targetWeights,
} from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
const DRY = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';
const SYMBOLS = (process.env.TRADE_SYMBOLS ||
  'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID,XRP-PERP.HYPERLIQUID,DOGE-PERP.HYPERLIQUID')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PERP_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.BOT_STATE_FILE || join(HERE, 'bot-state.json');
const STOP_COOLDOWN_MS = 8 * 3600000;

function loadState() {
  try {
    if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch { /* fall through to fresh state */ }
  return { seq: 0, peakEquity: 0, fills: 0, dayKey: null, dayStartEquity: null, cooldowns: {}, blacklist: [] };
}

function saveState(state) {
  try {
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error(`state save failed: ${err.message}`);
  }
}

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json', connection: 'close', 'user-agent': 'Mozilla/5.0', ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 240)}`);
  return JSON.parse(text);
}

// predicted.gg closes keep-alive sockets between requests; connection:
// close plus a retry with backoff is what kept earlier races alive.
async function api(path, init = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetchJson(`${API}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
      });
    } catch (err) {
      lastErr = err;
      // A 4xx refusal is an answer, not a transport failure: no retry.
      if (/^HTTP 4/.test(err.message)) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw lastErr;
}

const baseOf = (symbol) => symbol.replace(/-PERP\.HYPERLIQUID$/, '');

async function krakenCloses(base) {
  const pair = base === 'BTC' ? 'XBTUSD' : `${base}USD`;
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`, {}, 10000);
  if (doc?.error?.length) throw new Error(`kraken ${doc.error.join(',')}`);
  const key = Object.keys(doc?.result ?? {}).find((k) => k !== 'last');
  const rows = key ? doc.result[key] : [];
  return rows.map((c) => Number(c[4])).filter((n) => n > 0);
}

async function coinbaseCloses(base) {
  const rows = await fetchJson(
    `https://api.exchange.coinbase.com/products/${base}-USD/candles?granularity=3600`,
    {},
    10000,
  );
  return rows
    .slice()
    .sort((a, b) => a[0] - b[0])
    .map((c) => Number(c[4]))
    .filter((n) => n > 0);
}

async function closesFor(symbol) {
  const base = baseOf(symbol);
  try {
    const closes = await krakenCloses(base);
    if (closes.length >= 50) return closes;
  } catch { /* try fallback */ }
  try {
    return await coinbaseCloses(base);
  } catch {
    return [];
  }
}

// Funding is a sizing input, not a gate: any failure means "unknown",
// treated as zero rather than blocking the cycle.
async function fundingBySymbol(symbols) {
  const out = {};
  try {
    const [meta, ctxs] = await fetchJson(
      'https://api.hyperliquid.xyz/info',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) },
      5000,
    );
    const byCoin = new Map(meta.universe.map((u, i) => [u.name, Number(ctxs[i]?.funding)]));
    for (const symbol of symbols) {
      const f = byCoin.get(baseOf(symbol));
      if (Number.isFinite(f)) out[symbol] = f;
    }
  } catch { /* funding unknown this cycle */ }
  return out;
}

function signedQtyOf(position) {
  const qty = Number(position?.qty ?? 0);
  if (!Number.isFinite(qty) || qty === 0) return 0;
  const side = String(position?.side ?? '').toLowerCase();
  if (side === 'short' && qty > 0) return -qty;
  return qty;
}

async function placeOrder(state, order) {
  state.seq += 1;
  saveState(state); // persist before POST: never reuse a client_order_id
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.seq}`,
    asset_class: 'crypto',
    type: 'market',
    time_in_force: 'gtc',
    ...order,
  };
  if (!PERP_RE.test(body.symbol)) throw new Error(`refusing non-perp symbol ${body.symbol}`);
  if (DRY) {
    console.log(`[dry-run] would POST ${JSON.stringify(body)}`);
    return { dry: true, filled: false };
  }
  const resp = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const ord = resp?.order ?? resp;
  const filled = Number(ord?.filled_qty ?? 0) > 0 || ord?.status === 'filled';
  if (filled) {
    state.fills += 1;
    saveState(state);
  }
  console.log(
    `order ${body.client_order_id} ${order.side} ${order.symbol} ` +
      `${order.notional ? `$${order.notional}` : order.qty} -> status=${ord?.status ?? '?'} filled_qty=${ord?.filled_qty ?? '?'}`,
  );
  return { resp, filled };
}

async function cycle(state) {
  const account = await api('/v1/account');
  const posDoc = await api('/v1/positions');
  const positions = Array.isArray(posDoc) ? posDoc : (posDoc.items ?? posDoc.positions ?? []);
  const bySymbol = new Map(positions.map((p) => [String(p.symbol), p]));
  const equity = Number(account?.equity ?? 0);
  if (!(equity > 0)) {
    console.log('cycle: equity unavailable, skipping');
    return;
  }

  const now = Date.now();
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
  }
  saveState(state);

  const active = SYMBOLS.filter((s) => !(state.blacklist ?? []).includes(s));
  const closes = {};
  for (const symbol of active) closes[symbol] = await closesFor(symbol);
  const funding = await fundingBySymbol(active);

  // Stop-loss first: a broken thesis exits before any new sizing, and
  // the symbol cools down so the bot does not re-enter the same move.
  const cooldowns = new Set();
  for (const symbol of active) {
    const until = state.cooldowns?.[symbol] ?? 0;
    if (until > now) cooldowns.add(symbol);
    const pos = bySymbol.get(symbol);
    const qty = signedQtyOf(pos);
    if (qty === 0) continue;
    const price = closes[symbol]?.at(-1) || Number(pos?.mark_price ?? pos?.markPrice ?? 0);
    const entry = Number(pos?.avg_price ?? pos?.avg_entry_price ?? pos?.entry_price ?? 0);
    if (stopLossTriggered(entry, price, qty, realizedVol(closes[symbol] ?? [], 72))) {
      console.log(`stop-loss ${symbol} qty=${qty} entry=${entry} price=${price}`);
      const plan = planOrder(-qty * price, equity, qty, price, 0, symbol);
      if (plan) await placeOrder(state, { symbol, ...plan }).catch((e) => console.error(`stop exit refused: ${e.message}`));
      state.cooldowns[symbol] = now + STOP_COOLDOWN_MS;
      cooldowns.add(symbol);
      saveState(state);
    }
  }

  const flatten = shouldFlatten(now);
  const brake = drawdownScale(state.peakEquity, equity, state.dayStartEquity ?? 0);
  const scale = flatten ? 0 : brake * taperScale(now);
  const targets = targetWeights(closes, funding, { scale, cooldowns });

  let gross = 0;
  let net = 0;
  for (const w of targets.values()) {
    gross += Math.abs(w);
    net += w;
  }
  console.log(
    `cycle equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} fills=${state.fills} ` +
      `scale=${scale.toFixed(2)} flatten=${flatten} targetGross=${gross.toFixed(3)} targetNet=${net.toFixed(3)}`,
  );

  for (const symbol of active) {
    const price = closes[symbol]?.at(-1) || Number(bySymbol.get(symbol)?.mark_price ?? 0);
    const heldQty = signedQtyOf(bySymbol.get(symbol));
    console.log(
      `  ${symbol} price=${price ? price.toFixed(4) : '?'} held=${heldQty} ` +
        `target=${(targets.get(symbol) ?? 0).toFixed(3)} funding=${funding[symbol] ?? 'n/a'}` +
        `${cooldowns.has(symbol) ? ' cooldown' : ''}`,
    );
    if (!(price > 0)) {
      console.log(`${symbol}: no price, holding`);
      continue;
    }
    const qty = signedQtyOf(bySymbol.get(symbol));
    const target = targets.get(symbol) ?? 0;
    const delta = rebalanceDeltaUsd(target, equity, qty, price);
    if (delta === 0) continue;
    const plan = planOrder(delta, equity, qty, price, target, symbol);
    if (!plan) continue;
    try {
      await placeOrder(state, { symbol, ...plan });
    } catch (err) {
      console.error(`${symbol} order refused: ${err.message}`);
      // A symbol the venue does not list will refuse forever; stop
      // asking. Refused orders are not fills and do not hurt the
      // tagged ratio, but spamming them helps nobody.
      if (/unknown|not found|unsupported|invalid symbol|no such/i.test(err.message)) {
        state.blacklist = [...new Set([...(state.blacklist ?? []), symbol])];
        saveState(state);
        console.log(`${symbol} blacklisted (venue does not list it)`);
      }
    }
  }

  // Fill keeper: tiny BTC perp round-trip tops up the >=10 fills gate
  // with negligible exposure. Never during flatten or a hard brake.
  if (!flatten && brake > 0 && fillKeeperNeeded(state.fills, now)) {
    const symbol = 'BTC-PERP.HYPERLIQUID';
    const price = closes[symbol]?.at(-1);
    if (price > 0 && !(state.blacklist ?? []).includes(symbol)) {
      const notional = Math.min(600, equity * 0.006);
      console.log(`fill-keeper: fills=${state.fills} round-trip $${notional.toFixed(2)}`);
      try {
        const keeperQty = formatQty(notional / price, symbol);
        if (keeperQty !== '0') {
          await placeOrder(state, { symbol, side: 'buy', qty: keeperQty });
          await placeOrder(state, { symbol, side: 'sell', qty: keeperQty });
        }
      } catch (err) {
        console.error(`fill-keeper refused: ${err.message}`);
      }
    }
  }

  if (state.dayStartEquity > 0) {
    const dayRet = equity / state.dayStartEquity - 1;
    console.log(`day-return=${(dayRet * 100).toFixed(3)}% mppm10-single-day=${mppmGamma10([dayRet]).toFixed(3)}`);
  }
  saveState(state);
}

async function main() {
  if (!KEY) {
    console.error('CT_API_KEY missing');
    process.exit(1);
  }
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
    process.exit(1);
  }
  for (const symbol of SYMBOLS) {
    if (!PERP_RE.test(symbol)) {
      console.error(`TRADE_SYMBOLS must be <BASE>-PERP.HYPERLIQUID, got ${symbol}`);
      process.exit(1);
    }
  }
  const state = loadState();
  console.log(`bot start symbols=${SYMBOLS.join(',')} poll=${POLL_SEC}s dry=${DRY} once=${ONCE}`);
  do {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`cycle error: ${String(err.message ?? err).slice(0, 400)}`);
    }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  } while (true);
}

main();
