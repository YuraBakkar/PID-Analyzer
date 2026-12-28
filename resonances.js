// Work on unsmoothed FFT magnitudes. Adjacent display pixels share a Gaussian
// kernel and must not count as independent observations of the same peak.
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function bandwidth(levels, i, step) {
  const target = levels[i] / Math.SQRT2;
  function crossing(direction) {
    let j = i;
    while (levels[j] > target) j += direction;
    if (j < 0 || j >= levels.length) return NaN;
    const inner = levels[j - direction];
    return j - direction * (target - levels[j]) / (inner - levels[j]);
  }
  return (crossing(1) - crossing(-1)) * step;
}

function bandPeaks(levels, step, band, throttle) {
  const peaks = [];
  const radius = Math.max(5, Math.ceil(30 / step));
  for (let i = Math.ceil(100 / step); i < levels.length - 1 && i * step <= 1000; i++) {
    const value = levels[i];
    if (!(value > levels[i - 1] && value >= levels[i + 1])) continue;
    const neighbors = [];
    for (let j = Math.max(0, i - radius); j <= Math.min(i + radius, levels.length - 1); j++) {
      if (Math.abs(j - i) * step >= 8) neighbors.push(levels[j]);
    }
    const contrast = value / Math.max(1e-9, median(neighbors));
    if (!(contrast >= 2)) continue;
    const width = bandwidth(levels, i, step);
    peaks.push({ band, throttle, frequency: i * step, contrast, width, value });
  }
  const selected = [];
  for (const peak of peaks.sort((a, b) => b.value - a.value)) {
    if (selected.every(p => Math.abs(p.frequency - peak.frequency) >= Math.max(8, 2 * step))) selected.push(peak);
    if (selected.length === 8) break;
  }
  return selected;
}

function extendTracks(tracks, peaks) {
  const matches = [];
  for (const track of tracks) {
    const last = track.at(-1);
    const prior = track.at(-2);
    const slope = prior ? (last.frequency - prior.frequency) / (last.band - prior.band) : 0;
    for (const peak of peaks) {
      const gap = peak.band - last.band;
      if (gap > 2) continue;
      const distance = Math.abs(peak.frequency - last.frequency - slope * gap);
      if (distance <= Math.max(24, last.frequency * 0.12) * gap) matches.push({ track, peak, distance });
    }
  }
  const used = new Set();
  for (const { track, peak } of matches.sort((a, b) => a.distance - b.distance)) {
    if (used.has(peak) || track.at(-1).band === peak.band) continue;
    track.push(peak);
    used.add(peak);
  }
  for (const peak of peaks) if (!used.has(peak)) tracks.push([peak]);
}

function summarize(points, bands, step) {
  const frequencies = points.map(p => p.frequency);
  const frequency = median(frequencies);
  const min = Math.min(...frequencies), max = Math.max(...frequencies);
  const tolerance = Math.max(8, step * 2, frequency * 0.03);
  const span = points.at(-1).throttle - points[0].throttle;
  let travel = 0;
  for (let i = 1; i < points.length; i++) travel += Math.abs(frequencies[i] - frequencies[i - 1]);
  const change = frequencies.at(-1) - frequencies[0];
  let kind = 'uncertain';
  if (points.length >= 3 && span >= 10) {
    if (max - min <= tolerance) kind = 'fixed';
    else if (Math.abs(change) >= Math.max(20, tolerance * 2) && Math.abs(change) >= travel * 0.8) kind = 'moving';
  }
  const contrast = median(points.map(p => p.contrast));
  const support = points.length / bands;
  const confidence = kind === 'uncertain' ? 'низька'
    : points.length >= 6 && support >= 0.6 && contrast >= 3 ? 'вища' : 'середня';
  // A 300 ms Hann window broadens even a single tone to about 4.8 Hz.
  const widths = points.map(p => p.width).filter(Number.isFinite);
  const width = widths.length >= points.length / 2 ? median(widths) : NaN;
  const resolved = width > Math.max(5, 2 * step);
  return { points, frequency, min, max, kind, confidence, contrast, support,
    width: resolved ? width : null, q: resolved ? frequency / width : null };
}

export function analyzeResonances(hist, counts, step, rows) {
  const tracks = [];
  let bands = 0;
  for (let band = 0; band < 20; band++) {
    const levels = new Float64Array(rows);
    let count = 0, throttle = 0;
    for (let c = 0; c < counts.length; c++) {
      const center = (c + 0.5) * 100 / counts.length;
      if (!counts[c] || Math.floor(center / 5) !== band) continue;
      count += counts[c];
      throttle += counts[c] * center;
      for (let i = 0; i < rows; i++) levels[i] += hist[i * counts.length + c];
    }
    if (count < 8) continue;
    bands++;
    for (let i = 0; i < rows; i++) levels[i] /= count;
    extendTracks(tracks, bandPeaks(levels, step, band, throttle / count));
  }
  const peaks = tracks.filter(t => t.length >= 3).map(t => summarize(t, bands, step));
  const score = p => p.support * Math.log(p.contrast) * median(p.points.map(point => point.value));
  peaks.sort((a, b) => score(b) - score(a));
  for (const peak of peaks) {
    for (const base of peaks) {
      const multiple = Math.round(peak.frequency / base.frequency);
      if (multiple < 2 || multiple > 4) continue;
      const pairs = base.points.map(p => [p, peak.points.find(q => q.band === p.band)]).filter(pair => pair[1]);
      const hits = pairs.filter(([p, q]) => Math.abs(p.frequency * multiple - q.frequency) <= Math.max(step * multiple, q.frequency * 0.03));
      if (hits.length >= 3 && hits.length >= pairs.length * 0.8) {
        peak.harmonic = { multiple, base: base.frequency };
        break;
      }
    }
  }
  return { bands, peaks: peaks.slice(0, 5) };
}
