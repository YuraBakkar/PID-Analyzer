const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const root = __dirname;
const port = Number(process.env.PORT || 4173);
const decoder = process.env.BLACKBOX_DECODE || path.join(root, 'bin', process.platform === 'win32' ? 'blackbox_decode.exe' : 'blackbox_decode');
const MAX_UPLOAD = 512 * 1024 * 1024;

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

function decode(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(decoder, [file], { cwd: path.dirname(file), windowsHide: true });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => reject(new Error(`Не вдалося запустити blackbox_decode: ${err.message}`)));
    child.on('close', code => code === 0 ? resolve(stderr) : reject(new Error(`blackbox_decode завершився з кодом ${code}. ${stderr.slice(-1800)}`)));
  });
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/);
  const headerIndex = lines.findIndex(line => /(^|,)\s*time \(us\)\s*(,|$)/i.test(line));
  if (headerIndex < 0) throw new Error('Decoder не створив очікуваний CSV із колонкою time (us).');
  const split = line => line.split(',').map(v => v.trim().replace(/^"|"$/g, ''));
  const headers = split(lines[headerIndex]);
  const index = Object.fromEntries(headers.map((h, i) => [h, i]));
  const data = [];
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const fields = split(lines[i]);
    if (fields.length !== headers.length) continue;
    data.push(fields.map(v => Number(v)));
  }
  return { headers, index, data };
}

const axes = ['Roll', 'Pitch', 'Yaw'];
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
  if (n < 256 || inputs.length < n) return [];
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
  const max = Math.max(...xx);
  // Smooth low input energy bins with a small Wiener floor and limit the estimate to 25 Hz.
  for (let k = 0; k < n; k++) {
    const f = Math.min(k, n - k) / (n * dt);
    const cutoff = 1 / (1 + Math.exp(Math.min(60, Math.max(-60, (f - 25) / 2))));
    const denom = xx[k] + max * 1e-5;
    const a = cutoff / denom;
    xr[k] = cr[k] * a; xi[k] = ci[k] * a;
  }
  fft(xr, xi, true);
  const length = Math.min(Math.floor(0.5 / dt), n / 2);
  let total = 0;
  const out = [];
  for (let i = 0; i < length; i++) { total += xr[i]; out.push([i * dt, total]); }
  const peak = Math.max(...out.map(p => Math.abs(p[1]))) || 1;
  return out.map(([t, y]) => [Number(t.toFixed(4)), Number((y / peak).toFixed(4))]);
}

function summarize(csv, logName, metadata = {}) {
  const { headers, index, data } = csv;
  const col = (names) => names.map(name => index[name]).find(i => i !== undefined);
  const timeCol = col(['time (us)']);
  const throttleCol = col(['rcCommand[3]']);
  const pCols = [0, 1, 2].map(a => col([`axisP[${a}]`]));
  const gyroPrefix = ['gyroADC', 'gyroData', 'ugyroADC'].find(prefix => index[`${prefix}[0]`] !== undefined);
  if (!gyroPrefix || pCols.some(i => i === undefined)) throw new Error('У цьому логу бракує даних gyro або axisP для аналізу.');
  const gyroCols = [0, 1, 2].map(a => index[`${gyroPrefix}[${a}]`]);
  const pCoeffs = [0, 1, 2].map(a => {
    const name = `${['roll', 'pitch', 'yaw'][a]}PID`;
    return Number(metadata[name]?.split(',')[0]) || 0;
  });
  // Blackbox CSV normally has no metadata rows; use a conservative fallback if the PID header is absent.
  const sampleStep = data.length > 1 ? (data[data.length - 1][timeCol] - data[0][timeCol]) / (data.length - 1) : 0;
  const stride = Math.max(1, Math.ceil(data.length / 5000));
  const traces = axes.map((name, a) => {
    const samples = [], inputs = [], outputs = [];
    const dt = sampleStep / 1e6;
    const gain = pCoeffs[a] > 0 ? 0.032029 * pCoeffs[a] : 1;
    for (const row of data) {
      const gyro = row[gyroCols[a]], pterm = row[pCols[a]];
      inputs.push(pCoeffs[a] > 0 ? gyro + pterm / gain : gyro + pterm);
      outputs.push(gyro);
    }
    for (let r = 0; r < data.length; r += stride) {
      const row = data[r];
      const t = row[timeCol] / 1e6;
      samples.push([t, inputs[r], outputs[r]]);
    }
    const magnitude = values => values.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const inputPeak = magnitude(samples.map(s => s[1]));
    const outputPeak = magnitude(samples.map(s => s[2]));
    return { name, samples, response: stepResponse(inputs, outputs, dt), inputPeak: Math.round(inputPeak), gyroPeak: Math.round(outputPeak), p: pCoeffs[a] || null };
  });
  const throttleMax = Number(metadata.maxThrottle) || 2000;
  const throttle = throttleCol === undefined ? [] : data.filter((_, i) => i % stride === 0).map(row => [row[timeCol] / 1e6, Math.max(0, Math.min(100, (row[throttleCol] - 1000) * 100 / (throttleMax - 1000)))]);
  return { name: logName, duration: data.length ? (data[data.length - 1][timeCol] - data[0][timeCol]) / 1e6 : 0, sampleRate: sampleStep > 0 ? Math.round(1e6 / sampleStep) : 0, rows: data.length, throttle, traces };
}

function receive(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > MAX_UPLOAD) { reject(new Error('Файл завеликий (максимум 512 МБ).')); req.destroy(); return; } chunks.push(chunk); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/status') {
    return send(res, 200, { decoder: fs.existsSync(decoder), platform: process.platform });
  }
  if (req.method === 'POST' && req.url === '/api/analyze') {
    let dir;
    try {
      const body = await receive(req);
      const fileName = decodeURIComponent(req.headers['x-file-name'] || 'flight.BBL');
      if (!/\.bbl$/i.test(fileName)) throw new Error('Потрібен файл із розширенням .BBL.');
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pid-analyzer-'));
      const input = path.join(dir, path.basename(fileName));
      fs.writeFileSync(input, body);
      const header = fs.readFileSync(input, 'latin1').split(/\r?\n/).filter(line => line.startsWith('H '));
      const metadata = { rollPID: [], pitchPID: [], yawPID: [], maxThrottle: [] };
      const keyMap = { 'rollPID:': 'rollPID', 'pitchPID:': 'pitchPID', 'yawPID:': 'yawPID', 'maxthrottle:': 'maxThrottle' };
      for (const line of header) for (const [key, out] of Object.entries(keyMap)) if (line.startsWith(`H ${key}`)) metadata[out].push(line.slice(2 + key.length).trim());
      await decode(input);
      const csvFiles = fs.readdirSync(dir).filter(f => /\.\d+\.csv$/i.test(f)).sort();
      if (!csvFiles.length) throw new Error('Decoder не знайшов жодної flight session у файлі.');
      const sessions = csvFiles.map(f => {
        const sessionNumber = Number(/\.(\d+)\.csv$/i.exec(f)?.[1] || 1) - 1;
        const sessionMetadata = Object.fromEntries(Object.entries(metadata).map(([key, values]) => [key, values[sessionNumber] || values[0] || '']));
        return summarize(parseCsv(fs.readFileSync(path.join(dir, f), 'utf8')), f.replace(/\.csv$/i, ''), sessionMetadata);
      });
      send(res, 200, { sessions });
    } catch (err) {
      send(res, 400, { error: err.message || 'Помилка аналізу BBL.' });
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
    return;
  }
  const requested = req.url === '/' ? '/index.html' : decodeURIComponent(req.url.split('?')[0]);
  const file = path.resolve(root, `.${requested}`);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'Not found', 'text/plain');
  const type = file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8';
  send(res, 200, fs.readFileSync(file), type);
});

server.listen(port, '127.0.0.1', () => console.log(`PID Analyzer: http://127.0.0.1:${port}`));
