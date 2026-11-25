import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BUCKET_ORDER, SHORT_GROUPS, manageAsset, shortThumbnail, sortManageItems, toManageItem } from '../src/services/recutFlow.js';
import { workerState, youtubeStudioUrl } from '../src/services/recutOps.js';
import { isValidSubPage } from '../src/components/navigationConfig.js';

const recutPublished = { _id: 's1', courseId: 'c1', productionMode: 'recut', recut: { state: 'published' }, topic: '主題' };
const asset = (extra) => ({ id: 'a1', sourceScriptId: 's1', status: 'published', generationVersion: 2, youtubeVideoId: 'yt1', createdAt: '2026-11-01T00:00:00Z', ...extra });

describe('短影片管理：下架與縮圖', () => {
  it('已上架的短片帶出成品 ID、版次與縮圖，供下架使用', () => {
    const item = toManageItem(recutPublished, { title: '課' }, [asset({ publishedAt: '2026-11-02T00:00:00Z' })]);
    assert.equal(item.bucket, 'done');
    assert.equal(item.assetId, 'a1');
    assert.equal(item.generationVersion, 2);
    assert.equal(item.thumbnail, 'https://i.ytimg.com/vi/yt1/hqdefault.jpg');
    assert.equal(item.publishedAt, '2026-11-02T00:00:00Z');
  });

  it('成品被手動下架後歸到「已下架」，YouTube 已私人時不再提供動作', () => {
    const archivedAt = '2026-11-20T00:00:00Z';
    const item = toManageItem(recutPublished, null, [asset({ status: 'archived', archiveReason: 'manual_unpublish', archivedAt, privacyStatus: 'private' })]);
    assert.equal(item.bucket, 'unpublished');
    assert.equal(item.label, '已下架');
    assert.equal(item.assetId, null);
    assert.equal(item.archivedAt, archivedAt);
    assert.equal(item.thumbnail, 'https://i.ytimg.com/vi/yt1/hqdefault.jpg');
  });

  it('還有其他學生看得到的成品時仍算已上架', () => {
    const item = toManageItem(recutPublished, null, [
      asset({ id: 'old', status: 'archived', archiveReason: 'manual_unpublish' }),
      asset({ id: 'new', createdAt: '2026-11-10T00:00:00Z' }),
    ]);
    assert.equal(item.bucket, 'done');
    assert.equal(item.assetId, 'new');
  });

  it('授權撤回封存的成品不算手動下架', () => {
    const item = toManageItem(recutPublished, null, [asset({ status: 'archived', archiveReason: null })]);
    assert.equal(item.bucket, 'done');
    assert.equal(item.assetId, null);
  });

  it('沒有成品或沒有 YouTube 影片時縮圖為 null（畫面放佔位框）', () => {
    assert.equal(toManageItem(recutPublished, null, []).thumbnail, null);
    assert.equal(shortThumbnail({ youtubeVideoId: null }), null);
    assert.equal(shortThumbnail({ thumbnail: 'https://example.test/t.jpg', youtubeVideoId: 'x' }), 'https://example.test/t.jpg');
    assert.equal(manageAsset('s1', []).current, null);
  });

  it('已下架分頁排在已上架之後、不做了之前', () => {
    assert.deepEqual(SHORT_GROUPS.map((group) => group.bucket), ['mine', 'waiting', 'done', 'unpublished', 'closed']);
    assert.ok(BUCKET_ORDER.done < BUCKET_ORDER.unpublished && BUCKET_ORDER.unpublished < BUCKET_ORDER.closed);
    const sorted = sortManageItems([{ bucket: 'closed' }, { bucket: 'unpublished' }, { bucket: 'done' }]);
    assert.deepEqual(sorted.map((item) => item.bucket), ['done', 'unpublished', 'closed']);
  });
});

describe('短片維運（管理員）', () => {
  it('工作機狀態：撤銷 > 製作中 > 暫停 > 接單中', () => {
    assert.equal(workerState({ isActive: false, accepting: true, activeJobId: 'j' }).key, 'revoked');
    assert.equal(workerState({ isActive: true, accepting: false, activeJobId: 'j' }).key, 'busy');
    assert.equal(workerState({ isActive: true, accepting: false }).key, 'paused');
    assert.equal(workerState({ isActive: true, accepting: true }).key, 'idle');
  });

  it('YouTube Studio 連結與頁面路由', () => {
    assert.equal(youtubeStudioUrl('abc'), 'https://studio.youtube.com/video/abc/edit');
    assert.equal(youtubeStudioUrl(null), null);
    assert.ok(isValidSubPage('admin', 'shortOps'));
    assert.ok(!isValidSubPage('teacher', 'shortOps'));
  });
});

describe('已下架但 YouTube 還不是私人', () => {
  it('可用同一支成品重試改私人；已是私人或沒有 YouTube 影片時不提供', () => {
    const pending = toManageItem(recutPublished, null, [asset({ status: 'archived', archiveReason: 'manual_unpublish', privacyStatus: 'unlisted' })]);
    assert.equal(pending.privacyPending, true);
    assert.equal(pending.assetId, 'a1');
    assert.equal(pending.generationVersion, 2);
    const done = toManageItem(recutPublished, null, [asset({ status: 'archived', archiveReason: 'manual_unpublish', privacyStatus: 'private' })]);
    assert.equal(done.privacyPending, false);
    assert.equal(done.assetId, null);
    const noYoutube = toManageItem(recutPublished, null, [asset({ status: 'archived', archiveReason: 'manual_unpublish', youtubeVideoId: null })]);
    assert.equal(noYoutube.privacyPending, false);
  });
});
