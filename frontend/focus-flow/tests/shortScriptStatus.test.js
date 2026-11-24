import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deriveDisplayStatus, findScriptAsset } from '../src/services/shortScriptStatus.js';

const script = (status, extra = {}) => ({ _id: 's1', status, ...extra });
const asset = (extra = {}) => ({
  id: 'a1', sourceScriptId: 's1', status: 'draft', reviewStatus: 'pending', upload: { status: 'uploaded', retrySafe: false }, ...extra,
});
const keyOf = (s, assets = []) => deriveDisplayStatus(s, assets).key;

describe('教師看到的腳本狀態', () => {
  it('依腳本狀態直接對應：待生成、需修改、已上架、已否決', () => {
    assert.equal(keyOf(script('evidence_ready')), 'to_generate');
    assert.equal(keyOf(script('changes_requested'), [asset()]), 'changes_requested');
    assert.equal(keyOf(script('approved'), [asset({ status: 'published' })]), 'published');
    assert.equal(keyOf(script('dismissed')), 'dismissed');
  });

  it('generated 沒有成品時要先核准腳本', () => {
    assert.equal(keyOf(script('generated')), 'to_approve');
    assert.equal(keyOf(script('generated'), [asset({ sourceScriptId: 'other' })]), 'to_approve');
  });

  it('腳本核准後沒有成品時是待拍攝上傳', () => {
    assert.equal(keyOf(script('script_approved')), 'to_film');
    assert.equal(keyOf(script('script_approved'), [asset({ status: 'archived' })]), 'to_film');
  });

  it('核准後成品因聲音、畫面、字幕退回時，腳本維持已核准、等重新傳回', () => {
    assert.equal(keyOf(script('script_approved'), [asset({ reviewStatus: 'rejected' })]), 'asset_rejected');
  });

  it('generated 的成品傳送中（含剛建立、狀態還是空的）', () => {
    assert.equal(keyOf(script('generated'), [asset({ upload: { status: 'uploading' } })]), 'uploading');
    assert.equal(keyOf(script('generated'), [asset({ upload: { status: null } })]), 'uploading');
  });

  it('上傳失敗依 retrySafe 分成可重試與需管理員確認', () => {
    const retry = deriveDisplayStatus(script('generated'), [asset({ upload: { status: 'failed', retrySafe: true } })]);
    assert.equal(retry.key, 'upload_failed');
    assert.equal(retry.group, 'action');
    const admin = deriveDisplayStatus(script('generated'), [asset({ upload: { status: 'failed', retrySafe: false } })]);
    assert.equal(admin.key, 'upload_needs_admin');
    assert.equal(admin.group, 'waiting');
  });

  it('已傳上 YouTube 且待審核時是待審核', () => {
    assert.equal(keyOf(script('generated'), [asset()]), 'in_review');
  });

  it('審核通過但影片還沒傳完時有各自的標示；核准腳本前上傳又被退回的舊資料要先核准', () => {
    assert.equal(keyOf(script('generated'), [asset({ reviewStatus: 'approved' })]), 'approved_waiting_upload');
    assert.equal(keyOf(script('generated'), [asset({ reviewStatus: 'rejected' })]), 'to_approve');
  });

  it('封存的成品不算；有未上架的新一代時優先看它', () => {
    assert.equal(keyOf(script('generated'), [asset({ status: 'archived' })]), 'to_approve');
    const assets = [asset({ id: 'old', status: 'published' }), asset({ id: 'new', upload: { status: 'uploading' } })];
    assert.equal(findScriptAsset('s1', assets).id, 'new');
  });
});
