const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { inspectMp4, frameTimes, parseLoudness } = require('../src/services/recutRenderInspect.service');

const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

describe('成品檢查（UX-31）', () => {
  it('每個剪接點取前後各一格，另取開頭與片尾', () => {
    assert.deepEqual(frameTimes(40, [10, 25]).map((f) => f.timeSec), [0.5, 9.6, 10.4, 24.6, 25.4, 37.5, 39.9]);
  });
  it('剪接點很多時最多取 24 格', () => {
    assert.equal(frameTimes(65, Array.from({ length: 30 }, (_, i) => i * 2 + 1)).length, 24);
  });
  it('從 ebur128 摘要讀出整體響度與峰值', () => {
    const stderr = '[Parsed_ebur128_0] Summary:\n\n  Integrated loudness:\n    I:         -16.2 LUFS\n\n  True peak:\n    Peak:       -1.4 dBFS';
    assert.deepEqual(parseLoudness(stderr), { integratedLufs: -16.2, truePeakDbtp: -1.4 });
  });
  it('實際 MP4 產生截圖總表、音波圖與響度，並清掉暫存檔', { skip: !hasFfmpeg && '未安裝 FFmpeg' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-test-'));
    const file = path.join(dir, 'clip.mp4');
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=720x1280:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', file]);
      const before = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('focusflow-inspect-')).length;
      const result = await inspectMp4(file, { cutTimes: [2, 4, 99] });
      assert.deepEqual(result.cutTimes, [2, 4]);
      assert.ok(Math.abs(result.durationSec - 6) < 0.2);
      assert.deepEqual(result.images.map((i) => i.name), ['frames', 'waveform']);
      for (const image of result.images) assert.equal(Buffer.from(image.data, 'base64').subarray(1, 4).toString(), 'PNG');
      assert.ok(Number.isFinite(result.loudness.integratedLufs));
      assert.equal(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('focusflow-inspect-')).length, before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
