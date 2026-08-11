/**
 * Multi-exchange balance check bot
 * Exchanges: BitMEX, OKX (Okex), Binance, HitBTC, BitGo
 *
 * Usage:
 *   1. Fill in KEYS below (or set env vars)
 *   2. node balance-check.js
 *   3. Optional: node balance-check.js --loop 60   (recheck every N seconds)
 *
 * Env vars (optional, override KEYS):
 *   BITMEX_API_KEY, BITMEX_SECRET
 *   OKX_API_KEY, OKX_SECRET, OKX_PASSWORD
 *   BINANCE_API_KEY, BINANCE_SECRET
 *   HITBTC_API_KEY, HITBTC_SECRET
 *   BITGO_ACCESS_TOKEN, BITGO_ENTERPRISE (optional), BITGO_ENV=prod|test
 */

'use strict';

try {
  require('dotenv').config();
} catch (_) {
  /* dotenv optional */
}

const ccxt = require('ccxt');
const https = require('https');

// ---------------------------------------------------------------------------
// Put your keys here (leave blank to use environment variables)
// ---------------------------------------------------------------------------
const KEYS = {
  bitmex: {
    apiKey: '',
    secret: '',
  },
  // OKX (formerly Okex) — passphrase is required
  okx: {
    apiKey: '',
    secret: '',
    password: '', // API passphrase created with the key
  },
  binance: {
    apiKey: '',
    secret: '',
  },
  hitbtc: {
    apiKey: '',
    secret: '',
  },
  // BitGo uses an access token (not HMAC apiKey/secret)
  bitgo: {
    accessToken: '', // Bearer access token from BitGo developer settings
    enterprise: '',  // optional enterprise ID filter
    env: 'prod',     // 'prod' | 'test'
  },
};

const LOOP_SECONDS = (() => {
  const i = process.argv.indexOf('--loop');
  if (i === -1) return 0;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) && n > 0 ? n : 60;
})();

function pick(obj, envKey, field) {
  const fromEnv = process.env[envKey];
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  return (obj && obj[field]) || '';
}

function hasCreds(apiKey, secret) {
  return Boolean(apiKey && secret);
}

function printHeader(title) {
  console.log('\n' + '='.repeat(60));
  console.log(title);
  console.log('='.repeat(60));
}

function printBalances(label, totalMap) {
  const rows = Object.entries(totalMap || {})
    .filter(([, v]) => Number(v) > 0)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

  if (!rows.length) {
    console.log(`  [${label}] No non-zero balances`);
    return;
  }

  console.log(`  [${label}]`);
  for (const [asset, amount] of rows) {
    console.log(`    ${asset.padEnd(12)} ${amount}`);
  }
}

function mergeTotals(into, balance) {
  const total = (balance && balance.total) || {};
  for (const [asset, amount] of Object.entries(total)) {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) continue;
    into[asset] = (into[asset] || 0) + n;
  }
}

async function fetchCcxtBalance(exchangeId, config, accountTypes) {
  const ExchangeClass = ccxt[exchangeId];
  if (!ExchangeClass) throw new Error(`Unknown exchange: ${exchangeId}`);

  const exchange = new ExchangeClass({
    apiKey: config.apiKey,
    secret: config.secret,
    password: config.password,
    enableRateLimit: true,
    timeout: 30000,
  });

  const merged = {};
  const types = accountTypes && accountTypes.length ? accountTypes : [null];

  for (const type of types) {
    const params = type ? { type } : {};
    const label = type || 'default';
    try {
      const balance = await exchange.fetchBalance(params);
      printBalances(label, balance.total);
      mergeTotals(merged, balance);
    } catch (err) {
      // Some account types are unavailable for the key — skip quietly if not default
      if (!type) throw err;
      console.log(`  [${label}] skipped: ${err.message}`);
    }
  }

  return merged;
}

function httpsGetJson(url, headers) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 30000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        let json;
        try {
          json = body ? JSON.parse(body) : {};
        } catch (e) {
          return reject(new Error(`Invalid JSON from BitGo (${res.statusCode}): ${body.slice(0, 200)}`));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const msg = (json && (json.error || json.message)) || body.slice(0, 200);
          return reject(new Error(`BitGo HTTP ${res.statusCode}: ${msg}`));
        }
        resolve(json);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('BitGo request timed out'));
    });
  });
}

/**
 * BitGo balance via REST:
 * GET /api/v2/wallet/balances  (enterprise totals)
 * Fallback: GET /api/v2/wallets?expandBalance=true
 */
async function fetchBitgoBalances(cfg) {
  const token = cfg.accessToken;
  if (!token) throw new Error('Missing BitGo access token');

  const host = cfg.env === 'test' ? 'app.bitgo-test.com' : 'app.bitgo.com';
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };

  const qs = new URLSearchParams();
  if (cfg.enterprise) qs.set('enterprise', cfg.enterprise);
  qs.set('allTokens', 'true');

  const totals = {};

  try {
    const url = `https://${host}/api/v2/wallet/balances?${qs.toString()}`;
    const data = await httpsGetJson(url, headers);
    // Response shapes vary: array, { balances: [] }, or map by coin
    const list = Array.isArray(data)
      ? data
      : Array.isArray(data.balances)
        ? data.balances
        : null;

    if (list) {
      for (const row of list) {
        const coin = (row.coin || row.asset || row.currency || '').toUpperCase();
        const raw = row.balanceString ?? row.balance ?? row.confirmedBalanceString ?? 0;
        const amount = Number(raw);
        if (coin && Number.isFinite(amount) && amount > 0) {
          // BitGo returns base units for many coins; show raw + note
          totals[coin] = (totals[coin] || 0) + amount;
        }
      }
    } else if (data && typeof data === 'object') {
      for (const [coin, row] of Object.entries(data)) {
        if (!row || typeof row !== 'object') continue;
        const raw = row.balanceString ?? row.balance ?? 0;
        const amount = Number(raw);
        if (Number.isFinite(amount) && amount > 0) {
          totals[String(coin).toUpperCase()] = amount;
        }
      }
    }
  } catch (err) {
    console.log(`  [totals] ${err.message} — trying wallet list…`);
  }

  if (!Object.keys(totals).length) {
    const wqs = new URLSearchParams({ expandBalance: 'true', limit: '500' });
    if (cfg.enterprise) wqs.set('enterprise', cfg.enterprise);
    const url = `https://${host}/api/v2/wallets?${wqs.toString()}`;
    const data = await httpsGetJson(url, headers);
    const wallets = data.wallets || data || [];
    for (const w of wallets) {
      const coin = String(w.coin || '').toUpperCase();
      const raw = w.balanceString ?? w.balance ?? 0;
      const amount = Number(raw);
      if (coin && Number.isFinite(amount) && amount > 0) {
        totals[coin] = (totals[coin] || 0) + amount;
        console.log(`  wallet ${w.id || ''} (${coin}): ${amount} [base units]`);
      }
    }
  }

  printBalances('bitgo', totals);
  if (Object.keys(totals).length) {
    console.log('  note: BitGo amounts are often in base units (e.g. satoshis for BTC)');
  }
  return totals;
}

async function checkAll() {
  const stamp = new Date().toISOString();
  console.log(`\nBalance check @ ${stamp}`);

  const bitmexKey = pick(KEYS.bitmex, 'BITMEX_API_KEY', 'apiKey');
  const bitmexSecret = pick(KEYS.bitmex, 'BITMEX_SECRET', 'secret');

  const okxKey = pick(KEYS.okx, 'OKX_API_KEY', 'apiKey');
  const okxSecret = pick(KEYS.okx, 'OKX_SECRET', 'secret');
  const okxPass = pick(KEYS.okx, 'OKX_PASSWORD', 'password');

  const binanceKey = pick(KEYS.binance, 'BINANCE_API_KEY', 'apiKey');
  const binanceSecret = pick(KEYS.binance, 'BINANCE_SECRET', 'secret');

  const hitbtcKey = pick(KEYS.hitbtc, 'HITBTC_API_KEY', 'apiKey');
  const hitbtcSecret = pick(KEYS.hitbtc, 'HITBTC_SECRET', 'secret');

  const bitgoToken = pick(KEYS.bitgo, 'BITGO_ACCESS_TOKEN', 'accessToken');
  const bitgoEnterprise = pick(KEYS.bitgo, 'BITGO_ENTERPRISE', 'enterprise');
  const bitgoEnv = pick(KEYS.bitgo, 'BITGO_ENV', 'env') || 'prod';

  const jobs = [];

  // BitMEX (listed twice in your request — checked once)
  if (hasCreds(bitmexKey, bitmexSecret)) {
    jobs.push({
      name: 'BitMEX',
      run: () =>
        fetchCcxtBalance('bitmex', { apiKey: bitmexKey, secret: bitmexSecret }, [null]),
    });
  } else {
    console.log('\n[BitMEX] skipped — missing API key/secret');
  }

  // OKX / Okex
  if (hasCreds(okxKey, okxSecret) && okxPass) {
    jobs.push({
      name: 'OKX (Okex)',
      run: () =>
        fetchCcxtBalance(
          'okx',
          { apiKey: okxKey, secret: okxSecret, password: okxPass },
          ['trading', 'funding', 'spot']
        ),
    });
  } else {
    console.log('\n[OKX] skipped — need API key, secret, and passphrase (OKX_PASSWORD)');
  }

  // Binance — spot + funding + USDT-M futures when permitted
  if (hasCreds(binanceKey, binanceSecret)) {
    jobs.push({
      name: 'Binance',
      run: () =>
        fetchCcxtBalance(
          'binance',
          { apiKey: binanceKey, secret: binanceSecret },
          ['spot', 'funding', 'future', 'delivery']
        ),
    });
  } else {
    console.log('\n[Binance] skipped — missing API key/secret');
  }

  // HitBTC
  if (hasCreds(hitbtcKey, hitbtcSecret)) {
    jobs.push({
      name: 'HitBTC',
      run: () =>
        fetchCcxtBalance('hitbtc', { apiKey: hitbtcKey, secret: hitbtcSecret }, ['spot', 'funding']),
    });
  } else {
    console.log('\n[HitBTC] skipped — missing API key/secret');
  }

  // BitGo
  if (bitgoToken) {
    jobs.push({
      name: 'BitGo',
      run: () =>
        fetchBitgoBalances({
          accessToken: bitgoToken,
          enterprise: bitgoEnterprise,
          env: bitgoEnv,
        }),
    });
  } else {
    console.log('\n[BitGo] skipped — missing access token (BITGO_ACCESS_TOKEN)');
  }

  for (const job of jobs) {
    printHeader(job.name);
    try {
      await job.run();
      console.log(`  OK`);
    } catch (err) {
      console.error(`  ERROR: ${err.message}`);
    }
  }

  console.log('\nDone.\n');
}

async function main() {
  await checkAll();
  if (!LOOP_SECONDS) return;

  console.log(`Looping every ${LOOP_SECONDS}s (Ctrl+C to stop)…`);
  setInterval(() => {
    checkAll().catch((err) => console.error(err));
  }, LOOP_SECONDS * 1000);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
