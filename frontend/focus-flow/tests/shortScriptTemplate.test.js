import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { REMOVAL_IMPACT, arrangeShots, renderScriptMarkdown, shotSeconds } from '../src/services/shortScriptTemplate.js';

const BEATS = [
  ['hook', '0:00–0:03'], ['context', '0:03–0:08'], ['reveal', '0:08–0:13'], ['reversal', '0:13–0:19'],
  ['evidence', '0:19–0:23'], ['climax', '0:23–0:27'], ['conclusion', '0:27–0:29'], ['ending', '0:29–0:30'],
];
const shots = (overrides = {}) => BEATS.map(([arcRole, timeRange], index) => ({
  shotNo: index + 1, arcRole, timeRange, narration: `第 ${index + 1} 句`, subtitle: `字卡 ${index + 1}`, basedOn: ['c1'],
  ...(overrides[index + 1] || {}),
}));

describe('數位分身逐句改稿的時間重排', () => {
  it('每一句的秒數從原本的時間範圍算出來', () => {
    assert.equal(shotSeconds({ timeRange: '0:03–0:08' }), 5);
    assert.equal(shotSeconds({ timeRange: '看不懂' }), 0);
  });

  it('沒有移除時總長 30 秒、時間不變', () => {
    const { shots: arranged, totalSeconds } = arrangeShots(shots());
    assert.equal(totalSeconds, 30);
    assert.equal(arranged[3].displayRange, '0:13–0:19');
  });

  it('移除的句子沒有時間，後面的句子往前接', () => {
    const { shots: arranged, totalSeconds } = arrangeShots(shots({ 2: { removed: true } }));
    assert.equal(totalSeconds, 25);
    assert.equal(arranged[1].displayRange, null);
    assert.equal(arranged[2].displayRange, '0:03–0:08');
  });

  it('只有開場提問、反轉、揭曉答案、結論被移除時要說明影響', () => {
    assert.deepEqual(Object.keys(REMOVAL_IMPACT).sort(), ['climax', 'conclusion', 'hook', 'reversal']);
  });
});

describe('下載給教授的腳本', () => {
  const script = { _id: 's1', courseId: 'c', topic: 'OpenCV 是什麼', evidence: [] };

  it('不含老師移除的句子，拍數與影片長度跟著改', () => {
    const version = { versionNo: 1, payload: { shots: shots({ 6: { removed: true, narration: '被刪掉的揭曉' } }), visualMetaphorOptions: [{ label: '光點' }] } };
    const markdown = renderScriptMarkdown(script, version);
    assert.doesNotMatch(markdown, /被刪掉的揭曉/);
    assert.match(markdown, /## 5\. 分鏡（7 拍/);
    assert.match(markdown, /影片長度\*\*：約 26 秒/);
    assert.match(markdown, /鏡 07｜結論・收束重述（0:23–0:25）/);
  });

  it('視覺隱喻固定用第一個，老師不用選', () => {
    const version = { versionNo: 1, payload: { shots: shots(), visualMetaphorOptions: [{ label: '光點' }, { label: '水流' }] } };
    const markdown = renderScriptMarkdown(script, version);
    assert.match(markdown, /## 4\. 視覺概念：光點/);
    assert.doesNotMatch(markdown, /水流/);
  });
});
