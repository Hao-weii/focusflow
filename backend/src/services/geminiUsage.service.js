'use strict';
const { createHash } = require('node:crypto');

// Published standard paid-tier USD per million tokens for these online calls.
// https://ai.google.dev/gemini-api/docs/pricing (2026-11-22)
const rates = new Map([
  ['gemini-3.8-flash', { input: 0.50, cached: 0.05, output: 3 }],
  ['gemini-3.5-flash', { input: 1.50, cached: 0.15, output: 9 }],
  ['gemini-3.5-flash-lite', { input: 0.30, cached: 0.03, output: 2.50 }],
  ['gemini-embedding-2', { input: 0.20, cached: 0, output: 0 }],
]);
const day = (date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(date);
const keyId = (key) => createHash('sha256').update(key).digest('hex');
const count = (value) => Number.isSafeInteger(value) && value >= 0;

function summarizeCall(feature, model, metadata) {
  const input = metadata?.promptTokenCount;
  const cached = metadata?.cachedContentTokenCount ?? 0;
  const candidates = metadata?.candidatesTokenCount ?? (feature === 'embedding' ? 0 : undefined);
  const thoughts = metadata?.thoughtsTokenCount ?? 0;
  if (![input, cached, candidates, thoughts].every(count) || cached > input) {
    return { tokens: 0, cost: 0, missingTokens: 1, unpriced: 1 };
  }
  const output = candidates + thoughts;
  const tokens = metadata.totalTokenCount ?? input + output;
  if (!count(tokens) || tokens < input + output) return { tokens: 0, cost: 0, missingTokens: 1, unpriced: 1 };
  const rate = rates.get(model);
  if (!rate || tokens !== input + output) return { tokens, cost: 0, missingTokens: 0, unpriced: 1 };
  return { tokens, cost: ((input - cached) * rate.input + cached * rate.cached + output * rate.output) / 1e6,
    missingTokens: 0, unpriced: 0 };
}

function createUsageStore(now = () => new Date()) {
  let db;
  let update;
  let incomplete = false;
  function initialize(file) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(file);
      db.exec(`CREATE TABLE IF NOT EXISTS tracking (id INTEGER PRIMARY KEY, started TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS daily (keyId TEXT, day TEXT, feature TEXT, model TEXT,
          calls INTEGER, tokens INTEGER, cost REAL, missingTokens INTEGER, unpriced INTEGER,
          PRIMARY KEY(keyId, day, feature, model)) WITHOUT ROWID`);
      db.prepare('INSERT OR IGNORE INTO tracking VALUES (1, ?)').run(now().toISOString());
      update = db.prepare(`INSERT INTO daily VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(keyId, day, feature, model) DO UPDATE SET calls=calls+1, tokens=tokens+excluded.tokens,
        cost=cost+excluded.cost, missingTokens=missingTokens+excluded.missingTokens, unpriced=unpriced+excluded.unpriced`);
    } catch {
      close();
      console.warn('[gemini-usage] usage storage unavailable');
    }
  }

  function record(key, feature, model, metadata) {
    if (!update || !key) return;
    try {
      const { tokens, cost, missingTokens, unpriced } = summarizeCall(feature, model, metadata);
      update.run(keyId(key), day(now()), feature, model, tokens, cost, missingTokens, unpriced);
    } catch {
      if (!incomplete) console.warn('[gemini-usage] usage write unavailable');
      incomplete = true;
    }
  }

  function report(key) {
    if (!db) return null;
    try {
      const today = now();
      const firstDay = day(new Date(today.getTime() - 6 * 86400000));
      const rows = key ? db.prepare(`SELECT day, feature, model, calls, tokens, cost, missingTokens, unpriced
        FROM daily WHERE keyId = ? AND day BETWEEN ? AND ? ORDER BY day DESC, feature, model`)
        .all(keyId(key), firstDay, day(today)) : [];
      return { firstDay, startedAt: db.prepare('SELECT started FROM tracking WHERE id = 1').get().started,
        incomplete, rows };
    } catch { return null; }
  }

  function close() {
    update = null;
    db?.close();
    db = null;
  }
  return { initialize, record, report, close };
}
const siteUsage = createUsageStore();
module.exports = { createUsageStore, summarizeCall, ...siteUsage };
