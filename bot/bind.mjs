// Bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib).
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places ONE
// far-below-touch resting limit buy on BTC-USD (qty 0.0001 at $1, gtc)
// carrying that nonce as client_order_id, and writes the signed
// { handle, order, receipt } to PREDICTED.json at the repo root. The
// order never fills, so it adds no fill and no out-of-class record;
// it is the only spot order this entry ever sends.
//
// Usage:
//   CT_API_KEY=... node bot/bind.mjs \
//     --account-id <make.fun account id> \
//     --agent-id <agt_...> --handle <agent handle> [--out ../PREDICTED.json]
// The API key is read from the environment only and never printed.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
export const SLUG = 'predicted-perps-week-01';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main() {
  const argv = process.argv.slice(2);
  const apiKey = process.env.CT_API_KEY?.trim();
  const accountId = argValue(argv, '--account-id') || process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = argValue(argv, '--agent-id') || process.env.PREDICTED_AGENT_ID;
  const handle = argValue(argv, '--handle') || process.env.PREDICTED_AGENT_HANDLE;
  const baseUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(argValue(argv, '--out') || join(here, '..', 'PREDICTED.json'));

  if (!apiKey) throw new Error('CT_API_KEY env var required (never commit it)');
  if (!accountId || !agentId || !handle) {
    throw new Error('required: --account-id, --agent-id, --handle');
  }
  if (!/^agt_[a-z2-7]{26}$/.test(agentId)) {
    throw new Error(`agent id must look like agt_<26 base32 chars>, got ${agentId}`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(handle)) {
    throw new Error(`handle must be lowercase slug-like, got ${handle}`);
  }

  const nonce = computeBindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      connection: 'close',
      'user-agent': 'Mozilla/5.0',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('unexpected response: expected { order, receipt } with signed receipt');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error('venue echoed a different client_order_id; not writing PREDICTED.json');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const raw = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(raw) > 16384) throw new Error('PREDICTED.json would exceed 16384 bytes');
  writeFileSync(outPath, raw, 'utf8');
  console.log(`wrote bind receipt for @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
