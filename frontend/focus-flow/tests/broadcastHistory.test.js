import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MAX_ITEMS, addBroadcastHistory, readBroadcastHistory } from '../src/utils/broadcastHistory.js';

function memoryStorage() {
  const data = new Map();
  return { getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)) };
}

describe('管理員已發布公告的本機紀錄', () => {
  it('新發布的排在最前面，並記下送達人數', () => {
    const storage = memoryStorage();
    addBroadcastHistory('a1', { title: '第一則', content: '內容', recipientCount: 48 }, storage);
    addBroadcastHistory('a1', { title: '第二則', content: '內容', urgent: true, recipientCount: 47 }, storage);
    const list = readBroadcastHistory('a1', storage);
    assert.deepEqual(list.map((item) => item.title), ['第二則', '第一則']);
    assert.equal(list[0].urgent, true);
    assert.equal(list[1].recipientCount, 48);
  });

  it('不同管理員的紀錄分開存', () => {
    const storage = memoryStorage();
    addBroadcastHistory('a1', { title: 'A', content: 'x' }, storage);
    assert.equal(readBroadcastHistory('a2', storage).length, 0);
  });

  it('最多保留上限筆數', () => {
    const storage = memoryStorage();
    for (let i = 0; i < MAX_ITEMS + 5; i += 1) addBroadcastHistory('a1', { title: `第${i}則`, content: 'x' }, storage);
    assert.equal(readBroadcastHistory('a1', storage).length, MAX_ITEMS);
  });

  it('資料壞掉或無法存取時回傳空清單、不丟錯', () => {
    assert.deepEqual(readBroadcastHistory('a1', { getItem: () => '{bad json' }), []);
    assert.deepEqual(readBroadcastHistory('a1', { getItem: () => { throw new Error('blocked'); } }), []);
    const blocked = { getItem: () => null, setItem: () => { throw new Error('blocked'); } };
    assert.equal(addBroadcastHistory('a1', { title: 'A', content: 'x' }, blocked).length, 1);
  });
});
