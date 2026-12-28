import { frequencyEstimator, selectInterval, cropDataFlash } from '/frequency.js';
import { inspectClock, diagnose, motorCoverage } from '/diagnostics.js';
import { isInav, describeInav, inavRecommendations } from '/inav.js';
import { decodeArduPilot, imuWindows, pidChannels, recommendations } from '/ardupilot.js';
import { filterRecommendations } from '/filters.js';
import { performanceReport, motors, isDLowpass } from '/performance.js';
let analyzeResonances;
import createBlackboxDecoder from '/wasm/blackbox-decoder.js';

const AXES = ['roll', 'pitch', 'yaw'];
const RESPONSE_RANGE = [-1.5, 3.5];
const RESPONSE_BINS = 1000;
const RESPONSE_THRESHOLD = 500;
const twiddleCache = new Map();

function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  const headerLine = lines.findIndex(line => /(^|,)\s*time \(us\)\s*(,|$)/i.test(line));
  if (headerLine < 0) throw new Error('Decoder не створив CSV із колонкою time (us).');
  const split = line => line.split(',').map(value => value.trim().replace(/^"|"$/g, ''));
  const headers = split(lines[headerLine]);
  const index = Object.fromEntries(headers.map((name, i) => [name, i]));
  const rows = [];
  for (let i = headerLine + 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const values = split(lines[i]);
    if (values.length === headers.length) rows.push(values.map(value => value === '' ? NaN : Number(value)));
  }
  return { headers, index, rows };
}

function parseHeaderBlocks(bytes) {
  const text = new TextDecoder('latin1').decode(bytes);
  const mappings = [
    ...['dynamicGyroNotchQ', 'dynamicGyroNotchMinHz', 'rpm_gyro_filter_enabled',
      'rpm_gyro_harmonics', 'rpm_gyro_min_hz', 'rpm_gyro_q', 'dyn_notch_min_hz', 'dyn_notch_max_hz', 'dyn_notch_count', 'dyn_notch_q',
      'gyro_lpf1_type','dterm_lpf1_type','gyro_lpf1_dyn_expo','dterm_lpf1_dyn_expo',
      'motor_poles','rpm_filter_q','rpm_filter_fade_range_hz','rpm_filter_weights','rpm_filter_lpf_hz',
      'rpm_filter_harmonics', 'rpm_filter_min_hz', 'dshot_bidir',
      'gyro_lpf1_dyn_hz', 'gyro_lpf2_static_hz', 'dterm_lpf1_dyn_hz', 'dterm_lpf2_static_hz'
    ].map(key => [[key + ':'], key]),
    [['motorOutput:'], 'motorOutput'], [['blackbox_high_resolution:'], 'highResolution'],
    [['dynThrPID:', 'tpa_rate:'], 'dynThrottle'], [['Craft name:'], 'craftName'], [['Firmware type:'], 'fwType'],
    [['Firmware revision:'], 'version'], [['Firmware date:'], 'date'],
    [['rcRate:', 'rc_rate:'], 'rcRate'], [['rcExpo:', 'rc_expo:'], 'rcExpo'],
    [['rcYawExpo:', 'rc_expo_yaw:'], 'rcYawExpo'], [['rcYawRate:', 'rc_rate_yaw:'], 'rcYawRate'],
    [['rates:'], 'rates'], [['rollPID:'], 'rollPID'], [['pitchPID:'], 'pitchPID'], [['yawPID:'], 'yawPID'],
    [['deadband:'], 'deadBand'], [['yaw_deadband:'], 'yawDeadBand'],
    [['tpa_breakpoint:'], 'tpa_breakpoint'], [['minthrottle:'], 'minThrottle'], [['maxthrottle:'], 'maxThrottle'],
    [['dtermSetpointWeight:', 'dterm_setpoint_weight:'], 'dTermSetPoint'],
    [['vbat_pid_compensation:', 'vbat_pid_gain:'], 'vbatComp'], [['gyro_lpf:'], 'gyro_lpf'],
    [['gyro_lowpass_type:'], 'gyro_lowpass_type'], [['gyro_lowpass_hz:', 'gyro_lpf_hz:', 'gyro_lpf1_static_hz:'], 'gyro_lowpass_hz'],
    [['gyro_notch_hz:'], 'gyro_notch_hz'], [['gyro_notch_cutoff:'], 'gyro_notch_cutoff'],
    [['dterm_filter_type:', 'dterm_lpf_type:'], 'dterm_filter_type'], [['dterm_lpf_hz:', 'dterm_lpf1_static_hz:'], 'dterm_lpf_hz'],
    [['yaw_lpf_hz:'], 'yaw_lpf_hz'], [['dterm_notch_hz:'], 'dterm_notch_hz'],
    [['dterm_notch_cutoff:'], 'dterm_notch_cutoff'], [['debug_mode:'], 'debug_mode']
  ];
  const blocks = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('H Product:')) {
      if (current) blocks.push(current);
      current = {};
    }
    if (!current || !line.startsWith('H ')) continue;
    const lower = line.toLowerCase();
    for (const [keys, field] of mappings) {
      const key = keys.find(candidate => lower.startsWith('h ' + candidate.toLowerCase()));
      if (key) current[field] = line.slice(line.indexOf(':') + 1).trim();
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function nextFactor(n) {
  for (let factor = 2; factor * factor <= n; factor++) if (n % factor === 0) return factor;
  return n;
}

function twiddles(n) {
  if (!twiddleCache.has(n)) {
    const cos = new Float64Array(n), sin = new Float64Array(n);
    for (let i = 0; i < n; i++) { const angle = 2 * Math.PI * i / n; cos[i] = Math.cos(angle); sin[i] = Math.sin(angle); }
    twiddleCache.set(n, [cos, sin]);
  }
  return twiddleCache.get(n);
}

// Mixed-radix Cooley–Tukey FFT. Decoder windows are padded to multiples of 1024,
// which are not always powers of two (for example, 6144 samples).
function fft(inputReal, inputImag, inverse = false, normalize = true) {
  const n = inputReal.length;
  if (n === 1) return [inputReal, inputImag];
  const radix = nextFactor(n), span = n / radix;
  const [cos, sin] = twiddles(n);
  const partsReal = new Array(radix), partsImag = new Array(radix);
  for (let part = 0; part < radix; part++) {
    const real = new Float64Array(span), imag = new Float64Array(span);
    for (let i = 0; i < span; i++) { real[i] = inputReal[i * radix + part]; imag[i] = inputImag[i * radix + part]; }
    [partsReal[part], partsImag[part]] = fft(real, imag, inverse, false);
  }
  const outReal = new Float64Array(n), outImag = new Float64Array(n);
  const sign = inverse ? 1 : -1;
  for (let k0 = 0; k0 < span; k0++) {
    for (let lane = 0; lane < radix; lane++) {
      const k = k0 + lane * span;
      let real = 0, imag = 0;
      for (let part = 0; part < radix; part++) {
        const ti = (part * k) % n;
        const c = cos[ti], s = sign * sin[ti];
        real += partsReal[part][k0] * c - partsImag[part][k0] * s;
        imag += partsReal[part][k0] * s + partsImag[part][k0] * c;
      }
      outReal[k] = real; outImag[k] = imag;
    }
  }
  if (inverse && normalize) for (let i = 0; i < n; i++) { outReal[i] /= n; outImag[i] /= n; }
  return [outReal, outImag];
}

function gaussianKernel(sigma) {
  if (!(sigma > 0)) return { radius: 0, values: new Float64Array([1]) };
  const radius = Math.floor(4 * sigma + 0.5), values = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) { const value = Math.exp(-0.5 * (i / sigma) ** 2); values[i + radius] = value; sum += value; }
  for (let i = 0; i < values.length; i++) values[i] /= sum;
  return { radius, values };
}

function gaussian1d(source, sigma) {
  const { radius, values } = gaussianKernel(sigma), output = new Float64Array(source.length);
  for (let i = 0; i < source.length; i++) {
    let sum = 0;
    const lo = Math.max(0, i - radius), hi = Math.min(source.length - 1, i + radius);
    for (let j = lo; j <= hi; j++) sum += source[j] * values[j - i + radius];
    output[i] = sum;
  }
  return output;
}

function hann(length) {
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) result[i] = length <= 1 ? 1 : 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1));
  return result;
}

function normalizedMask(values) {
  let min = Infinity, max = -Infinity;
  for (const value of values) { if (value < min) min = value; if (value > max) max = value; }
  const range = max - min;
  const out = new Float64Array(values.length);
  if (!(range > 0)) return out;
  for (let i = 0; i < values.length; i++) out[i] = (values[i] - min) / range;
  return out;
}

function wienerSn(fftLength, dt, cutoff = 25) {
  const sn = new Float64Array(fftLength);
  let low = Infinity, high = -Infinity;
  const lowerClip = cutoff - 1e-9;
  for (let k = 0; k < fftLength; k++) {
    const signed = k <= fftLength / 2 ? k : k - fftLength;
    const frequency = Math.abs(signed / (fftLength * dt));
    const value = Math.min(cutoff, Math.max(lowerClip, frequency));
    sn[k] = value;
    low = Math.min(low, value); high = Math.max(high, value);
  }
  const range = high - low;
  let lowPassLength = 0;
  for (let i = 0; i < fftLength; i++) {
    sn[i] = range > 0 ? (sn[i] - low) / range : 0;
    lowPassLength += 1 - sn[i];
  }
  const smoothed = gaussian1d(sn, lowPassLength / 6);
  const normalized = normalizedMask(smoothed);
  for (let i = 0; i < fftLength; i++) sn[i] = 10 * (-normalized[i] + 1 + 1e-9);
  return sn;
}

function windowStarts(length, frameLength, overlap) {
  const shift = Math.floor(frameLength / overlap);
  if (shift < 1) return [];
  const count = Math.floor(length / shift) - overlap;
  return Array.from({ length: Math.max(0, count) }, (_, i) => i * shift);
}

function equalize(times, signals) {
  const length = times.length;
  if (length < 2) return { time: times, signals };
  const start = times[0], end = times[length - 1], dt = (end - start) / (length - 1);
  const output = signals.map(() => new Float64Array(length));
  let cursor = 0;
  for (let i = 0; i < length; i++) {
    const target = start + i * dt;
    while (cursor < length - 2 && times[cursor + 1] < target) cursor++;
    const span = times[cursor + 1] - times[cursor];
    const ratio = span ? (target - times[cursor]) / span : 0;
    for (let signal = 0; signal < signals.length; signal++) output[signal][i] = signals[signal][cursor] + ratio * (signals[signal][cursor + 1] - signals[signal][cursor]);
  }
  const time = new Float64Array(length);
  for (let i = 0; i < length; i++) time[i] = start + i * dt;
  return { time, signals: output };
}

function histogramIndex(value, min, max, count) {
  if (value < min || value > max || !(max > min)) return -1;
  if (value === max) return count - 1;
  return Math.floor((value - min) / (max - min) * count);
}

function histogram1d(values, bins, min, max) {
  const counts = new Float64Array(bins);
  for (const value of values) { const bin = histogramIndex(value, min, max, bins); if (bin >= 0) counts[bin]++; }
  return counts;
}

function gaussianRowsByColumn(hist, rows, columns, sigma) {
  const { radius, values } = gaussianKernel(sigma);
  const output = new Float64Array(hist.length);
  for (let col = 0; col < columns; col++) {
    for (let row = 0; row < rows; row++) {
      const value = hist[row * columns + col];
      if (!value) continue;
      const lo = Math.max(0, row - radius), hi = Math.min(rows - 1, row + radius);
      for (let target = lo; target <= hi; target++) output[target * columns + col] += value * values[target - row + radius];
    }
    let max = 0;
    for (let row = 0; row < rows; row++) if (output[row * columns + col] > max) max = output[row * columns + col];
    if (max > 0) for (let row = 0; row < rows; row++) output[row * columns + col] /= max;
  }
  return output;
}

function weightedMode(values, selected, timeResponse) {
  const rows = RESPONSE_BINS, columns = timeResponse.length;
  const hist = new Float64Array(rows * columns);
  const span = RESPONSE_RANGE[1] - RESPONSE_RANGE[0];
  const timeBins = new Int32Array(columns);
  for (let col = 0; col < columns; col++) timeBins[col] = histogramIndex(timeResponse[col], timeResponse[0], timeResponse.at(-1), columns);
  for (let window = 0; window < values.length / columns; window++) {
    if (!selected[window]) continue;
    const offset = window * columns;
    for (let col = 0; col < columns; col++) {
      const value = values[offset + col];
      const bin = histogramIndex(value, RESPONSE_RANGE[0], RESPONSE_RANGE[1], rows);
      const timeBin = timeBins[col];
      if (bin >= 0 && timeBin >= 0) hist[bin * columns + timeBin] += 1;
    }
  }
  let total = 0;
  for (const value of hist) total += value;
  const smoothed = total ? gaussianRowsByColumn(hist, rows, columns, 7) : new Float64Array(hist.length);
  const responseY = new Float64Array(rows);
  for (let i = 0; i < rows; i++) responseY[i] = RESPONSE_RANGE[0] + span * i / (rows - 1);
  const average = new Float64Array(columns), std = new Float64Array(columns);
  for (let col = 0; col < columns; col++) {
    let weighted = 0, weightSum = 0, errorBins = 0;
    for (let row = 0; row < rows; row++) {
      const smooth = smoothed[row * columns + col];
      const weight = smooth * smooth;
      weighted += responseY[row] * weight; weightSum += weight;
      if (hist[row * columns + col] > 0.5) errorBins += 0.5 / (rows / span);
    }
    average[col] = weightSum ? weighted / weightSum : 0;
    std[col] = errorBins;
  }
  return { average, std, density: smoothed, densityRows: rows, densityColumns: columns, responseY };
}

function makeThrottleResponse(maxThrottle, toolow, quality, response, timeResponse) {
  const columns = 101, rows = timeResponse.length;
  const hist = new Float64Array(rows * columns);
  const xValues = new Float64Array(maxThrottle.length);
  for (let i = 0; i < xValues.length; i++) xValues[i] = maxThrottle[i] * (2 * (toolow[i] * quality[i]) - 1);
  const throttleCounts = histogram1d(xValues, columns, 0, 100);
  const responseColumns = timeResponse.length;
  const timeBins = new Int32Array(responseColumns);
  for (let t = 0; t < responseColumns; t++) timeBins[t] = histogramIndex(timeResponse[t], timeResponse[0], timeResponse.at(-1), rows);
  for (let window = 0; window < xValues.length; window++) {
    const bin = histogramIndex(xValues[window], 0, 100, columns);
    if (bin < 0) continue;
    for (let t = 0; t < responseColumns; t++) {
      const value = response[window * responseColumns + t] * (toolow[window] ? 1 : 0);
      if (timeBins[t] >= 0) hist[timeBins[t] * columns + bin] += value;
    }
  }
  const normalized = new Float64Array(hist.length);
  for (let t = 0; t < rows; t++) for (let bin = 0; bin < columns; bin++) normalized[t * columns + bin] = Math.abs(hist[t * columns + bin]) / (throttleCounts[bin] + 1e-9);
  return { values: normalized, rows, columns, throttleEdges: Float64Array.from({ length: columns + 1 }, (_, i) => i * 100 / columns), time: timeResponse };
}

function traceWindows(data, frameLength, overlap) {
  const starts = windowStarts(data.time.length, frameLength, overlap);
  return starts.map(start => ({ start, end: start + frameLength }));
}

function deconvolveWindows(input, gyro, time, windows, frameLength, responseLength, dt, onWindow, measure) {
  const fftLength = frameLength + (1024 - (frameLength % 1024));
  const sn = wienerSn(fftLength, dt, 25);
  const win = hann(frameLength), responses = new Float64Array(windows.length * responseLength);
  const bode = measure && windows.length ? frequencyEstimator(fftLength,frameLength,dt,win,fft) : null;
  const maxInput = new Float64Array(windows.length), maxThrottle = new Float64Array(windows.length), avgTime = new Float64Array(windows.length), avgInput = new Float64Array(windows.length);
  for (let w = 0; w < windows.length; w++) {
    onWindow(w / windows.length);
    const { start } = windows[w];
    const hr = new Float64Array(fftLength), hi = new Float64Array(fftLength), gr = new Float64Array(fftLength), gi = new Float64Array(fftLength);
    let thrMax = 0, inputAbs = 0, inputPeak = 0, timeSum = 0;
    for (let i = 0; i < frameLength; i++) {
      const weightedInput = input[start + i] * win[i];
      const weightedGyro = gyro[start + i] * win[i];
      hr[i] = weightedInput; gr[i] = weightedGyro;
      inputAbs += Math.abs(weightedInput); inputPeak = Math.max(inputPeak, Math.abs(weightedInput));
      timeSum += time[start + i];
    }
    const [Hreal, Himag] = fft(hr, hi);
    const [Greal, Gimag] = fft(gr, gi);
    bode?.collect(start,Hreal,Himag,Greal,Gimag);
    const ir = new Float64Array(fftLength), ii = new Float64Array(fftLength);
    for (let k = 0; k < fftLength; k++) {
      const denominator = Hreal[k] * Hreal[k] + Himag[k] * Himag[k] + 1 / sn[k];
      ir[k] = (Greal[k] * Hreal[k] + Gimag[k] * Himag[k]) / denominator;
      ii[k] = (Gimag[k] * Hreal[k] - Greal[k] * Himag[k]) / denominator;
    }
    const [impulse] = fft(ir, ii, true);
    let cumulative = 0;
    for (let t = 0; t < responseLength; t++) { cumulative += impulse[t]; responses[w * responseLength + t] = cumulative; }
    maxInput[w] = inputPeak; avgInput[w] = inputAbs / frameLength; avgTime[w] = timeSum / frameLength;
  }
  return { responses, maxInput, maxThrottle, avgTime, avgInput, bode:bode?.finish() };
}

function noiseSpectrum(time, throttle, signal, windows, frameLength, onWindow, trim = Math.floor(16 * 2 / 0.3)) {
  const active = windows.slice(0, Math.max(0, windows.length - trim));
  const fftLength = frameLength + (1024 - frameLength % 1024);
  const frequencyCount = fftLength / 2 + 1;
  const win = hann(frameLength);
  const throttleCounts = new Float64Array(101);
  const hist = new Float64Array(frequencyCount * 101);
  const maxFreq = 1 / (2 * (time[1] - time[0]));
  const powerBins = new Float64Array(frequencyCount);
  const highStart = Math.ceil(100 * fftLength / (2*maxFreq));
  const highEnd = Math.min(fftLength/2, Math.floor(1000 * fftLength / (2*maxFreq)));
  let totalPower = 0, highPower = 0;
  for (const [i, { start }] of active.entries()) {
    onWindow(i / active.length);
    const real = new Float64Array(fftLength), imag = new Float64Array(fftLength);
    let maxThr = 0;
    for (let i = 0; i < frameLength; i++) {
      real[i] = signal[start + i] * win[i];
      maxThr = Math.max(maxThr, Math.abs(throttle[start + i] * win[i]));
    }
    const [freqReal, freqImag] = fft(real, imag);
    const throttleBin = histogramIndex(maxThr, 0, 100, 101);
    if (throttleBin >= 0) throttleCounts[throttleBin]++;
    if (throttleBin < 0) continue;
    const scale = 1 / Math.sqrt(fftLength);
    for (let k = 0; k <= fftLength / 2; k++) {
      const magnitude = Math.hypot(freqReal[k], freqImag[k]) * scale;
      hist[k * 101 + throttleBin] += magnitude;
      if (k > 0) {
        const power = magnitude * magnitude * (k === fftLength/2 ? 1 : 2);
        powerBins[k] += power;
        totalPower += power;
        if (k >= highStart && k <= highEnd) highPower += power;
      }
    }
  }
  const normalized = new Float64Array(hist.length);
  for (let f = 0; f < frequencyCount; f++) for (let thr = 0; thr < 101; thr++) normalized[f * 101 + thr] = hist[f * 101 + thr] / (throttleCounts[thr] + 1e-9);
  const { radius, values: kernel } = gaussianKernel(3);
  const smooth = new Float64Array(hist.length);
  for (let f = 0; f < frequencyCount; f++) {
    for (let thr = 0; thr < 101; thr++) {
      let sum = 0;
      const lo = Math.max(0, thr - radius), hi = Math.min(100, thr + radius);
      for (let k = lo; k <= hi; k++) sum += normalized[f * 101 + k] * kernel[k - thr + radius];
      smooth[f * 101 + thr] = sum;
    }
  }
  const step = maxFreq / (frequencyCount - 1);
  const frequencies = Float64Array.from({ length: frequencyCount }, (_, i) => i * step);
  let analysis;
  try {
    analysis = analyzeResonances?.(hist, throttleCounts, step, frequencyCount);
  } catch (error) {
    console.error('Resonance analysis failed', error);
  }
  const throttleEdges = Float64Array.from({ length: 102 }, (_, i) => i * 100 / 101);
  const limitMask = normalizedMask(Float64Array.from({ length: frequencyCount }, (_, i) => Math.min(100, Math.max(100 - 1e-9, frequencies[i]))));
  let max = 0;
  for (let f = 0; f < frequencyCount; f++) for (let thr = 0; thr < 101; thr++) max = Math.max(max, smooth[f * 101 + thr] * limitMask[f]);
  let histSum = 0;
  for (const value of hist) histSum += value;
  // Tabs opened before the PWA update still read frequencyEdges.
  const frequencyEdges = Float64Array.from({ length: frequencyCount + 1 }, (_, i) => i * maxFreq / frequencyCount);
  const highShare = highEnd > highStart && totalPower > 0 ? 100*highPower/totalPower : null;
  return { analysis, powerBins, highShare, step, hist, smooth, rows: frequencyCount, columns: 101, frequencies, frequencyEdges, throttleEdges, throttleCounts, max, histSum };
}

// Both spectra sum FFT magnitudes over identical windows. Compare only
// matching frequency bins and, for moving peaks, matching throttle bands.
function compareGyro(before, after, comparePeaks = true) {
  const transmission = new Float64Array(after.rows).fill(NaN);
  const attenuation = new Float64Array(after.rows).fill(NaN);
  function ratio(row, band) {
    let input = 0, output = 0;
    for (let c = 0; c < after.columns; c++) {
      if (band !== undefined && Math.floor((c + 0.5) * 20 / after.columns) !== band) continue;
      const index = row * after.columns + c;
      input += before.hist[index];
      output += after.hist[index];
    }
    return input > 0 && output > 0 ? output / input : NaN;
  }
  for (let row = 0; row < after.rows; row++) {
    transmission[row] = ratio(row);
    attenuation[row] = -20 * Math.log10(transmission[row]);
  }
  if (!comparePeaks) return { transmission };
  for (const peak of before.analysis?.peaks ?? []) {
    const losses = [];
    let matches = 0;
    for (const point of peak.points) {
      const row = Math.round(point.frequency / before.step);
      const loss = -20 * Math.log10(ratio(row, point.band));
      if (!Number.isFinite(loss)) continue;
      losses.push(loss);
      if (after.analysis?.peaks.some(track => track.points.some(p =>
        p.band === point.band && Math.abs(p.frequency - point.frequency) <= Math.max(5, 2 * after.step)
      ))) matches++;
    }
    if (losses.length < 3) continue;
    losses.sort((a, b) => a - b);
    const middle = Math.floor(losses.length / 2);
    peak.comparison = {
      db: (losses[middle] + losses[Math.floor((losses.length - 1) / 2)]) / 2,
      matches: after.analysis ? matches : null, count: losses.length
    };
  }
  return { transmission, attenuation };
}

function analyzeTrace(rows, index, header, axis, report) {
  // Relative costs of the response FFT, distributions and three noise FFTs.
  function stage(start, end, label) {
    report(start, label);
    return fraction => report(start + fraction * (end - start), label);
  }
  report(0, 'Підготовка сигналів');
  const inav = header.fwType === 'INAV';
  const target = inav && index[`axisRate[${axis}]`] !== undefined ? 'axisRate' : 'setpoint';
  const axisName = AXES[axis], targetIndex = index[`${target}[${axis}]`];
  const pIndex = index[`axisP[${axis}]`], dIndex = index[`axisD[${axis}]`], iIndex = index[`axisI[${axis}]`];
  const availableAxis = prefix => index[`${prefix}[${axis}]`] !== undefined;
  const filteredPrefix = ['gyroADC', 'gyroData', 'gyroADCf'].find(availableAxis);
  const rawPrefix = ['gyroUnfilt', 'ugyroADC', 'gyroRaw'].find(availableAxis);
  const gyroPrefix = filteredPrefix || rawPrefix;
  if (!gyroPrefix) {
    const available = Object.keys(index).filter(name => /gyro/i.test(name));
    throw new Error(`У логу бракує gyro для ${axisName}. Доступні gyro-поля: ${available.join(', ') || 'немає'}.`);
  }
  const gyroIndex = index[`${gyroPrefix}[${axis}]`];
  const rawIndex = index[`${rawPrefix}[${axis}]`];
  const raw = filteredPrefix && rawPrefix ? new Float64Array(rows.length) : null;
  const debugIndex = index[`debug[${axis}]`];
  const throttleIndex = index['rcCommand[3]'];
  const timeIndex = index['time (us)'];
  const minThrottle = inav ? Number(header.minThrottle) || 1000 : 1000;
  const maxThrottle = Number(header.maxThrottle) || 2000;
  const fw = header.fwType || '';
  const pGain = /KISS|Raceflight/i.test(fw) ? 1 : Number((header[`${axisName}PID`] || '').split(',')[0]);
  const scale = header.highResolution === '1' ? 10 : 1;
  const targetRecorded = targetIndex !== undefined && rows.every(row => Number.isFinite(row[targetIndex]));
  const pRecorded = pIndex !== undefined && rows.every(row => Number.isFinite(row[pIndex]));
  const ardu = header.fwType === 'ArduPilot';
  // Betaflight's proportional gain conversion does not apply to INAV.
  const source = targetRecorded ? (ardu ? header.source : target)
    : !ardu && !inav && filteredPrefix && pRecorded && pGain > 0 ? 'P' : null;
  const mixerIndex = index['setpoint[3]'];
  const throttle = new Float64Array(rows.length), time = new Float64Array(rows.length);
  const gyro = new Float64Array(rows.length), pterm = new Float64Array(rows.length), dterm = new Float64Array(rows.length), debug = new Float64Array(rows.length);
  const input = new Float64Array(rows.length), pidSum = new Float64Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    time[i] = row[timeIndex] * 1e-6;
    throttle[i] = throttleIndex === undefined ? (row[mixerIndex] || 0) / 10 : ((row[throttleIndex] / scale - minThrottle) / Math.max(1,maxThrottle - minThrottle)) * 100;
    if (inav) throttle[i] = Math.min(100,Math.max(0,throttle[i]));
    if (raw) raw[i] = row[rawIndex] / scale;
    gyro[i] = row[gyroIndex] / scale; pterm[i] = pIndex === undefined ? 0 : row[pIndex];
    dterm[i] = dIndex === undefined ? 0 : row[dIndex];
    debug[i] = debugIndex === undefined ? 0 : row[debugIndex];
    const integral = iIndex === undefined ? 0 : row[iIndex];
    input[i] = targetRecorded ? row[targetIndex] / scale
      : source ? gyro[i] + pterm[i] / (0.032029 * pGain) : 0;
    pidSum[i] = pterm[i] + integral + dterm[i];
  }
  const signals = [input, gyro, throttle, dterm, debug, pidSum];
  if (raw) signals.push(raw);
  const offset = time[0];
  for (let i = 0; i < time.length; i++) time[i] -= offset;
  const clock = inspectClock(time);
  const hasThrottle = (throttleIndex !== undefined || mixerIndex !== undefined) && throttle.every(Number.isFinite);
  if (!hasThrottle) throttle.fill(0);
  const equalized = equalize(time, signals);
  const t = equalized.time, [u, g, thr, d, dbg] = equalized.signals;
  if (t.length < 4) throw new Error(`У сесії лише ${t.length} коректних рядків; потрібно щонайменше 4 для аналізу ${axisName}.`);
  const dt = t[1] - t[0], rate = 1 / dt;
  const frameLength = Math.floor(rate), responseLength = Math.floor(0.5 * rate);
  const noiseFrameLength = Math.max(ardu || inav ? 3 : 0, Math.floor(0.3 * rate));
  if (frameLength < 2 || noiseFrameLength < 2 || responseLength < 2) throw new Error(`Частота семплів надто низька для ${axisName}.`);
  const starts = rate < 50 || !source || !filteredPrefix ? [] : clock.continuous(traceWindows({time:t},frameLength,16), t);
  const responseTime = Float64Array.from({ length: responseLength }, (_, i) => i * dt);
  const deconvolved = deconvolveWindows(u, g, t, starts, frameLength, responseLength, dt, stage(0.02, 0.46, 'Розрахунок відгуку'), targetRecorded && clock.loss <= 10);
  const maxThrottleWindow = new Float64Array(starts.length);
  const responseMaxInput = deconvolved.maxInput;
  for (let w = 0; w < starts.length; w++) {
    const { start } = starts[w];
    let thrMax = 0;
    for (let i = 0; i < frameLength; i++) thrMax = Math.max(thrMax, Math.abs(thr[start + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (frameLength - 1)))));
    maxThrottleWindow[w] = thrMax;
  }
  deconvolved.maxThrottle.set(maxThrottleWindow);
  const low = new Uint8Array(starts.length), high = new Uint8Array(starts.length), toolow = new Uint8Array(starts.length);
  let highCount = 0, eligibleCount = 0;
  for (let i = 0; i < starts.length; i++) {
    low[i] = responseMaxInput[i] <= RESPONSE_THRESHOLD ? 1 : 0;
    high[i] = responseMaxInput[i] > RESPONSE_THRESHOLD ? 1 : 0;
    toolow[i] = responseMaxInput[i] > 20 ? 1 : 0;
    highCount += high[i]; eligibleCount += toolow[i];
  }

  const fullSelected = Uint8Array.from(toolow, value => value);
  report(0.46, 'Оцінка якості відгуку');
  const full = weightedMode(deconvolved.responses, fullSelected, responseTime);
  const deviations = new Float64Array(starts.length);
  for (let w = 0; w < starts.length; w++) {
    let sum = 0;
    for (let i = 0; i < responseLength; i++) sum += Math.abs(deconvolved.responses[w * responseLength + i] - full.average[i]);
    deviations[w] = Math.min(0.5, Math.max(0.5 - 1e-9, sum / responseLength));
  }
  const qualityMask = normalizedMask(deviations);
  const quality = new Float64Array(starts.length);
  for (let w = 0; w < starts.length; w++) quality[w] = 1 - qualityMask[w];
  const throttleResponse = makeThrottleResponse(maxThrottleWindow, toolow, quality, deconvolved.responses, responseTime);
  const lowSelected = new Uint8Array(starts.length), highSelected = new Uint8Array(starts.length);
  for (let w = 0; w < starts.length; w++) { lowSelected[w] = low[w] * toolow[w]; highSelected[w] = high[w] * toolow[w]; }
  report(0.50, 'Розподіл відгуків');
  const lowResponse = weightedMode(deconvolved.responses, lowSelected, responseTime);
  const highResponse = highCount >= 10 ? weightedMode(deconvolved.responses, highSelected, responseTime) : null;
  report(0.52, 'Якість відгуку та діапазони газу');
  const diagnosis = diagnose({clock,rate,source,filtered:filteredPrefix,throttle:hasThrottle ? thr : null,
    starts,frameLength,low:lowSelected,high:highSelected,lowResponse,highResponse,time:responseTime,
    responses:deconvolved.responses,weightedMode});
  const noiseStarts = (ardu && !source) || rate < 50
    ? [] : clock.continuous(traceWindows({time:t},noiseFrameLength,Math.min(16,noiseFrameLength)),t);
  // The historical two-second tail trim applies only to whole Blackbox sessions.
  const trim = ardu || header.intervalSelected ? 0 : undefined;
  const noiseGyro = noiseSpectrum(t, thr, g, noiseStarts, noiseFrameLength, stage(0.54, 0.66, 'Спектр Gyro'), trim);
  const noiseRaw = raw
    ? noiseSpectrum(t, thr, equalized.signals.at(-1), noiseStarts, noiseFrameLength, stage(0.66, 0.77, 'Gyro до фільтрів'), trim)
    : filteredPrefix ? null : noiseGyro;
  const noiseD = noiseSpectrum(t, thr, d, (ardu || inav) && dIndex === undefined ? [] : noiseStarts, noiseFrameLength, stage(raw ? 0.77 : 0.66, 0.88, 'Спектр D-term'), trim);
  const noiseDebug = noiseSpectrum(t, thr, dbg, ardu || (inav && debugIndex === undefined) ? [] : noiseStarts, noiseFrameLength, stage(0.88, 0.99, 'Спектр Debug'), trim);
  // Arbitrary debug modes and raw ADC counts can use unrelated units.
  const comparison = filteredPrefix && (rawPrefix === 'gyroUnfilt' || (inav && rawPrefix === 'gyroRaw')) && noiseRaw.histSum > 0 && noiseGyro.histSum > 0
    ? compareGyro(noiseRaw, noiseGyro) : null;
  // Keep the legacy diagnostic ratio separately, without interpreting debug as gyro.
  const filterTransmission = !inav && !isDLowpass(header) && filteredPrefix && noiseDebug.histSum > 0
    ? compareGyro(noiseDebug, noiseGyro, false).transmission : new Float64Array(noiseGyro.rows).fill(NaN);
  const meanGyroSpectrum = meanSpectrum(noiseGyro);
  const histThrottle = histogram1d(thr, 100, 0, 100);
  let sampleTotal = 0;
  for (const value of histThrottle) sampleTotal += value;
  if (sampleTotal) for (let i = 0; i < histThrottle.length; i++) histThrottle[i] /= sampleTotal;
  const stride = Math.max(1, Math.ceil(t.length / 5000));
  const samples = [];
  for (let i = 0; i < t.length; i += stride) samples.push([t[i], u[i], g[i], thr[i]]);
  let traceLimit = 0;
  for (let i = 0; i < t.length; i++) traceLimit = Math.max(traceLimit, Math.abs(u[i]), Math.abs(g[i]));
  const responseByTime = new Float64Array(deconvolved.responses.length);
  for (let window = 0; window < starts.length; window++) for (let i = 0; i < responseLength; i++) responseByTime[i * starts.length + window] = deconvolved.responses[window * responseLength + i];
  const windowsMeta = {
    total: starts.length,
    eligible: eligibleCount,
    low: lowSelected.reduce((sum, value) => sum + value, 0),
    high: highSelected.reduce((sum, value) => sum + value, 0),
    avgInput: deconvolved.avgInput,
    avgTime: deconvolved.avgTime
  };
  const performanceData = performanceReport(rows, index, header, axis, time, input, gyro, source, filteredPrefix,
    diagnosis.low.metrics);
  if (((!ardu && !inav) || rate > 200) && source && filteredPrefix && (throttleIndex !== undefined || mixerIndex !== undefined)) {
    const error = Float64Array.from(u, (value, i) => value - g[i]);
    const spectrum = noiseSpectrum(t, thr, error, noiseStarts, noiseFrameLength, stage(0.99, 1, 'Спектр помилки'), trim);
    performanceData.errorPeak = spectrum.analysis?.peaks[0]?.frequency;
  }
  report(1, 'Готово');
  return {
    bode: deconvolved.bode, diagnosis, motorThrottle: axis === 0 ? throttle : null, performanceData, dLowpass: isDLowpass(header), name: axisName, gyroPrefix, p: pGain, samples, traceLimit,
    hasDTrace: dIndex !== undefined, hasDebugTrace: debugIndex !== undefined,
    responseTime, rawResponse: deconvolved.responses, responseByTime, avgWindowTime: deconvolved.avgTime,
    lowResponse, highResponse, throttleResponse,
    noiseGyro, noiseRaw, filteredPrefix, rawPrefix, noiseDebug, noiseD, comparison, filterTransmission, meanGyroSpectrum,
    throttleHistogram: histThrottle, throttleEdges: Float64Array.from({ length: 101 }, (_, i) => i),
    tpaPercent: inav ? (header.tpa_breakpoint && Number(header.dynThrottle) > 0 ?
      100 * (Number(header.tpa_breakpoint) - minThrottle) / Math.max(1,maxThrottle - minThrottle) : null)
      : /KISS|Raceflight/i.test(fw) ? 0 : (Number(header.tpa_breakpoint || 1000) - 1000) / 10,
    windows: windowsMeta,
    quality: Float64Array.from(quality),
    sampleRate: rate,
    timeStart: t[0], timeEnd: t[t.length - 1]
  };
}

function metadataForHeader(header) {
  const metadata = { ...header };
  for (const key of ['dynThrottle', 'craftName', 'fwType', 'version', 'date', 'rcRate', 'rcExpo', 'rcYawExpo', 'rcYawRate', 'rates', 'rollPID', 'pitchPID', 'yawPID', 'deadBand', 'yawDeadBand', 'minThrottle', 'maxThrottle', 'dTermSetPoint', 'vbatComp', 'gyro_lpf', 'gyro_lowpass_type', 'gyro_lowpass_hz', 'gyro_notch_hz', 'gyro_notch_cutoff', 'dterm_filter_type', 'dterm_lpf_hz', 'yaw_lpf_hz', 'dterm_notch_hz', 'dterm_notch_cutoff', 'debug_mode']) metadata[key] ||= '';
  return metadata;
}

function calculateAutomaticLimits(traces) {
  const maxima = [0, 0, 0, 0];
  for (const trace of traces) {
    maxima[0] = Math.max(maxima[0], trace.noiseGyro.max + 1, (trace.noiseRaw?.max || 0) + 1);
    maxima[1] = Math.max(maxima[1], trace.noiseDebug.max + 1);
    maxima[2] = Math.max(maxima[2], trace.noiseD.max + 1);
  }
  const ref = traces[0];
  let maxMean = 0;
  for (let i = 0; i < ref.meanGyroSpectrum.length; i++) {
    const freq = ref.noiseGyro.frequencies[i];
    const clipped = Math.min(100, Math.max(100 - 1e-9, freq));
    if (clipped > 100 - 1e-9) maxMean = Math.max(maxMean, ...traces.map(trace => trace.meanGyroSpectrum[i]));
  }
  maxima[0] = maxima[0] === 1 ? 100 : maxima[0];
  maxima[1] = maxima[1] === 1 ? 100 : maxima[1];
  maxima[2] = maxima[2] === 1 ? 100 : maxima[2];
  return [[1, maxima[0]], [1, maxima[1]], [1, maxima[2]], [0, maxMean * 1.5 || 4]];
}

function summarizeSession(csvText, name, header, report, range) {
  const csv = parseCsv(csvText), metadata = metadataForHeader(header);
  csv.rows = selectInterval(csv.rows,csv.index,range);
  metadata.intervalSelected = !!range;
  const inav = isInav(metadata);
  if (inav) describeInav(metadata, csv.index);
  if (!inav && /betaflight/i.test(metadata.version+' '+metadata.fwType)) {
    const col=csv.index['time (us)'];
    const periods=csv.rows.slice(1,5001).map((r,i)=>r[col]-csv.rows[i][col]).filter(v=>v>0).sort((a,b)=>a-b);
    const valid=name=>name in csv.index && csv.rows.every(row=>Number.isFinite(row[csv.index[name]]));
    metadata.replay={
      rate:1e6/periods[Math.floor(periods.length/2)],
      gas:valid('setpoint[3]')?'setpoint[3]':valid('rcCommand[3]')?'rcCommand[3]':null,
      channels:csv.headers.filter(name=>/^eRPM\[\d+\]$/i.test(name) && csv.rows.some(r=>r[csv.index[name]]>0))
    };
  }
  const traces = AXES.map((axis, i) => analyzeTrace(csv.rows, csv.index, metadata, i,
    (fraction, label) => report(0.04 + 0.96 * (i + fraction) / AXES.length, `${axis} · ${label}`)));
  motorCoverage(traces, csv.rows, csv.index, metadata, traces[0].motorThrottle);
  delete traces[0].motorThrottle;
  for (const trace of traces) trace.filters = inav ? inavRecommendations(trace, metadata) : filterRecommendations(trace, metadata);
  const time = traces[0];
  return {
    entry:name, name: inav ? 'INAV · ' + name : name, metadata, duration: time.timeEnd - time.timeStart,
    sampleRate: Math.round(time.sampleRate), rows: csv.rows.length,
    motors: motors(csv.rows, csv.index, metadata), traces, automaticLimits: calculateAutomaticLimits(traces)
  };
}

function meanSpectrum(noiseGyro) {
  const meanGyroSpectrum = new Float64Array(noiseGyro.rows);
  for (let f = 0; f < noiseGyro.rows; f++) {
    let sum = 0;
    for (let b = 0; b < 101; b++) sum += noiseGyro.smooth[f * 101 + b];
    meanGyroSpectrum[f] = sum / 101;
  }
  return meanGyroSpectrum;
}

function analyzeDataFlash(bytes,report,range) {
  const decoded=decodeArduPilot(bytes,report);
  cropDataFlash(decoded,range);
  const {rows,index,metadata,streams,warnings,motorRows,motorIndex,pid}=decoded;
  const pre=imuWindows(streams.pre,rows,index);
  const post=imuWindows(streams.after || streams.signal,rows,index);
  const aligned=pre && post && pre.rate===post.rate && pre.windows.length===post.windows.length &&
    pre.windows.every(({start},j)=>Math.abs(pre.stream[0][start]-post.stream[0][post.windows[j].start])<=500000/pre.rate);
  const traces=AXES.map((name,i)=>{
    const progress=(f,text)=>report(0.18+0.81*(i+f)/3,name+' · '+text);
    const tr=analyzeTrace(rows,index,metadata,i,(f,text)=>progress(f*0.76,text));
    pidChannels(tr,pid[i],rows[0][0],rows.at(-1)[0]);
    tr.ardu=true;
    tr.tpaPercent=null;
    tr.filteredPrefix=metadata.source==='IMU'?null:metadata.source;
    tr.rawPrefix=pre?streams.raw:null;
    const spectrum=(imu,start)=>noiseSpectrum([0,1/imu.rate],imu.throttle,imu.stream[i+1],imu.windows,imu.length,
      f=>progress(start+f*0.11,'Спектр IMU'),0);
    if (pre) tr.noiseRaw=spectrum(pre,0.76);
    if (post) {
      tr.noiseGyro=spectrum(post,0.87);
      tr.filteredPrefix=streams.filtered || streams.unknown+' · етап невідомий';
    } else if (metadata.source==='IMU' && pre) tr.noiseGyro=tr.noiseRaw;
    else if (metadata.source==='IMU') tr.filteredPrefix='IMU · короткі пакети';
    tr.gyroPrefix=tr.filteredPrefix || tr.rawPrefix;
    if (aligned && tr.noiseRaw.histSum && tr.noiseGyro.histSum) tr.comparison=compareGyro(tr.noiseRaw,tr.noiseGyro);
    tr.meanGyroSpectrum=meanSpectrum(tr.noiseGyro);
    tr.filters=recommendations(tr,metadata,i);
    return tr;
  });
  const time=traces[0];
  motorCoverage(traces,rows,index,metadata,traces[0].motorThrottle,motorRows,motorIndex);
  delete traces[0].motorThrottle;
  const motorData=motorRows.length?motors(motorRows,motorIndex,metadata):null;
  if (motorData) for (const point of motorData.points) point[0]+=motorRows[0][0]/1e6;
  const session={name:'ArduPilot · '+metadata.source,metadata,duration:time.timeEnd-time.timeStart,
    sampleRate:Math.round(time.sampleRate),rows:rows.length,motors:motorData,traces,automaticLimits:calculateAutomaticLimits(traces)};
  return {sessions:[session],failures:warnings};
}

async function analyzeFile(file,range,replay) {
  if (!/\.(bbl|bfl|txt|bin)$/i.test(file.name)) throw new Error('Потрібен Blackbox (.BBL, .BFL, .TXT) або DataFlash (.BIN).');
  let lastSent = -Infinity, lastText;
  function report(fraction, text) {
    const now = performance.now();
    if (text === lastText && now - lastSent < 100) return;
    lastText = text;
    lastSent = now;
    postMessage({ type: 'progress', fraction, text });
  }
  report(0.01, 'Завантаження декодера…');
  try {
    ({ analyzeResonances } = await import('/resonances.js'));
  } catch (error) {
    console.error('Could not load resonance analysis', error);
  }
  if (/\.bin$/i.test(file.name)) {
    const data=analyzeDataFlash(new Uint8Array(await file.arrayBuffer()),report,range);
    postMessage({type:'done',name:file.name,...data});
    return;
  }
  report(0.03, 'Читання Blackbox…');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const headers = parseHeaderBlocks(bytes);
  if (!headers.length) throw new Error('Не знайдено заголовка Blackbox. Вибери оригінальний бінарний лог INAV або Betaflight.');
  const inav = headers.some(isInav);
  const createDecoder = inav ? (await import('/wasm/inav-decoder.js')).default : createBlackboxDecoder;
  const module = await createDecoder({ print: () => {}, printErr: message => postMessage({ type: 'log', text: message }) });
  module.FS.writeFile('/flight.BBL', bytes);
  report(0.06, inav ? 'Декодування INAV…' : 'Декодування Blackbox…');
  try { module.callMain(['/flight.BBL']); }
  catch (error) { if (!(error?.name === 'ExitStatus' && error.status === 0)) throw error; }
  const names = module.FS.readdir('/').filter(name => /^flight\.\d+\.csv$/i.test(name) && (!(replay || range) || name === (replay || range).entry+'.csv')).sort();
  if (!names.length) throw new Error('Decoder не знайшов польотних сесій у цьому логу Blackbox.');
  const sessions = [], failures = [];
  const sizes = names.map(name => Math.max(1, module.FS.stat('/' + name).size));
  const totalSize = sizes.reduce((sum, size) => sum + size, 0);
  let processed = 0;
  for (let i = 0; i < names.length; i++) {
    const sessionProgress = (fraction, label) => report(
      0.12 + 0.87 * (processed + sizes[i] * fraction) / totalSize,
      `Сесія ${i + 1} з ${names.length} · ${label}`
    );
    sessionProgress(0, 'Читання даних');
    const headerIndex = Number(/\.(\d+)\.csv$/i.exec(names[i])?.[1] || 1) - 1;
    const csvText = new TextDecoder().decode(module.FS.readFile(`/${names[i]}`));
    if (replay) {
      const {replayAxis}=await import('/dynamic.js');
      const {rows,index}=parseCsv(csvText), selected=selectInterval(rows,index,range);
      const {config,rate}=replay;
      const axes=AXES.map((name,axis)=>replayAxis(selected,index,axis,headers[headerIndex]||headers[0],
        config,rate,noiseSpectrum,f=>sessionProgress((axis+f)/3,name+' · моделювання')));
      postMessage({type:'done',axes});
      return;
    }
    try {
      sessions.push(summarizeSession(csvText, names[i].replace(/\.csv$/i, ''), headers[headerIndex] || headers[0] || {}, sessionProgress, range));
    } catch (error) {
      failures.push(`${names[i]}: ${error?.message || 'Не вдалося проаналізувати сесію.'}`);
    }
    processed += sizes[i];
  }
  report(1, 'Формування звіту…');
  for (const name of module.FS.readdir('/')) if (name.startsWith('flight.')) module.FS.unlink(`/${name}`);
  postMessage({ type: 'done', name: file.name, sessions, failures });
}

onmessage = async event => {
  try { await analyzeFile(event.data.file,event.data.range,event.data.replay); }
  catch (error) { postMessage({ type: 'error', message: error?.message || 'Помилка аналізу логу.' }); }
};
