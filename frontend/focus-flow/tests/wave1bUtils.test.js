import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCURACY_DEFINITION,
  HEATMAP_DEFINITION,
  formatAccuracy,
  quizFeedbackCopy,
  quizSeekSeconds,
  quizStateCopy,
  readQuizDeepLink,
} from '../src/pages/quizUtils.js';
import { toChineseErrorMessage } from '../src/utils/errorMessages.js';

describe('選擇題狀態', () => {
  it('names the empty, failed, and unpublished states', () => {
    assert.equal(quizStateCopy('no_transcript'), '這支影片還沒有逐字稿，無法產生測驗。');
    assert.equal(quizStateCopy('failed'), '測驗產生失敗。');
    assert.equal(quizStateCopy('not_published'), '這支影片還沒有已發布的測驗。');
    assert.equal(quizStateCopy('draft'), '這份測驗還是草稿，學生要等發布後才看得到。');
    assert.equal(quizFeedbackCopy({ correct: true }), '答對');
    assert.equal(quizFeedbackCopy({ correct: false }), '答錯');
    assert.equal(quizSeekSeconds({ startSec: 20 }), 20);
    assert.equal(quizSeekSeconds({ startSec: -1 }), null);
  });

  it('reads the website quiz link and formats accuracy as correct over answered', () => {
    assert.deepEqual(readQuizDeepLink('?courseId=course-1&videoId=video-1'), { courseId: 'course-1', videoId: 'video-1' });
    assert.equal(readQuizDeepLink('?courseId=course-1'), null);
    assert.equal(formatAccuracy(null), '尚未作答');
    assert.equal(formatAccuracy({ correct: 1, answered: 2 }), '1/2（50%）');
    assert.match(ACCURACY_DEFINITION, /第一次就答對/);
    assert.match(HEATMAP_DEFINITION, /答錯的測驗次數/);
    assert.equal(toChineseErrorMessage({ code: 'QUIZ_NOT_PUBLISHED', status: 409, message: 'Nope.' }), '這份測驗尚未發布。');
    assert.equal(toChineseErrorMessage({ code: 'QUIZ_INVALID', status: 422, message: 'Nope.' }), '題目、選項或時間點不正確，請調整後再儲存。');
  });
});
