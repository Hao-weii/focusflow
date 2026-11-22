const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUsageStore, summarizeCall } = require('../src/services/geminiUsage.service');

test('paid standard rates separate cached and thinking tokens without double-counting', () => {
  const usage = summarizeCall('answer', 'gemini-3.5-flash', {
    promptTokenCount: 1000, cachedContentTokenCount: 100, candidatesTokenCount: 80, thoughtsTokenCount: 20, totalTokenCount: 1100,
  });
  assert.deepEqual(usage, { tokens: 1100, cost: 0.002265, missingTokens: 0, unpriced: 0 });
  assert.equal(summarizeCall('embedding', 'gemini-embedding-2', { promptTokenCount: 100 }).cost, 0.00002);
  assert.equal(summarizeCall('answer', 'other', { promptTokenCount: 10, candidatesTokenCount: 2 }).unpriced, 1);
  assert.equal(summarizeCall('answer', 'gemini-3.5-flash', {}).missingTokens, 1);
});

test('SQLite groups by Taiwan day, keeps missing usage and persists per-key totals across restarts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-usage-'));
  const file = path.join(dir, 'metrics.sqlite');
  let now = new Date('2026-11-21T15:59:59Z');
  const meter = createUsageStore(() => now);
  t.after(() => { meter.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  meter.initialize(file);
  const usage = { promptTokenCount: 100, candidatesTokenCount: 20 };
  meter.record('first-key', 'answer', 'gemini-3.5-flash', usage);
  meter.record('first-key', 'answer', 'gemini-3.5-flash', undefined);
  now = new Date('2026-11-21T16:00:00Z');
  meter.record('other-key', 'answer', 'gemini-3.5-flash', usage);
  meter.record('first-key', 'recut', 'unknown-model', usage);
  meter.close();
  meter.initialize(file);
  const report = meter.report('first-key');
  assert.equal(report.startedAt, '2026-11-21T15:59:59.000Z');
  assert.deepEqual(report.rows.map((r) => [r.day, r.feature, r.calls, r.tokens, r.unpriced]), [
    ['2026-11-22', 'recut', 1, 120, 1], ['2026-11-21', 'answer', 2, 120, 1],
  ]);
  assert.equal(meter.report('other-key').rows.length, 1);
  assert.equal(meter.report('').rows.length, 0);
  assert.equal(fs.readFileSync(file).includes('first-key'), false);
  now = new Date('2026-11-28T08:00:00Z');
  assert.deepEqual(meter.report('first-key').rows.map((r) => r.day), ['2026-11-22']);
});
