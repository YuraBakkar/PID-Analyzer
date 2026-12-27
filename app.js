const dropzone = document.querySelector('#dropzone');
const input = document.querySelector('#file');
const progress = document.querySelector('#progress');
const errorBox = document.querySelector('#error');
const results = document.querySelector('#results');
const warning = document.querySelector('#decoder-warning');
let sessions = [], sessionIndex = 0, axisIndex = 0;
let activeWorker;
let installPrompt;

document.querySelector('#browse').addEventListener('click', e => { e.stopPropagation(); input.click(); });
dropzone.addEventListener('click', () => input.click());
dropzone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
input.addEventListener('change', () => { if (input.files[0]) analyze(input.files[0]); });
for (const event of ['dragenter', 'dragover']) dropzone.addEventListener(event, e => { e.preventDefault(); dropzone.classList.add('drag'); });
for (const event of ['dragleave', 'drop']) dropzone.addEventListener(event, e => { e.preventDefault(); dropzone.classList.remove('drag'); });
dropzone.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) analyze(f); });
document.querySelectorAll('.tab').forEach(tab => tab.addEventListener('click', () => { axisIndex = Number(tab.dataset.axis); document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab)); render(); }));
document.querySelector('#session-select').addEventListener('change', e => { sessionIndex = Number(e.target.value); render(); });
window.addEventListener('resize', () => { if (!results.classList.contains('hidden')) renderCharts(); });
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  document.querySelector('#install-app').classList.remove('hidden');
});
document.querySelector('#install-app').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = undefined;
  document.querySelector('#install-app').classList.add('hidden');
});
window.addEventListener('appinstalled', () => document.querySelector('#install-app').classList.add('hidden'));
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/service-worker.js', { scope: '/' }).catch(() => {}));
}

async function analyze(file) {
  activeWorker?.terminate();
  errorBox.classList.add('hidden'); results.classList.add('hidden'); warning.classList.add('hidden'); progress.classList.remove('hidden');
  document.querySelector('#progress-title').textContent = `Аналізую ${file.name}`;
  document.querySelector('#progress-copy').textContent = 'Файл обробляється локально у браузері';
  try {
    const data = await new Promise((resolve, reject) => {
      activeWorker = new Worker('/decoder-worker.js', { type: 'module' });
      activeWorker.onmessage = event => {
        const message = event.data;
        if (message.type === 'progress') document.querySelector('#progress-copy').textContent = message.text;
        if (message.type === 'done') resolve(message);
        if (message.type === 'error') reject(new Error(message.message));
      };
      activeWorker.onerror = () => reject(new Error('Не вдалося завантажити WebAssembly decoder. Перевір наявність wasm/blackbox-decoder.mjs і .wasm.'));
      activeWorker.postMessage({ file });
    });
    sessions = data.sessions; sessionIndex = 0;
    const select = document.querySelector('#session-select');
    select.innerHTML = sessions.map((s, i) => `<option value="${i}">${escapeHtml(s.name)}</option>`).join('');
    document.querySelector('#report-name').textContent = data.name;
    results.classList.remove('hidden');
    render();
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
    if (err.message.includes('WebAssembly decoder')) warning.classList.remove('hidden');
  }
  finally { activeWorker?.terminate(); activeWorker = undefined; progress.classList.add('hidden'); input.value = ''; }
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function render() {
  const s = sessions[sessionIndex];
  document.querySelector('#stats').innerHTML = `<div class="stat"><span>Тривалість сесії</span><strong>${s.duration.toFixed(1)} <small>сек</small></strong></div><div class="stat"><span>Частота семплів</span><strong>${s.sampleRate.toLocaleString('uk-UA')} <small>Hz</small></strong></div><div class="stat"><span>Рядків даних</span><strong>${s.rows.toLocaleString('uk-UA')}</strong></div>`;
  renderCharts();
}
function drawChart(canvas, series, opts = {}) {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, rect.width * dpr); canvas.height = Math.max(1, rect.height * dpr);
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const w = rect.width, h = rect.height, m = { l: 48, r: 13, t: 10, b: 27 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  const allX = series.flatMap(s => s.points.map(p => p[0])).filter(Number.isFinite);
  const allY = series.flatMap(s => s.points.map(p => p[1])).filter(Number.isFinite);
  if (!allX.length) { ctx.fillStyle = '#819087'; ctx.font = '12px sans-serif'; ctx.fillText(opts.empty || 'Недостатньо сигналу для розрахунку', m.l, h / 2); return; }
  const x0 = opts.xDomain?.[0] ?? Math.min(...allX), x1 = opts.xDomain?.[1] ?? Math.max(...allX);
  let y0 = opts.yDomain?.[0] ?? Math.min(...allY), y1 = opts.yDomain?.[1] ?? Math.max(...allY);
  if (y0 === y1) { y0 -= 1; y1 += 1; } const pad = (y1 - y0) * .06; if (!opts.yDomain) { y0 -= pad; y1 += pad; }
  const X = x => m.l + (x - x0) / ((x1 - x0) || 1) * pw, Y = y => m.t + (y1 - y) / (y1 - y0) * ph;
  ctx.font = '10px DM Mono, monospace'; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = m.t + ph * i / 4, val = y1 - (y1 - y0) * i / 4; ctx.strokeStyle = '#29342d'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke(); ctx.fillStyle = '#7c8980'; ctx.textAlign = 'right'; ctx.fillText(opts.formatY ? opts.formatY(val) : val.toFixed(0), m.l - 8, y + 3); }
  for (let i = 0; i <= 4; i++) { const x = m.l + pw * i / 4, val = x0 + (x1 - x0) * i / 4; ctx.strokeStyle = '#222d26'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke(); ctx.fillStyle = '#7c8980'; ctx.textAlign = 'center'; ctx.fillText(opts.formatX ? opts.formatX(val) : `${val.toFixed(0)}s`, x, h - 7); }
  for (const line of series) { ctx.beginPath(); ctx.strokeStyle = line.color; ctx.lineWidth = line.width || 1.5; let begun = false; for (const [x, y] of line.points) { if (!Number.isFinite(x) || !Number.isFinite(y)) continue; if (!begun) { ctx.moveTo(X(x), Y(y)); begun = true; } else ctx.lineTo(X(x), Y(y)); } ctx.stroke(); }
}
function renderCharts() {
  const s = sessions[sessionIndex], tr = s.traces[axisIndex];
  drawChart(document.querySelector('#response-chart'), [{ points: tr.response || [], color: '#6ac582', width: 2 }], { xDomain: [0, .5], yDomain: [0, 1.2], formatX: x => `${Math.round(x * 1000)}ms`, formatY: y => y.toFixed(1), empty: 'Замало збудження в цьому логу для надійної оцінки' });
  drawChart(document.querySelector('#trace-chart'), [{ points: tr.samples.map(p => [p[0], p[1]]), color: '#6ac582' }, { points: tr.samples.map(p => [p[0], p[2]]), color: '#7aa7ef' }], { formatX: x => `${x.toFixed(0)}s` });
  drawChart(document.querySelector('#throttle-chart'), [{ points: s.throttle, color: '#e9bc71' }], { yDomain: [0, 100], formatX: x => `${x.toFixed(0)}s`, formatY: y => `${Math.round(y)}` });
}

