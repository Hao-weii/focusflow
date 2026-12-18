'use strict';
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const env = require('../config/env');
const AppError = require('../utils/appError');

// 讓教師的 agent 看見自己剪出的成品（短影片決策 UX-31）：每個剪接點前後的畫面、整段音波（紅線為剪接點）
// 與整體響度。只讀已渲染的 MP4，暫存檔用完即刪。
const run = promisify(execFile);
const FRAME_WIDTH = 180;
const MAX_FRAMES = 24;
const COLUMNS = 6;
const WAVE_SIZE = { width: 1200, height: 160 };
const round = (v) => Math.round(v * 100) / 100;

function frameTimes(durationSec, cutTimes) {
  const last = Math.max(0, durationSec - 0.1);
  const times = [{ timeSec: Math.min(0.5, last), label: '開頭' }];
  for (const [i, cut] of cutTimes.entries()) {
    times.push({ timeSec: Math.max(0, cut - 0.4), label: `剪接點 ${i + 1} 前` }, { timeSec: Math.min(last, cut + 0.4), label: `剪接點 ${i + 1} 後` });
  }
  times.push({ timeSec: Math.max(0, durationSec - 2.5), label: '片尾前' }, { timeSec: last, label: '最後一格' });
  return times.slice(0, MAX_FRAMES).map((t, index) => ({ index: index + 1, ...t, timeSec: round(t.timeSec) }));
}

function parseLoudness(stderr) {
  const summary = String(stderr).split('Summary:').at(-1) || '';
  const integrated = /I:\s*(-?[\d.]+)\s*LUFS/.exec(summary);
  const peak = /Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary);
  return { integratedLufs: integrated ? Number(integrated[1]) : null, truePeakDbtp: peak && peak[1] !== '-inf' ? Number(peak[1]) : null };
}

async function inspectMp4(filePath, { cutTimes = [], runner = run, ffmpeg = env.recutFfmpeg, ffprobe = env.recutFfprobe } = {}) {
  const call = (binary, args) => runner(binary, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const probe = JSON.parse((await call(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', filePath])).stdout);
  const durationSec = Number(probe.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new AppError('成品長度無法讀取。', 422, 'RECUT_RENDER_UNREADABLE');
  const cuts = cutTimes.filter((t) => t > 0 && t < durationSec);
  const frames = frameTimes(durationSec, cuts);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'focusflow-inspect-'));
  try {
    for (const frame of frames) {
      await call(ffmpeg, ['-nostdin', '-v', 'error', '-ss', String(frame.timeSec), '-i', filePath, '-frames:v', '1',
        '-vf', `scale=${FRAME_WIDTH}:-2`, '-y', path.join(directory, `f${String(frame.index).padStart(3, '0')}.png`)]);
    }
    const rows = Math.ceil(frames.length / COLUMNS);
    const sheet = path.join(directory, 'sheet.png');
    await call(ffmpeg, ['-nostdin', '-v', 'error', '-framerate', '1', '-start_number', '1', '-i', path.join(directory, 'f%03d.png'),
      '-vf', `tile=${COLUMNS}x${rows}:padding=4:margin=4:color=0x202020`, '-frames:v', '1', '-y', sheet]);
    const wave = path.join(directory, 'wave.png');
    const marks = cuts.map((t) => `drawbox=x=${Math.round((t / durationSec) * WAVE_SIZE.width)}:y=0:w=2:h=${WAVE_SIZE.height}:color=red@0.9:t=fill`);
    await call(ffmpeg, ['-nostdin', '-v', 'error', '-i', filePath, '-filter_complex',
      `[0:a]showwavespic=s=${WAVE_SIZE.width}x${WAVE_SIZE.height}:colors=0x7fd0ff[w];color=c=0x202020:s=${WAVE_SIZE.width}x${WAVE_SIZE.height}[b];`
        + ['[b][w]overlay=format=auto', ...marks].join(','), '-frames:v', '1', '-y', wave]);
    const { stderr } = await call(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', filePath, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
    return {
      durationSec: round(durationSec), cutTimes: cuts.map(round), frames, loudness: parseLoudness(stderr),
      images: [{ name: 'frames', mimeType: 'image/png', data: (await fs.readFile(sheet)).toString('base64') },
        { name: 'waveform', mimeType: 'image/png', data: (await fs.readFile(wave)).toString('base64') }],
    };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

// 剪接點以渲染時的時間軸計算（解析後每段的輸出起點），與渲染程式一致。
function outputCutTimes(version, source) {
  const { resolveSentencePlan } = require('../../../short_render/src/plan/sentences');
  const resolved = resolveSentencePlan(version.plan, { sentences: source.sentences }).resolved;
  return (resolved?.clips || []).slice(1).map((clip) => clip.outStart);
}

async function inspectCurrentRender({ user, scriptId }, { inspect = inspectMp4 } = {}) {
  const { loadForManage } = require('./recut.service');
  const { recutSnapshot } = require('./recutState.service');
  const { inspectLocalUploadFile } = require('../utils/localVideoSource');
  const script = await loadForManage({ user, scriptId });
  const state = recutSnapshot(script);
  if (!state.currentAssetId || !state.currentVersionId) throw new AppError('還沒有渲染完成的成品。', 409, 'RECUT_RENDER_UNAVAILABLE');
  const asset = await require('../models/shortAsset.model').findById(state.currentAssetId).lean();
  const version = await require('../models/recutVersion.model').findById(state.currentVersionId).lean();
  const source = version && await require('../models/recutSource.model').findById(version.sourceId).lean();
  let file = null;
  try { file = asset?.filePath && inspectLocalUploadFile(asset.filePath); } catch { file = null; }
  if (!file?.safe || !file.exists || !version?.plan || !source) throw new AppError('成品檔案已不在主機上，無法檢視。', 409, 'RECUT_RENDER_UNAVAILABLE');
  const result = await inspect(file.localPath, { cutTimes: outputCutTimes(version, source) });
  return { scriptId: String(script._id), versionId: String(version._id), assetId: String(asset._id), state: state.state, ...result };
}

module.exports = { inspectMp4, inspectCurrentRender, frameTimes, parseLoudness, outputCutTimes };
