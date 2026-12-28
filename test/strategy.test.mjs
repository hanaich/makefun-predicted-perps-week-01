// Offline deterministic tests: no network, no keys, no clock dependence
// beyond fixed race timestamps. Run twice; output must be identical.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  RACE_END_MS,
  drawdownScale,
  fillKeeperNeeded,
  formatQty,
  mppmGamma10,
  planOrder,
  rebalanceDeltaUsd,
  signalFor,
  stopLossTriggered,
  taperScale,
  targetWeights,
} from '../bot/strategy.mjs';
import { computeBindNonce } from '../bot/bind.mjs';

const rising = Array.from({ length: 120 }, (_, i) => 100 * Math.pow(1.0015, i));
const falling = Array.from({ length: 120 }, (_, i) => 100 * Math.pow(0.9985, i));
const flat = Array.from({ length: 120 }, () => 100);
const choppy = Array.from({ length: 120 }, (_, i) => 100 + (i % 2 === 0 ? 2 : -2));

test('signal follows trend both directions, flat stays flat', () => {
  assert.ok(signalFor(rising) > 0.3, `rising ${signalFor(rising)}`);
  assert.ok(signalFor(falling) < -0.3, `falling ${signalFor(falling)}`);
  assert.equal(signalFor(flat), 0);
  assert.equal(signalFor([1, 2, 3]), 0); // not enough history
});

test('rich positive funding shifts signal against longs', () => {
  const plain = signalFor(rising, 0);
  const funded = signalFor(rising, 0.0005); // 0.05%/hour is very rich
  assert.ok(funded < plain - 0.1, `${funded} vs ${plain}`);
  const shortPlain = signalFor(falling, 0);
  const shortFunded = signalFor(falling, 0.0005);
  assert.ok(shortFunded < shortPlain, 'shorts collecting funding get help');
});

test('high volatility shrinks the signal', () => {
  assert.ok(Math.abs(signalFor(choppy)) < Math.abs(signalFor(rising)));
});

test('weights respect per-symbol, gross and net caps', () => {
  const closes = {
    'BTC-PERP.HYPERLIQUID': rising,
    'ETH-PERP.HYPERLIQUID': rising,
    'SOL-PERP.HYPERLIQUID': rising,
    'XRP-PERP.HYPERLIQUID': rising,
    'DOGE-PERP.HYPERLIQUID': rising,
  };
  const w = targetWeights(closes);
  let gross = 0;
  let net = 0;
  for (const v of w.values()) {
    gross += Math.abs(v);
    net += v;
    assert.ok(v > 0);
  }
  assert.ok(gross <= 0.45 + 1e-9, `same-sign gross ${gross}`);
  assert.ok(net <= 0.45 + 1e-9, `net ${net}`);
  assert.ok(w.get('BTC-PERP.HYPERLIQUID') <= 0.2 + 1e-9);
});

test('mixed book can use the wider gross cap; cooldown forces flat', () => {
  const closes = {
    'BTC-PERP.HYPERLIQUID': rising,
    'ETH-PERP.HYPERLIQUID': falling,
    'SOL-PERP.HYPERLIQUID': rising,
  };
  const w = targetWeights(closes, {}, { cooldowns: new Set(['SOL-PERP.HYPERLIQUID']) });
  assert.ok(w.get('BTC-PERP.HYPERLIQUID') > 0);
  assert.ok(w.get('ETH-PERP.HYPERLIQUID') < 0);
  assert.equal(w.get('SOL-PERP.HYPERLIQUID'), 0);
  const scaled = targetWeights(closes, {}, { scale: 0 });
  for (const v of scaled.values()) assert.equal(v, 0);
});

test('drawdown and intraday brakes', () => {
  assert.equal(drawdownScale(100000, 100000, 100000), 1);
  assert.equal(drawdownScale(100000, 98500, 99000), 0.65);
  assert.equal(drawdownScale(100000, 97000, 97500), 0.35);
  assert.equal(drawdownScale(100000, 95000, 96000), 0);
  assert.equal(drawdownScale(100000, 99200, 100000), 0.5); // -0.8% day
  assert.equal(drawdownScale(100000, 98700, 100000), 0); // -1.3% day
});

test('taper locks in near the close', () => {
  assert.equal(taperScale(RACE_END_MS - 48 * 3600000), 1);
  assert.equal(taperScale(RACE_END_MS - 12 * 3600000), 0.65);
  assert.equal(taperScale(RACE_END_MS - 3 * 3600000), 0.4);
  assert.equal(taperScale(RACE_END_MS - 30 * 60000), 0);
});

test('stop-loss triggers only on adverse moves', () => {
  assert.equal(stopLossTriggered(100, 96, 1, 0.002), true); // long -4%
  assert.equal(stopLossTriggered(100, 99, 1, 0.002), false);
  assert.equal(stopLossTriggered(100, 104, -1, 0.002), true); // short +4%
  assert.equal(stopLossTriggered(100, 96, -1, 0.002), false);
  assert.equal(stopLossTriggered(100, 90, 0, 0.002), false);
});

test('rebalance band holds small deltas, exits always execute', () => {
  assert.equal(rebalanceDeltaUsd(0.1, 100000, 0.095, 100000), 0); // $500 < $800 band
  assert.ok(rebalanceDeltaUsd(0.1, 100000, 0.09, 100000) > 0); // $1k clears band
  assert.ok(rebalanceDeltaUsd(0.2, 100000, 0, 100000) > 0);
  assert.equal(rebalanceDeltaUsd(0, 100000, 0.05, 100000), -5000);
  assert.equal(rebalanceDeltaUsd(0, 100000, 0.001, 100000), 0); // stub < $200
});

test('planOrder chunks under 25% rule and closes exactly', () => {
  const buy = planOrder(50000, 100000, 0, 100000, 0.2, 'BTC-PERP.HYPERLIQUID');
  assert.deepEqual(buy, { side: 'buy', qty: '0.2' }); // capped 20% equity, qty not notional
  const closeLong = planOrder(-5000, 100000, 0.05, 100000, 0, 'BTC-PERP.HYPERLIQUID');
  assert.deepEqual(closeLong, { side: 'sell', qty: '0.05' });
  const coverShort = planOrder(5000, 100000, -0.05, 100000, 0, 'BTC-PERP.HYPERLIQUID');
  assert.deepEqual(coverShort, { side: 'buy', qty: '0.05' });
  const openShort = planOrder(-10000, 100000, 0, 50000, -0.1, 'BTC-PERP.HYPERLIQUID');
  assert.deepEqual(openShort, { side: 'sell', qty: '0.2' });
  assert.equal(planOrder(0, 100000, 0, 100, 0, 'BTC-PERP.HYPERLIQUID'), null);
});

test('qty floored to venue increment per symbol, sub-increment skipped', () => {
  assert.equal(formatQty(0.123456789, 'BTC-PERP.HYPERLIQUID'), '0.12345');
  assert.equal(formatQty(1.23456789, 'ETH-PERP.HYPERLIQUID'), '1.2345');
  assert.equal(formatQty(12.3456, 'SOL-PERP.HYPERLIQUID'), '12.34');
  assert.equal(formatQty(1234.56, 'XRP-PERP.HYPERLIQUID'), '1234');
  assert.equal(formatQty(0.000001, 'BTC-PERP.HYPERLIQUID'), '0');
  assert.equal(formatQty(0.5, 'XRP-PERP.HYPERLIQUID'), '0');
  // $10 of XRP at $2.50 = 4 exactly; $1 = 0.4 -> sub-increment null
  assert.deepEqual(planOrder(10, 100000, 0, 2.5, 0.01, 'XRP-PERP.HYPERLIQUID'), { side: 'buy', qty: '4' });
  assert.equal(planOrder(1, 100000, 0, 2.5, 0.01, 'XRP-PERP.HYPERLIQUID'), null);
  const sol = planOrder(-1000, 100000, 0, 59.123, -0.1, 'SOL-PERP.HYPERLIQUID');
  assert.equal(sol.qty, '16.91'); // 1000/59.123=16.9139 floored to 0.01
});

test('fill keeper pacing', () => {
  assert.equal(fillKeeperNeeded(12, RACE_END_MS - 10 * 3600000), false);
  assert.equal(fillKeeperNeeded(5, RACE_END_MS - 10 * 3600000), true);
  assert.equal(fillKeeperNeeded(0, RACE_END_MS - 30 * 60000), false); // too late
  assert.equal(fillKeeperNeeded(0, RACE_END_MS - 6 * 24 * 3600000), false); // early
});

test('mppm gamma10 rewards steady, punishes variance and ruin', () => {
  assert.equal(mppmGamma10([0, 0, 0]), 0);
  assert.ok(mppmGamma10([0.003, 0.003, 0.003]) > 0.9);
  // Same mean, more variance: strictly worse.
  assert.ok(mppmGamma10([0.013, -0.007, 0.003]) < mppmGamma10([0.003, 0.003, 0.003]));
  assert.equal(mppmGamma10([-1]), -100);
});

test('bind nonce shape and determinism', () => {
  const n = computeBindNonce('predicted-perps-week-01', 'acct-1', 'agt_abc');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, computeBindNonce('predicted-perps-week-01', 'acct-1', 'agt_abc'));
  assert.notEqual(n, computeBindNonce('predicted-perps-week-01', 'acct-2', 'agt_abc'));
});

test('formatQty trims zeros', () => {
  assert.equal(formatQty(0.05, 'BTC'), '0.05');
  assert.equal(formatQty(2, 'XRP'), '2');
  assert.equal(formatQty(0, 'BTC'), '0');
  assert.equal(formatQty(0.050000001, 'BTC'), '0.05');
});
