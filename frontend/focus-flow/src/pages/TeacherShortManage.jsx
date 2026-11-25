import { useCallback, useEffect, useState } from 'react';
import '../styles/recut.css';
import * as api from '../services/recut.js';
import { UNPUBLISH_YOUTUBE_TEXT, listAssets, unpublishAsset } from '../services/shortScript.js';
import { MANAGE_REFRESH_MS, MODE_TEXT, SHORT_GROUPS, formatAgo, groupIcon, isReturnedTopic, recutErrorText, sortManageItems, toManageItem } from '../services/recutFlow.js';
import { requestNewShort, requestOpenScript } from '../utils/scriptDeepLink.js';
import useVisiblePolling from '../hooks/useVisiblePolling';
import { Ic } from '../components/Icons';
import { RecutConsentManager } from './RecutConsent';
import { ConfirmDialog, SheetDialog } from './recutUi';
import { SHORT_STUDIO_PAGE } from './TeacherShortStudio';

const ALL_COURSES = '';
const EMPTY_TEXT = { mine: '沒有等你處理的短片', waiting: '沒有處理中的短片', done: '還沒有上架的短片', unpublished: '沒有下架的短片', closed: '沒有不做的短片' };

async function fetchManageData() {
  const list = await api.listCourses();
  const perCourse = await Promise.all(list.map(async (course) => {
    const [scripts, assets] = await Promise.all([api.listScripts(course._id), listAssets(course._id).catch(() => [])]);
    return scripts.filter((script) => !isReturnedTopic(script)).map((script) => toManageItem(script, course, assets));
  }));
  return { list, rows: sortManageItems(perCourse.flat()) };
}

function formatDate(value) {
  const time = Date.parse(value || '');
  if (!Number.isFinite(time)) return '';
  const d = new Date(time);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

// 日期欄：已上架寫上架日、已下架寫下架日，其他寫最後更新（與 YouTube Studio 的日期欄同樣附一行說明）。
function dateCell(item) {
  if (item.bucket === 'done' && item.publishedAt) return { date: formatDate(item.publishedAt), note: '上架日期' };
  if (item.bucket === 'unpublished' && item.archivedAt) return { date: formatDate(item.archivedAt), note: '下架日期' };
  return { date: formatAgo(item.updatedAt), note: '最後更新' };
}

// 縮圖：短片是直式，9:16 框配 object-fit: cover，YouTube 的 4:3 縮圖剛好裁掉兩側黑邊。
// 沒有縮圖（還沒傳上 YouTube）或載入失敗時顯示佔位框。
function ShortThumb({ src }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return <span className="rc-thumb rc-thumb-empty" aria-hidden="true"><Ic n="film" s={18} /></span>;
  }
  return (
    <span className="rc-thumb" aria-hidden="true">
      <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
    </span>
  );
}

// 短影片管理：版面比照 YouTube Studio 的「頻道內容」——上方狀態分頁、篩選列（課程）、
// 下方表格列出短片縮圖、狀態、課程、日期與動作。已上架的短片可在這裡下架。
export default function TeacherShortManage({ onNav }) {
  const [courses, setCourses] = useState([]);
  const [items, setItems] = useState(null);
  const [error, setError] = useState('');
  const [bucket, setBucket] = useState('mine');
  const [courseFilter, setCourseFilter] = useState(ALL_COURSES);
  const [consentOpen, setConsentOpen] = useState(false);
  const [unpublishTarget, setUnpublishTarget] = useState(null);
  const [unpublishing, setUnpublishing] = useState(false);
  const [notice, setNotice] = useState(null);

  const apply = useCallback(({ list, rows }) => {
    setCourses(list);
    setItems(rows);
    setError('');
  }, []);
  const load = useCallback(() => fetchManageData().then(apply), [apply]);

  useEffect(() => {
    let alive = true;
    fetchManageData()
      .then((data) => { if (alive) apply(data); })
      .catch((err) => { if (alive) { setError(recutErrorText(err)); setItems([]); } });
    return () => { alive = false; };
  }, [apply]);

  const hasWaiting = Boolean(items?.some((item) => item.bucket === 'waiting'));
  useVisiblePolling(() => { load().catch(() => {}); }, MANAGE_REFRESH_MS, hasWaiting);

  const open = (item) => {
    requestOpenScript({ scriptId: item.scriptId, courseId: item.courseId, page: SHORT_STUDIO_PAGE });
    onNav?.(SHORT_STUDIO_PAGE);
  };
  const createNew = () => {
    const only = courses.length === 1 ? courses[0]._id : courseFilter;
    requestNewShort({ page: SHORT_STUDIO_PAGE, courseId: only || '' });
    onNav?.(SHORT_STUDIO_PAGE);
  };

  const confirmUnpublish = async () => {
    const target = unpublishTarget;
    if (!target?.assetId) return;
    setUnpublishing(true);
    try {
      const result = await unpublishAsset(target.assetId, target.generationVersion);
      setNotice({ tone: result?.youtube === 'action_required' ? 'warn' : 'ok', text: `「${target.question}」${UNPUBLISH_YOUTUBE_TEXT[result?.youtube] || UNPUBLISH_YOUTUBE_TEXT.not_linked}` });
    } catch (err) {
      setNotice({ tone: 'error', text: recutErrorText(err) });
    } finally {
      setUnpublishing(false);
      setUnpublishTarget(null);
      load().catch(() => {});
    }
  };

  // 已下架但 YouTube 還不是私人：同一支成品、同一版次再送一次下架，後端只重試改私人。
  const retryPrivacy = async (item) => {
    setUnpublishing(true);
    try {
      const result = await unpublishAsset(item.assetId, item.generationVersion);
      setNotice({ tone: result?.youtube === 'action_required' ? 'warn' : 'ok', text: result?.youtube === 'private'
        ? `「${item.question}」的 YouTube 影片已改為私人。`
        : `「${item.question}」的 YouTube 影片仍未改為私人，請稍後再試或請管理員處理。` });
    } catch (err) {
      setNotice({ tone: 'error', text: recutErrorText(err) });
    } finally {
      setUnpublishing(false);
      load().catch(() => {});
    }
  };

  const multiCourse = courses.length > 1;
  // 功能未開放是正常狀態，不是錯誤：只說明一句，不顯示空清單與製作按鈕。
  const featureOff = error === recutErrorText({ status: 404, code: 'NOT_FOUND' });
  const ready = items !== null && !featureOff && courses.length > 0;

  const inCourse = (items || []).filter((item) => !courseFilter || item.courseId === String(courseFilter));
  const rows = inCourse.filter((item) => item.bucket === bucket);

  return (
    <div className="rc rc-manage">
      <div className="rc-main">
        {/* 頁名在頂欄；這裡補一個給螢幕報讀器的頁面標題。 */}
        <h1 className="rc-visually-hidden">短影片管理</h1>
        {ready && (
          <>
            <div className="rc-toolbar">
              {/* 狀態分頁比照 YouTube Studio 的內容分頁：底線標示目前分頁。 */}
              <div className="rc-tabs rc-tabs-line" role="tablist" aria-label="短片狀態">
                {SHORT_GROUPS.map((group) => {
                  const count = inCourse.filter((item) => item.bucket === group.bucket).length;
                  return (
                    <button key={group.bucket} type="button" role="tab" id={`rc-tab-${group.bucket}`} className="rc-tab"
                      aria-selected={bucket === group.bucket} aria-controls="rc-manage-rows" data-tone={group.bucket}
                      onClick={() => setBucket(group.bucket)}>
                      <span className="rc-tab-icon" aria-hidden="true"><Ic n={groupIcon(group.bucket)} s={15} /></span>
                      {group.title}<span className="rc-tab-count">{count}</span>
                    </button>
                  );
                })}
              </div>
              <div className="rc-toolbar-end">
                <button type="button" className="rc-btn rc-btn-outline" onClick={() => setConsentOpen(true)}>授權</button>
                <button type="button" className="rc-btn rc-btn-primary rc-manage-new" onClick={createNew}>
                  <span aria-hidden="true"><Ic n="plus" s={16} /></span>製作新短片
                </button>
              </div>
            </div>
            {/* 篩選列：比照 YouTube Studio 的「篩選器」，目前只提供課程。 */}
            <div className="rc-filterbar">
              <span className="rc-filterbar-label"><Ic n="filter" s={18} />篩選器</span>
              {multiCourse ? (
                <select className="rc-select rc-select-compact rc-filter-chip" aria-label="課程篩選" value={courseFilter} onChange={(event) => setCourseFilter(event.target.value)}>
                  <option value={ALL_COURSES}>課程：全部</option>
                  {courses.map((course) => <option key={course._id} value={course._id}>課程：{course.title}</option>)}
                </select>
              ) : (
                <span className="rc-filter-static">課程：{courses[0]?.title}</span>
              )}
              {courseFilter && (
                <button type="button" className="rc-btn-text" onClick={() => setCourseFilter(ALL_COURSES)}>清除</button>
              )}
            </div>
          </>
        )}
        {items === null && <p className="rc-reason">載入中…</p>}
        {error && <p className={featureOff ? 'rc-reason rc-reason-start' : 'rc-error'} role={featureOff ? 'status' : 'alert'}>{error}</p>}
        {notice && (
          <p className={notice.tone === 'error' ? 'rc-error' : 'rc-manage-notice'} data-tone={notice.tone} role={notice.tone === 'error' ? 'alert' : 'status'}>
            {notice.text}
            <button type="button" className="rc-btn-text" onClick={() => setNotice(null)}>關閉</button>
          </p>
        )}
        {ready && (
          <div id="rc-manage-rows" role="tabpanel" aria-labelledby={`rc-tab-${bucket}`} className="rc-inbox">
            {!rows.length && <p className="rc-empty">{EMPTY_TEXT[bucket]}</p>}
            {rows.length > 0 && (
              <table className="rc-short-table">
                <thead>
                  <tr>
                    <th scope="col">短片</th>
                    <th scope="col">狀態</th>
                    <th scope="col" className="rc-col-course">課程</th>
                    <th scope="col" className="rc-col-date">日期</th>
                    <th scope="col"><span className="rc-visually-hidden">動作</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((item) => {
                    const when = dateCell(item);
                    const canUnpublish = item.bucket === 'done' && Boolean(item.assetId);
                    return (
                      <tr key={item.scriptId}>
                        <td>
                          <div className="rc-short-cell">
                            <ShortThumb src={item.thumbnail} />
                            <div className="rc-short-text">
                              <button type="button" className="rc-short-title" onClick={() => open(item)}>{item.question}</button>
                              <span className="rc-inbox-meta">{MODE_TEXT[item.mode]}</span>
                            </div>
                          </div>
                        </td>
                        <td>
                          <span className="rc-short-state"><span className="rc-dot" data-tone={item.tone} aria-hidden="true" />{item.label}</span>
                        </td>
                        <td className="rc-col-course"><span className="rc-inbox-meta">{item.courseTitle}</span></td>
                        <td className="rc-col-date">
                          <span className="rc-short-date">{when.date}</span>
                          <span className="rc-inbox-meta">{when.note}</span>
                        </td>
                        <td>
                          <div className="rc-short-actions">
                            {item.youtubeUrl && ['done', 'unpublished'].includes(item.bucket) && (
                              <a className="rc-btn-text" href={item.youtubeUrl} target="_blank" rel="noreferrer">觀看</a>
                            )}
                            {canUnpublish && (
                              <button type="button" className="rc-btn rc-btn-danger rc-btn-sm" onClick={() => setUnpublishTarget(item)}>下架</button>
                            )}
                            {item.bucket === 'unpublished' && item.privacyPending && item.assetId && (
                              <button type="button" className="rc-btn rc-btn-outline rc-btn-sm" disabled={unpublishing}
                                title="YouTube 影片還沒改成私人，再試一次" onClick={() => retryPrivacy(item)}>重試 YouTube</button>
                            )}
                            {item.bucket === 'mine' ? (
                              <button type="button" className="rc-inbox-status" data-tone="mine" onClick={() => open(item)}>{item.status}</button>
                            ) : (
                              <button type="button" className="rc-btn-text" onClick={() => open(item)}>開啟</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
      {courses.length > 0 && (
        <SheetDialog open={consentOpen} title="授權" onClose={() => setConsentOpen(false)}>
          {consentOpen && <RecutConsentManager courses={courses} titled={false} />}
        </SheetDialog>
      )}
      <ConfirmDialog open={Boolean(unpublishTarget)} title="下架這支短片？" confirmLabel="下架" danger busy={unpublishing}
        onConfirm={confirmUnpublish} onClose={() => { if (!unpublishing) setUnpublishTarget(null); }}>
        <p className="rc-dialog-text">「{unpublishTarget?.question}」會立刻從學生短片牆移除，YouTube 影片改為私人。審核紀錄與影片檔都會保留。</p>
      </ConfirmDialog>
    </div>
  );
}
