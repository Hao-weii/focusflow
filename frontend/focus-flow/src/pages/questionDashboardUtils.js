export function formatHeatmapRange(startSec, endSec) {
  const clock = (seconds) => {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };
  return `${clock(startSec)}–${clock(endSec)}`;
}

export function heatmapBarPercent(count, max) {
  const value = Number(count) || 0;
  const peak = Number(max) || 0;
  if (value <= 0 || peak <= 0) return 0;
  return Math.max(8, Math.round((value / peak) * 100));
}
