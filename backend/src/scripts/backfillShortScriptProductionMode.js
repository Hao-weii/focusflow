const { MongoClient, ObjectId } = require('mongodb');
const env = require('../config/env');

// 把沒有 productionMode 的舊短片腳本補成 avatar（2026-11-23 決策 Q5）。
// productionMode 是 recut 上線時才加的欄位；之前建立的腳本都是數位分身，程式一直把空值當成 avatar。
// 補完後程式就不必再靠「沒填就當數位分身」。
//
// 預設只列出會改哪幾筆（dry-run），不寫入；寫入要加 --apply，並附上 dry-run 看到的筆數，
// 筆數對不上就不寫，避免 dry-run 之後資料又變了。對 Shared Atlas 寫入前要有使用者明確授權。
//
//   npm run db:backfill-production-mode
//   npm run db:backfill-production-mode -- --apply --expected-count 14

const MISSING_FILTER = { $or: [{ productionMode: { $exists: false } }, { productionMode: null }, { productionMode: '' }] };

function parseArgs(argv) {
  const args = { apply: false, expectedCount: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--apply') { args.apply = true; continue; }
    if (token === '--expected-count') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 0) throw new Error('--expected-count must be a non-negative integer.');
      args.expectedCount = value;
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${token}`);
  }
  if (args.apply && args.expectedCount === null) throw new Error('--apply requires --expected-count from a fresh dry-run.');
  return args;
}

async function loadPlan(db) {
  const scripts = await db.collection('shortscripts')
    .find(MISSING_FILTER, { projection: { _id: 1, courseId: 1, topic: 1, status: 1, createdAt: 1 } })
    .sort({ createdAt: 1 })
    .toArray();
  return scripts.map((script) => ({
    scriptId: String(script._id),
    courseId: String(script.courseId || ''),
    topic: String(script.topic || '').slice(0, 40),
    status: script.status || null,
    createdAt: script.createdAt || null,
  }));
}

async function applyBackfill(db, plan, expectedCount) {
  if (plan.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} scripts but found ${plan.length}; run the dry-run again.`);
  }
  // 只改仍然沒有值的那幾筆，dry-run 之後被別人設定過的不覆蓋。
  const result = await db.collection('shortscripts').updateMany(
    { _id: { $in: plan.map((item) => new ObjectId(item.scriptId)) }, ...MISSING_FILTER },
    { $set: { productionMode: 'avatar' } },
  );
  const remaining = await db.collection('shortscripts').countDocuments(MISSING_FILTER);
  return { matched: result.matchedCount || 0, modified: result.modifiedCount || 0, remainingWithoutMode: remaining };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const client = new MongoClient(env.mongodbUri, { connectTimeoutMS: 15000, serverSelectionTimeoutMS: 15000, maxPoolSize: 1 });
  try {
    await client.connect();
    const db = client.db();
    const plan = await loadPlan(db);
    const result = args.apply ? await applyBackfill(db, plan, args.expectedCount) : null;
    console.log(JSON.stringify({
      database: db.databaseName,
      mode: args.apply ? 'apply' : 'dry-run',
      rule: 'shortscripts without productionMode → avatar',
      count: plan.length,
      plan,
      result,
    }, null, 2));
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('backfillShortScriptProductionMode failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { MISSING_FILTER, applyBackfill, loadPlan, parseArgs };
