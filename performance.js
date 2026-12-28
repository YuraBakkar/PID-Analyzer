// Betaflight Blackbox. All metrics use full-rate data, plots retain a preview.
export function isDLowpass(header) {
  if (header.fwType === 'INAV') return false;
  return header.debug_mode === 'D_LPF' ||
    (header.debug_mode === '63' && /Betaflight (4\.[345]|2025\.12|2026\.6)\./i.test(header.version));
}

function preview(time, read) {
  const points = [];
  const stride = Math.ceil(time.length / 4000);
  for (let i = 0; i < time.length; i += stride) points.push([time[i] - time[0], read(i)]);
  return points;
}

export function motors(rows, index, header) {
  const columns = Object.keys(index).filter(key => /^motor\[\d+\]$/.test(key));
  if (!columns.length) return null;
  const [min, max] = (header.motorOutput || '').split(',').map(Number);
  const scaled = Number.isFinite(min) && max > min;
  let upper = 0, lower = 0, count = 0;
  const points = [];
  const stride = Math.ceil(rows.length / 4000);
  const clock = index['time (us)'];
  const ids = columns.map(key => index[key]);
  for (let i = 0; i < rows.length; i++) {
    let lo = Infinity, hi = -Infinity;
    for (const id of ids) {
      lo = Math.min(lo, rows[i][id]);
      hi = Math.max(hi, rows[i][id]);
    }
    if (!Number.isFinite(lo + hi)) continue;
    if (scaled) {
      lo = 100 * (lo - min) / (max - min);
      hi = 100 * (hi - min) / (max - min);
      if (lo < -1 || hi > 101) continue;
      if (hi >= 99) upper++;
      if (lo <= 1) lower++;
    }
    count++;
    if (i % stride === 0) points.push([(rows[i][clock] - rows[0][clock]) / 1e6, lo, hi]);
  }
  return { points, scaled, upper: scaled && count ? 100 * upper / count : null,
    lower: scaled && count ? 100 * lower / count : null };
}

function stepMetrics(response, time) {
  const y = response.average;
  const tail = Array.from(y).filter((_, i) => time[i] >= 0.30 && time[i] <= 0.45).sort((a,b) => a-b);
  const level = tail[Math.floor(tail.length / 2)];
  if (!(level > 0.25) || !y.every(Number.isFinite)) return {};
  const first = y.findIndex(v => v >= level * 0.1);
  const last = y.findIndex(v => v >= level * 0.9);
  let outside = -1, peak = 0;
  for (let i = 0; i < y.length; i++) {
    peak = Math.max(peak, y[i]);
    if (Math.abs(y[i] - level) > 0.05 * level) outside = i;
  }
  const settled = outside + 1;
  return {
    delay: first > 0 ? time[first] * 1000 : null,
    rise: last > first && first > 0 ? (time[last] - time[first]) * 1000 : null,
    overshoot: 100 * (peak / level - 1),
    settling: time.at(-1) - time[settled] >= 0.05 ? time[settled] * 1000 : null
  };
}

export function performanceReport(rows, index, header, axis, time, input, gyro, source, filtered, response, responseTime) {
  const series = {}, metrics = {};
  function channel(name, key, normalize = false) {
    const id = index[key];
    if (id === undefined) return;
    let sum = 0, peak = 0;
    for (const row of rows) {
      sum += row[id] ** 2;
      peak = Math.max(peak, Math.abs(row[id]));
    }
    if (!Number.isFinite(sum)) return;
    const rms = Math.sqrt(sum / rows.length);
    if (name === 'I') metrics.iPeak = peak;
    if (name === 'D') metrics.dRms = rms;
    if (normalize && !peak) return;
    series[name] = preview(time, i => rows[i][id] / (normalize ? peak : 1));
  }
  for (const term of ['P', 'I', 'D', 'F']) channel(term, 'axis' + term + '[' + axis + ']');
  if (axis < 2 && isDLowpass(header)) {
    channel('before', 'debug[' + axis + ']', true);
    channel('after', 'debug[' + (axis + 2) + ']', true);
  }
  if (filtered) series.gyro = preview(time, i => gyro[i]);
  if (source) series.target = preview(time, i => input[i]);
  if (filtered && source) {
    let sum = 0, peak = 0;
    for (let i = 0; i < time.length; i++) {
      const error = input[i] - gyro[i];
      sum += error ** 2;
      peak = Math.max(peak, Math.abs(error));
    }
    metrics.rms = Math.sqrt(sum / time.length);
    metrics.errorPeak = peak;
    series.error = preview(time, i => input[i] - gyro[i]);
    if (response) Object.assign(metrics, stepMetrics(response, responseTime));
  }
  return { metrics, series, source };
}
