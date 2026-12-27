import createBlackboxDecoder from '/wasm/blackbox-decoder.mjs';

const axes = ['Roll', 'Pitch', 'Yaw'];
let decoderPromise;

function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex(line => /(^|,)\s*time \(us\)\s*(,|$)/i.test(line));
  if (headerIndex < 0) throw new Error('Decoder не створив CSV із колонкою time (us).');
  const split = line => line.split(',').map(v => v.trim().replace(/^"|"$/g, ''));
  const headers = split(lines[headerIndex]);
  const index = Object.fromEntries(headers.map((h, i) => [h, i]));
  const data = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const fields = split(lines[i]);
    if (fields.length === headers.length) data.push(fields.map(Number));
  }
  return { headers, index, data };
}

function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / len;
    const wr0 = Math.cos(angle), wi0 = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wr = 1, wi = 0;
      for (let j = 0; j < len / 2; j++) {
        const u = i + j, v = u + len / 2;
        const vr = re[v] * wr - im[v] * wi, vi = re[v] * wi + im[v] * wr;
        re[v] = re[u] - vr; im[v] = im[u] - vi; re[u] += vr; im[u] += vi;
        const next = wr * wr0 - wi * wi0; wi = wr * wi0 + wi * wr0; wr = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

function stepResponse(inputs, outputs, dt) {
  const n = Math.min(4096, 2 ** Math.floor(Math.log2(inputs.length)));
  const hop = Math.max(512, Math.floor(n / 4));
  if (n < 256 || inputs.length < n || !(dt > 0)) return [];
  const xr = new Float64Array(n), xi = new Float64Array(n), yr = new Float64Array(n), yi = new Float64Array(n);
  const cr = new Float64Array(n), ci = new Float64Array(n), xx = new Float64Array(n);
  const win = Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  let count = 0;
  for (let start = 0; start + n <= inputs.length; start += hop) {
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += inputs[start + i]; my += outputs[start + i]; }
    mx /= n; my /= n;
    for (let i = 0; i < n; i++) { xr[i] = (inputs[start + i] - mx) * win[i]; yr[i] = (outputs[start + i] - my) * win[i]; xi[i] = yi[i] = 0; }
    fft(xr, xi); fft(yr, yi);
    for (let k = 0; k < n; k++) { cr[k] += xr[k] * yr[k] + xi[k] * yi[k]; ci[k] += xr[k] * yi[k] - xi[k] * yr[k]; xx[k] += xr[k] * xr[k] + xi[k] * xi[k]; }
    count++;
  }
  if (!count) return [];
  let max = 0;
  for (let k = 0; k < n; k++) if (xx[k] > max) max = xx[k];
  for (let k = 0; k < n; k++) {
    const f = Math.min(k, n - k) / (n * dt);
    const cutoff = 1 / (1 + Math.exp(Math.min(60, Math.max(-60, (f - 25) / 2))));
    const a = cutoff / (xx[k] + max * 1e-5);
    xr[k] = cr[k] * a; xi[k] = ci[k] * a;
  }
  fft(xr, xi, true);
  const length = Math.min(Math.floor(0.5 / dt), n / 2);
  let total = 0; const out = [];
  for (let i = 0; i < length; i++) { total += xr[i]; out.push([i * dt, total]); }
  let peak = 0;
  for (const point of out) peak = Math.max(peak, Math.abs(point[1]));
  peak ||= 1;
  return out.map(([t, y]) => [Number(t.toFixed(4)), Number((y / peak).toFixed(4))]);
}

function summarize(csv, logName, metadata = {}) {
  const { index, data } = csv;
  const timeCol = index['time (us)'];
  const throttleCol = index['rcCommand[3]'];
  const pCols = [0, 1, 2].map(a => index[`axisP[${a}]`]);
  const gyroPrefix = ['gyroADC', 'gyroData', 'ugyroADC'].find(prefix => index[`${prefix}[0]`] !== undefined);
  if (!gyroPrefix || pCols.some(i => i === undefined)) throw new Error('У логу бракує даних gyro або axisP для аналізу.');
  const gyroCols = [0, 1, 2].map(a => index[`${gyroPrefix}[${a}]`]);
  const pCoeffs = [0, 1, 2].map(a => Number(metadata[`${['roll', 'pitch', 'yaw'][a]}PID`]?.split(',')[0]) || 0);
  const sampleStep = data.length > 1 ? (data[data.length - 1][timeCol] - data[0][timeCol]) / (data.length - 1) : 0;
  const dt = sampleStep / 1e6;
  const stride = Math.max(1, Math.ceil(data.length / 5000));
  const traces = axes.map((name, a) => {
    const samples = [], inputs = [], outputs = [];
    const gain = pCoeffs[a] > 0 ? 0.032029 * pCoeffs[a] : 1;
    for (const row of data) {
      const gyro = row[gyroCols[a]], pterm = row[pCols[a]];
      inputs.push(pCoeffs[a] > 0 ? gyro + pterm / gain : gyro + pterm);
      outputs.push(gyro);
    }
    for (let r = 0; r < data.length; r += stride) samples.push([data[r][timeCol] / 1e6, inputs[r], outputs[r]]);
    const peak = values => values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    return { name, samples, response: stepResponse(inputs, outputs, dt), inputPeak: Math.round(peak(samples.map(p => p[1]))), gyroPeak: Math.round(peak(samples.map(p => p[2]))), p: pCoeffs[a] || null };
  });
  const throttleMax = Number(metadata.maxThrottle) || 2000;
  const throttle = throttleCol === undefined ? [] : data.filter((_, i) => i % stride === 0).map(row => [row[timeCol] / 1e6, Math.max(0, Math.min(100, (row[throttleCol] - 1000) * 100 / (throttleMax - 1000)))]);
  return { name: logName, duration: data.length ? (data[data.length - 1][timeCol] - data[0][timeCol]) / 1e6 : 0, sampleRate: sampleStep > 0 ? Math.round(1e6 / sampleStep) : 0, rows: data.length, throttle, traces };
}

function extractMetadata(bytes) {
  const text = new TextDecoder('latin1').decode(bytes);
  const metadata = { rollPID: [], pitchPID: [], yawPID: [], maxThrottle: [] };
  const keys = { 'rollPID:': 'rollPID', 'pitchPID:': 'pitchPID', 'yawPID:': 'yawPID', 'maxthrottle:': 'maxThrottle' };
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('H ')) continue;
    for (const [key, out] of Object.entries(keys)) if (line.startsWith(`H ${key}`)) metadata[out].push(line.slice(2 + key.length).trim());
  }
  return metadata;
}

async function decoder() {
  decoderPromise ||= createBlackboxDecoder({ print: () => {}, printErr: msg => postMessage({ type: 'log', text: msg }) });
  return decoderPromise;
}

async function analyze(file) {
  if (!/\.bbl$/i.test(file.name)) throw new Error('Потрібен файл із розширенням .BBL.');
  postMessage({ type: 'progress', text: 'Завантажую decoder у браузер…' });
  const module = await decoder();
  postMessage({ type: 'progress', text: 'Читаю BBL і декодую польотні сесії…' });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const metadata = extractMetadata(bytes);
  const safeName = 'flight.BBL';
  module.FS.writeFile(`/${safeName}`, bytes);
  try { module.callMain([`/${safeName}`]); }
  catch (error) { if (!(error?.name === 'ExitStatus' && error.status === 0)) throw error; }
  const files = module.FS.readdir('/').filter(name => /^flight\.\d+\.csv$/i.test(name)).sort();
  if (!files.length) throw new Error('Decoder не знайшов польотну сесію у BBL.');
  postMessage({ type: 'progress', text: `Рахую графіки для ${files.length} сесій…` });
  const sessions = files.map(name => {
    const number = Number(/\.(\d+)\.csv$/i.exec(name)?.[1] || 1) - 1;
    const sessionMetadata = Object.fromEntries(Object.entries(metadata).map(([key, values]) => [key, values[number] || values[0] || '']));
    const csv = new TextDecoder().decode(module.FS.readFile(`/${name}`));
    return summarize(parseCsv(csv), name.replace(/\.csv$/i, ''), sessionMetadata);
  });
  for (const name of module.FS.readdir('/')) if (name.startsWith('flight.')) module.FS.unlink(`/${name}`);
  postMessage({ type: 'done', name: file.name, sessions });
}

onmessage = async event => {
  try { await analyze(event.data.file); }
  catch (error) { postMessage({ type: 'error', message: error?.message || 'Помилка декодування BBL.' }); }
};
