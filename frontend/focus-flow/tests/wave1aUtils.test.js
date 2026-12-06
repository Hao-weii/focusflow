import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatSummaryClock, summarySeekSeconds, summaryStateCopy } from '../src/pages/summaryUtils.js';
import { formatHeatmapRange, heatmapBarPercent } from '../src/pages/questionDashboardUtils.js';
import { isAnswerRating, ratingLabel } from '../src/pages/answerRatingUtils.js';
import { toChineseErrorMessage } from '../src/utils/errorMessages.js';

describe('影片重點', () => {
  it('formats a timestamp and only seeks a real time', () => {
    assert.equal(formatSummaryClock(75), '1:15');
    assert.equal(summarySeekSeconds({ startSec: 12.5 }), 12.5);
    assert.equal(summarySeekSeconds({ startSec: -1 }), null);
    assert.equal(summaryStateCopy('no_transcript'), '這支影片還沒有逐字稿，無法產生重點。');
    assert.equal(summaryStateCopy('failed'), '重點整理產生失敗。');
  });
});

describe('提問熱度', () => {
  it('labels a bin and scales the bar from the busiest bin', () => {
    assert.equal(formatHeatmapRange(10, 20), '0:10–0:20');
    assert.equal(heatmapBarPercent(0, 4), 0);
    assert.equal(heatmapBarPercent(4, 4), 100);
    assert.equal(heatmapBarPercent(1, 4), 25);
  });
});

describe('回答評價', () => {
  it('names the two ratings', () => {
    assert.equal(ratingLabel('helpful'), '有幫助');
    assert.equal(ratingLabel('not_helpful'), '沒幫助');
    assert.equal(isAnswerRating('helpful'), true);
    assert.equal(isAnswerRating('maybe'), false);
    assert.equal(toChineseErrorMessage({ code: 'ANSWER_RATING_FORBIDDEN', status: 403, message: 'Nope.' }), '只能評價自己的提問。');
  });
});
