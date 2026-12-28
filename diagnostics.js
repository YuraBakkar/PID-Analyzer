// Compare timestamp gaps with the logged cadence, not the controller loop rate.
// A gap can also be a logging pause. The lost sample count is an estimate.
export function inspectClock(time) {
  const steps = [];
  const stride = Math.max(1, Math.floor(time.length / 20000));
  for (let i = 1; i < time.length; i += stride) {
    const delta = time[i] - time[i - 1];
    if (delta > 0) steps.push(delta);
  }
  steps.sort((a,b) => a-b);
  const period = steps[Math.floor(steps.length / 2)];
  const gaps = [];
  let missing = 0, irregular = 0;
  for (let i = 1; i < time.length; i++) {
    const delta = time[i] - time[i - 1];
    if (!(delta > 0)) irregular++;
    else if (delta > 1.6 * period) {
      gaps.push([time[i - 1], time[i]]);
      missing += Math.round(delta / period) - 1;
    }
  }
  return {
    missing, irregular, gaps: gaps.length, loss: 100 * missing / (time.length + missing),
    // Windows are on the resampled timeline. Reject interpolated gaps.
    continuous(windows, t) {
      if (irregular) return [];
      if (!gaps.length) return windows;
      let j = 0;
      return windows.filter(({start,end}) => {
        while (j < gaps.length && gaps[j][1] <= t[start]) j++;
        return j === gaps.length || gaps[j][0] >= t[end-1];
      });
    }
  };
}

function median(values) {
  values.sort((a,b) => a-b);
  const mid = Math.floor(values.length/2);
  return (values[mid]+values[values.length-1-mid])/2;
}

// Require three positive excursions with intervening dips and comparable periods.
// The 25 Hz Wiener cutoff limits which cycles the step curve can resolve.
function ringing(y, time, start, level) {
  const peaks = [];
  let peak = -1, dip = -1;
  for (let i = start; i < y.length; i++) {
    if (y[i] >= 1.02 * level && (peak < 0 || y[i] > y[peak])) peak = i;
    if (peak >= 0 && y[i] <= 0.98 * level) {
      peaks.push({peak, dip:i});
      peak = -1;
      dip = i;
    }
    if (dip >= 0 && y[i] < y[dip]) peaks.at(-1).dip = dip = i;
  }
  if (peak >= 0) peaks.push({peak});
  for (let i = 2; i < peaks.length; i++) {
    const [a,b,c] = peaks.slice(i-2,i+1);
    const p = time[b.peak]-time[a.peak], q = time[c.peak]-time[b.peak];
    if (Math.max(p,q) > 1.3*Math.min(p,q) || Math.min(p,q) < 0.04 || b.peak-a.peak < 4 || c.peak-b.peak < 4) continue;
    return {ringHz:2/(p+q), amplitude:25*(y[a.peak]-y[a.dip]+y[b.peak]-y[b.dip])/level,
      cycles:[a.peak,b.peak,c.peak]};
  }
  return {};
}

export function stepMetrics(response, time) {
  const y = response.average;
  const level = median(Array.from(y).filter((_, i) => time[i] >= 0.30 && time[i] <= 0.45));
  if (!(level > 0.25) || !y.every(Number.isFinite)) return {};
  const first = y.findIndex(v => v >= level * 0.1);
  const last = y.findIndex(v => v >= level * 0.9);
  let outside = -1, peak = 0;
  for (let i = 0; i < y.length; i++) {
    if (y[i] > y[peak]) peak = i;
    if (Math.abs(y[i] - level) > 0.05 * level) outside = i;
  }
  let dip = peak;
  for (let i = peak+1; i < y.length; i++) if (y[i] < y[dip]) dip = i;
  const settled = outside + 1;
  const validRise = first > 0 && last > first;
  return {
    level, first, last, peak, dip,
    delay: first > 0 ? time[first] * 1000 : null,
    rise: validRise ? (time[last] - time[first]) * 1000 : null,
    overshoot: 100 * (y[peak] / level - 1),
    undershoot: y[peak] > level && peak < y.length-1 ? Math.max(0, 100*(1-y[dip]/level)) : null,
    settling: settled > 0 && time.at(-1) - time[settled] >= 0.05 ? time[settled] * 1000 : null,
    ...ringing(y,time,last,level)
  };
}

function support(windows, mask) {
  let count = 0, independent = 0, next = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    count++;
    if (windows[i].start >= next) {
      independent++;
      next = windows[i].end;
    }
  }
  return {count, independent};
}

export const edges = [0,10,30,50,70,90,100];
export function throttleBand(value) {
  if (!Number.isFinite(value) || value < 0 || value > 100) return -1;
  return value === 100 ? edges.length-2 : edges.findIndex(v => value < v)-1;
}

export function diagnose({clock, rate, source, filtered, throttle, starts, frameLength,
  low, high, lowResponse, highResponse, time, responses, weightedMode}) {
  const {missing, irregular, gaps, loss} = clock;
  const bands = edges.slice(1).map((to,i) => ({from:edges[i],to,samples:0}));
  const group = new Int8Array(starts.length).fill(-1);
  if (throttle) {
    for (const value of throttle) {
      const band = throttleBand(value);
      if (band >= 0) bands[band].samples++;
    }
    // Use the same Hann weighting as the command window; a single spike
    // should not move a maneuver to the highest throttle band.
    for (const [i,{start,end}] of starts.entries()) {
      let sum = 0, weight = 0;
      for (let k = start; k < end; k++) {
        const w = 1 - Math.cos(2*Math.PI*(k-start)/(frameLength-1));
        sum += w * throttle[k];
        weight += w;
      }
      group[i] = throttleBand(sum/weight);
    }
  }
  function estimate(mask, response) {
    const info = support(starts,mask);
    if (!filtered || !source || rate < 50 || info.count < 10 || loss > 10 || irregular) return info;
    const curve = response || weightedMode(responses,mask,time);
    const metrics = stepMetrics(curve,time);
    if (!metrics.level) return info;
    const spread = [];
    for (let i=0; i<mask.length; i++) {
      if (!mask[i]) continue;
      let total = 0;
      for (let j=0; j<time.length; j++) total += Math.abs(responses[i*time.length+j]-curve.average[j]);
      spread.push(total/time.length/metrics.level);
    }
    info.disagreement = median(spread);
    info.confidence = info.independent < 2 || source === 'P' || loss > 2 || rate < 100 ||
      info.disagreement > 0.35 || metrics.level < 0.6 || metrics.level > 1.4 || metrics.first === 0
      ? 'low' : info.independent >= 5 && loss < 0.5 && rate >= 200 && info.disagreement <= 0.15 ? 'high' : 'medium';
    info.metrics = metrics;
    if (!response) info.average = curve.average;
    return info;
  }
  const result = {missing, irregular, gaps, loss, hasThrottle:!!throttle, bands};
  for (const [key,mask,response] of [['low',low,lowResponse],['high',high,highResponse]]) {
    result[key] = estimate(mask,response);
    for (const [id,band] of bands.entries()) {
      band[key] = estimate(Uint8Array.from(mask,(v,i)=>v && group[i]===id),null);
    }
  }
  return result;
}

// RCOU uses a separate clock. Both clocks here start at the first PID sample.
export function motorCoverage(traces, rows, index, header, throttle, outputs = rows, outputIndex = index) {
  const bands = traces[0].diagnosis.bands;
  if (!traces[0].diagnosis.hasThrottle) return;
  const [min,max] = (header.motorOutput || '').split(',').map(Number);
  const ids = Object.keys(outputIndex).filter(key=>/^motor\[\d+\]$/.test(key)).map(key=>outputIndex[key]);
  if (!ids.length || !(max > min)) return;
  const sum = bands.map(()=>({n:0, upper:0}));
  const time = index['time (us)'], clock = outputIndex['time (us)'];
  let j = 0;
  for (const [i, output] of outputs.entries()) {
    if (outputs === rows) j = i;
    else {
      const t = output[clock] + rows[0][time];
      while (j+1 < rows.length && rows[j+1][time] <= t) j++;
      if (Math.abs(t-rows[j][time]) > 250000) continue;
    }
    const bucket = sum[throttleBand(throttle[j])];
    if (!bucket) continue;
    const high = Math.max(...ids.map(id=>output[id]));
    const fraction = (high-min)/(max-min);
    if (!(fraction >= -0.01 && fraction <= 1.01)) continue;
    bucket.n++;
    if (fraction >= 0.99) bucket.upper++;
  }
  for (const tr of traces) tr.diagnosis.bands.forEach((band,i)=>{
    band.motorLimit = sum[i].n ? 100*sum[i].upper/sum[i].n : null;
  });
}
