document.querySelector('#app-version').textContent = `WEB EDITION · v${APP_VERSION}`;
const dropzone = document.querySelector('#dropzone');
const input = document.querySelector('#file');
const progress = document.querySelector('#progress');
const errorBox = document.querySelector('#error');
const results = document.querySelector('#results');
const warning = document.querySelector('#decoder-warning');
const RESPONSE_RANGE = [-1.5, 3.5];
const AXIS_LABELS = ['Roll', 'Pitch', 'Yaw'];
let sessions = [], sessionIndex = 0, axisIndex = 0;
let activeWorker;
let currentView = 'overview-view';
let responseStyle = 'throttle';
let noiseBounds = [[1, 10.1], [1, 100], [1, 100], [0, 4]];

document.querySelector('#browse').addEventListener('click', e => { e.stopPropagation(); input.click(); });
dropzone.addEventListener('click', () => input.click());
dropzone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') input.click(); });
input.addEventListener('change', () => { if (input.files.length) analyze([...input.files]); });
for (const event of ['dragenter', 'dragover']) dropzone.addEventListener(event, e => { e.preventDefault(); dropzone.classList.add('drag'); });
for (const event of ['dragleave', 'drop']) dropzone.addEventListener(event, e => { e.preventDefault(); dropzone.classList.remove('drag'); });
dropzone.addEventListener('drop', e => { if (e.dataTransfer.files.length) analyze([...e.dataTransfer.files]); });
document.querySelectorAll('[data-axis]').forEach(tab => tab.addEventListener('click', () => {
  axisIndex = Number(tab.dataset.axis);
  document.querySelectorAll('[data-axis]').forEach(item => item.classList.toggle('active', item === tab));
  render();
}));
document.querySelectorAll('[data-view]').forEach(tab => tab.addEventListener('click', () => {
  currentView = tab.dataset.view;
  document.querySelectorAll('[data-view]').forEach(item => item.classList.toggle('active', item === tab));
  document.querySelectorAll('.report-view').forEach(view => view.classList.toggle('hidden', view.id !== currentView));
  renderCharts();
}));
document.querySelectorAll('[data-response-style]').forEach(tab => tab.addEventListener('click', () => {
  responseStyle = tab.dataset.responseStyle;
  document.querySelectorAll('[data-response-style]').forEach(item => item.classList.toggle('active', item === tab));
  document.querySelector('#response-throttle-chart').classList.toggle('hidden', responseStyle !== 'throttle');
  document.querySelector('#response-time-chart').classList.toggle('hidden', responseStyle !== 'log-time');
  renderResponse();
}));
document.querySelector('#session-select').addEventListener('change', e => { sessionIndex = Number(e.target.value); render(); });
document.querySelectorAll('[data-bound]').forEach(input => input.addEventListener('change', () => {
  const values = [...document.querySelectorAll('[data-bound]')].map(node => Number(node.value));
  if (values.some(value => !Number.isFinite(value)) || [0, 1, 2].some(i => values[i * 2] <= 0 || values[i * 2] >= values[i * 2 + 1]) || values[6] >= values[7]) return;
  noiseBounds = [[values[0], values[1]], [values[2], values[3]], [values[4], values[5]], [values[6], values[7]]];
  renderNoise();
}));
document.querySelector('#auto-limits').addEventListener('click', () => {
  const limits = sessions[sessionIndex].automaticLimits;
  noiseBounds = limits.map(pair => pair.slice());
  document.querySelectorAll('[data-bound]').forEach((node, i) => { node.value = noiseBounds[Math.floor(i / 2)][i % 2]; });
  renderNoise();
});
document.querySelector('#export-report').addEventListener('click', exportCurrentReport);
const viewer = document.querySelector('#chart-viewer');
const expandIcon = 'M9 4H4v5 M15 4h5v5 M4 15v5h5 M20 15v5h-5';
const collapseIcon = 'M4 9h5V4 M20 9h-5V4 M9 20v-5H4 M15 20v-5h5';

for (const card of document.querySelectorAll('.chart-card')) {
  const title = card.querySelector('.chart-title');
  const name = title.querySelector('.chart-kicker').textContent;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chart-expand';
  button.setAttribute('aria-haspopup', 'dialog');
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path/></svg>';
  title.append(button);

  function setExpanded(expanded) {
    button.title = expanded ? 'Згорнути графік (Esc)' : 'Розгорнути графік';
    button.setAttribute('aria-label', button.title + ' · ' + name);
    button.querySelector('path').setAttribute('d', expanded ? collapseIcon : expandIcon);
  }
  setExpanded(false);
  button.addEventListener('click', () => {
    if (viewer.open) {
      viewer.close();
      return;
    }
    // Move the live chart so its controls and cursor keep working.
    const slot = document.createElement('div');
    slot.className = card.className;
    slot.style.height = card.getBoundingClientRect().height + 'px';
    card.replaceWith(slot);
    viewer.replaceChildren(card);
    viewer.setAttribute('aria-label', name + ' · ' + AXIS_LABELS[axisIndex]);
    setExpanded(true);
    viewer.addEventListener('close', () => {
      slot.replaceWith(card);
      setExpanded(false);
      button.focus({ preventScroll: true });
      renderCharts();
    }, { once: true });
    viewer.showModal();
    button.focus();
    renderCharts();
  });
}
viewer.addEventListener('click', event => {
  if (event.target === viewer) viewer.close();
});
window.addEventListener('resize', () => { if (!results.classList.contains('hidden')) { flightAnalysis.paintRange(); renderCharts(); } });
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/service-worker.js', { scope: '/', updateViaCache: 'none' }).catch(() => {}));
}

function showProgress(percent, text) {
  const value = Math.floor(percent);
  document.querySelector('#progress-bar').value = value;
  document.querySelector('#progress-percent').textContent = value + '%';
  const copy = document.querySelector('#progress-copy');
  if (copy.textContent !== text) copy.textContent = text;
}

function decodeFile(file,update,range) {
  return new Promise((resolve, reject) => {
    activeWorker = new Worker(`/decoder-worker.js?v=${APP_VERSION}`, { type: 'module' });
    activeWorker.onmessage = event => {
      const message = event.data;
      if (message.type === 'progress') update(message.fraction ?? 0, message.text);
      if (message.type === 'done') resolve(message);
      if (message.type === 'error') reject(new Error(message.message));
    };
    activeWorker.onerror = event => reject(new Error(event.message || 'Не вдалося завантажити декодер. Онови сторінку та повтори спробу.'));
    activeWorker.postMessage({ file, range });
  });
}

async function analyze(files) {
  if (!progress.classList.contains('hidden')) return;
  dynamicView.clear();
  activeWorker?.terminate();
  errorBox.classList.add('hidden'); results.classList.add('hidden'); warning.classList.add('hidden'); progress.classList.remove('hidden');
  document.querySelector('#progress-title').textContent = files.length === 1 ? `Аналізую ${files[0].name}` : `Аналізую ${files.length} логів`;
  const failures = [], analyzed = [];
  const totalBytes = files.reduce((sum, file) => sum + Math.max(1, file.size), 0);
  let completedBytes = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const weight = Math.max(1, file.size);
      const update = (fraction, text) => showProgress(
        99 * (completedBytes + weight * fraction) / totalBytes,
        `Файл ${i + 1} з ${files.length} · ${text}`
      );
      update(0, 'Підготовка…');
      try {
        const data = await decodeFile(file,update);
        if (!Array.isArray(data.sessions)) {
          const fields = Object.keys(data).join(', ') || 'none';
          throw new Error(`Decoder завершив файл без списку сесій (отримані поля: ${fields}). Онови сторінку та спробуй ще раз.`);
        }
        if (Array.isArray(data.failures)) failures.push(...data.failures.map(message => `${file.name}: ${message}`));
        for (const session of data.sessions) {
          // An older cached decoder returns bin edges and no resonance tracks.
          for (const trace of session.traces) {
            for (const plot of [trace.noiseGyro, trace.noiseDebug, trace.noiseD]) {
              if (plot && !plot.frequencies && plot.frequencyEdges) {
                const edges = plot.frequencyEdges;
                plot.step = edges[1] - edges[0];
                plot.frequencies = Float64Array.from({ length: plot.rows }, (_, i) => (edges[i] + edges[i + 1]) / 2);
              }
            }
          }
          analyzed.push({ ...session, file, sourceName: file.name });
        }
      } catch (error) {
        failures.push(`${file.name}: ${error.message}`);
        if (error.message.includes('WebAssembly decoder')) warning.classList.remove('hidden');
      } finally {
        completedBytes += weight;
        activeWorker?.terminate(); activeWorker = undefined;
      }
    }
    if (!analyzed.length) throw new Error(failures.join('\n') || 'Не вдалося знайти жодної сесії.');
    sessions = analyzed; sessionIndex = 0;
    const select = document.querySelector('#session-select');
    select.innerHTML = sessions.map((s, i) => `<option value="${i}">${escapeHtml(s.sourceName)} · ${escapeHtml(s.name)}</option>`).join('');
    baseline.replaceChildren(new Option('Без порівняння', ''), ...sessions.map((s, i) => new Option(s.sourceName + ' · ' + s.name, String(i))));
    if (failures.length) { errorBox.textContent = failures.join('\n'); errorBox.classList.remove('hidden'); }
    results.classList.remove('hidden');
    currentView='overview-view';
    document.querySelectorAll('[data-view]').forEach(tab=>tab.classList.toggle('active',tab.dataset.view===currentView));
    document.querySelectorAll('.report-view').forEach(view=>view.classList.toggle('hidden',view.id!==currentView));
    render();
    showProgress(100, 'Звіт готовий');
    await new Promise(resolve => setTimeout(resolve, 350));
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
    if (err.message.includes('WebAssembly decoder')) warning.classList.remove('hidden');
  }
  finally { activeWorker?.terminate(); activeWorker = undefined; progress.classList.add('hidden'); input.value = ''; }
}
function escapeHtml(s) { return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function firmware(session) {
  const type = session.metadata.fwType;
  return type === 'ArduPilot' || type === 'INAV' ? type : 'Betaflight';
}

function render() {
  const s = sessions[sessionIndex];
  const platform = firmware(s);
  const ap = platform === 'ArduPilot', inav = platform === 'INAV';
  const dynamicTab=document.querySelector('[data-view="dyn-view"]');
  dynamicTab.classList.toggle('hidden',!s.metadata.replay);
  if (!s.metadata.replay && currentView==='dyn-view') document.querySelector('[data-view="sim-view"]').click();
  dynamicView.sync(s);
  const tr = s.traces[axisIndex];
  for (const option of baseline.options) {
    option.disabled = !!option.value && (option.value === String(sessionIndex) ||
      firmware(sessions[Number(option.value)]) !== platform);
  }
  if (baseline.selectedOptions[0]?.disabled) baseline.value = '';
  results.classList.toggle('ardupilot', ap);
  results.classList.toggle('inav', inav);
  results.classList.toggle('no-throttle', !tr.diagnosis.hasThrottle);
  for (const note of document.querySelectorAll('.tpa-note')) note.classList.toggle('hidden', tr.tpaPercent == null);
  document.querySelector('#performance-view .chart-kicker').textContent = platform.toUpperCase() + ' · PID PERFORMANCE';
  document.querySelector('#filter-report .chart-kicker').textContent = ap ? 'ARDUPILOT · INS / RATE PID' : inav ? 'INAV · GYRO / D-TERM' : 'BETAFLIGHT · PID TUNING → FILTER SETTINGS';
  document.querySelector('.metadata-card .chart-kicker').textContent = ap ? 'DATAFLASH · PARM' : 'BLACKBOX HEADER';
  document.querySelector('#dlpf-chart').parentElement.classList.toggle('hidden', ap || inav);
  document.querySelector('#noise-debug-chart').parentElement.classList.toggle('hidden', ap);
  document.querySelector('#noise-details').classList.toggle('hidden', ap || inav);
  document.querySelector('#noise-gyro-chart').parentElement.querySelector('h3').textContent = ap ? 'Гіроскоп · ' + s.traces[axisIndex].gyroPrefix : 'Після фільтрації';
  document.querySelector('#noise-gyro-chart').parentElement.querySelector('.chart-kicker').textContent = ap ? 'ARDUPILOT GYRO' : 'FILTERED GYRO';
  document.querySelector('#report-name').textContent = s.sourceName;
  flightAnalysis.timeline(s);
  const rangeInfo=s.range?' · '+s.range.start+'–'+s.range.end+' с':'';
  const sessionLabel=s.sourceName+' · '+s.name+rangeInfo;
  document.querySelector('#session-select').options[sessionIndex].textContent=sessionLabel;
  baseline.options[sessionIndex+1].textContent=sessionLabel;
  diagnostics.quality(s,tr);
  const averageQuality = tr.quality.length ? tr.quality.reduce((sum, value) => sum + value, 0) / tr.quality.length : 0;
  document.querySelector('#stats').innerHTML = `<div class="stat"><span>Тривалість сесії</span><strong>${s.duration.toFixed(1)} <small>сек</small></strong></div><div class="stat"><span>Частота семплів</span><strong>${s.sampleRate.toLocaleString('uk-UA')} <small>Hz</small></strong></div><div class="stat"><span>Рядків даних</span><strong>${s.rows.toLocaleString('uk-UA')}</strong></div><div class="stat"><span>Вікон response</span><strong>${tr.windows.total} <small>усього</small></strong></div><div class="stat"><span>Придатні вікна</span><strong>${tr.windows.eligible} <small>input &gt; 20°/s</small></strong></div><div class="stat"><span>Low / high windows</span><strong>${tr.windows.low} / ${tr.windows.high}</strong></div><div class="stat"><span>Середня вага якості</span><strong>${(averageQuality * 100).toFixed(0)}<small>%</small></strong></div><div class="stat"><span>P gain</span><strong>${tr.p || '—'}</strong></div>`;
  const meta = s.metadata;
  const details = ap ? [
    ['Firmware',meta.version || 'ArduPilot'], ['Ціль / вимірювання',meta.source],
    ['Газ',meta.throttle], ['Спектр',tr.gyroPrefix],
    ...['roll','pitch','yaw'].map((axis,i)=>[AXIS_LABELS[i]+' · P / I / D',meta[axis+'PID']]),
    ...Object.entries(meta.p).filter(([key])=>/^INS_(GYRO_FILTER|HNTC[H2]_(ENABLE|FREQ|MODE|BW|ATT|REF|HMNCS)|RAW_LOG_OPT|LOG_BAT_OPT)$/.test(key))
      .map(([key,value])=>[key,String(value)])
  ] : inav ? [
    ['Firmware', meta.version || 'INAV'], ['Firmware date', meta.date], ['Craft', meta.craftName],
    ['Профіль', meta.platform === 'mc' ? 'Multicopter' : meta.platform === 'fw' ? 'Fixed wing' : '—'],
    ['Ціль', tr.performanceData.source], ['Gyro', [tr.rawPrefix,tr.filteredPrefix].filter(Boolean).join(' / ')],
    ...AXIS_LABELS.map((label,i)=>[label + ' · P / I / D / ' + tr.feedforwardLabel,meta[s.traces[i].name+'PID']]),
    ['Throttle min / max', [meta.minThrottle,meta.maxThrottle].join(' / ')], ['Rates',meta.rates],
    ...tr.filters.settings
  ] : [
    ['Firmware', `${meta.fwType} ${meta.version}`], ['Firmware date', meta.date], ['Craft', meta.craftName], ['PID roll / pitch / yaw', `${meta.rollPID} / ${meta.pitchPID} / ${meta.yawPID}`],
    ['RC rate / expo', `${meta.rcRate} / ${meta.rcExpo}`], ['Yaw rate / expo', `${meta.rcYawRate} / ${meta.rcYawExpo}`],
    ['Rates', meta.rates], ['Deadband / yaw', `${meta.deadBand} / ${meta.yawDeadBand}`], ['Throttle min / TPA / max', `${meta.minThrottle} / ${meta.tpa_breakpoint} / ${meta.maxThrottle}`],
    ['Dynamic throttle PID', meta.dynThrottle], ['D setpoint weight', meta.dTermSetPoint], ['VBAT compensation', meta.vbatComp],
    ['Gyro LPF', `${meta.gyro_lpf} ${meta.gyro_lowpass_type} @ ${meta.gyro_lowpass_hz} Hz`], ['Gyro notch', `${meta.gyro_notch_hz} / ${meta.gyro_notch_cutoff}`],
    ['D LPF / notch', `${meta.dterm_filter_type} @ ${meta.dterm_lpf_hz} Hz / ${meta.dterm_notch_hz} / ${meta.dterm_notch_cutoff}`], ['Yaw LPF', `${meta.yaw_lpf_hz} Hz`], ['Debug mode', meta.debug_mode]
  ];
  document.querySelector('#metadata-grid').innerHTML = details.map(([label, value]) => `<div class="metadata-item"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value || '—')}</strong></div>`).join('');
  document.querySelectorAll('[data-bound]').forEach((node, i) => { node.value = noiseBounds[Math.floor(i / 2)][i % 2]; });
  renderCharts();
}
function drawChart(canvas, series, opts = {}) {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, rect.width * dpr); canvas.height = Math.max(1, rect.height * dpr);
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const w = rect.width, h = rect.height, m = { l: 48, r: opts.rightMargin ?? 13, t: 10, b: 27 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  const allX = series.flatMap(s => s.points.map(p => p[0])).filter(Number.isFinite);
  const allY = series.flatMap(s => s.points.map(p => p[1])).filter(Number.isFinite);
  if (!allX.length || !allY.length) { ctx.fillStyle = '#819087'; ctx.font = '12px sans-serif'; ctx.fillText(opts.empty || 'Недостатньо сигналу для розрахунку', m.l, h / 2); return; }
  const x0 = opts.xDomain?.[0] ?? Math.min(...allX), x1 = opts.xDomain?.[1] ?? Math.max(...allX);
  let y0 = opts.yDomain?.[0] ?? Math.min(...allY), y1 = opts.yDomain?.[1] ?? Math.max(...allY);
  if (y0 === y1) { y0 -= 1; y1 += 1; } const pad = (y1 - y0) * .06; if (!opts.yDomain) { y0 -= pad; y1 += pad; }
  const X = x => m.l + (x - x0) / ((x1 - x0) || 1) * (w - m.l - m.r), Y = y => m.t + (y1 - y) / (y1 - y0) * ph;
  ctx.font = '10px DM Mono, monospace'; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) { const y = m.t + ph * i / 4, val = y1 - (y1 - y0) * i / 4; ctx.strokeStyle = '#29342d'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke(); ctx.fillStyle = '#7c8980'; ctx.textAlign = 'right'; ctx.fillText(opts.formatY ? opts.formatY(val) : val.toFixed(0), m.l - 8, y + 3); }
  for (let i = 0; i <= 4; i++) { const x = m.l + pw * i / 4, val = x0 + (x1 - x0) * i / 4; ctx.strokeStyle = '#222d26'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke(); ctx.fillStyle = '#7c8980'; ctx.textAlign = 'center'; ctx.fillText(opts.formatX ? opts.formatX(val) : `${val.toFixed(0)}s`, x, h - 7); }
  for (const y of opts.hlines || []) { if (y < y0 || y > y1) continue; ctx.strokeStyle = '#df7770'; ctx.setLineDash([5, 4]); ctx.beginPath(); ctx.moveTo(m.l, Y(y)); ctx.lineTo(w - m.r, Y(y)); ctx.stroke(); ctx.setLineDash([]); }
  for (const line of series) {
    if (line.fillColor && line.points.length) {
      ctx.beginPath(); ctx.moveTo(X(line.points[0][0]), Y(line.fillTo ?? 0));
      for (const [x, y] of line.points) if (Number.isFinite(x) && Number.isFinite(y)) ctx.lineTo(X(x), Y(y));
      ctx.lineTo(X(line.points.at(-1)[0]), Y(line.fillTo ?? 0)); ctx.closePath(); ctx.fillStyle = line.fillColor; ctx.fill();
    }
    ctx.beginPath(); ctx.strokeStyle = line.color; ctx.lineWidth = line.width || 1.5; let begun = false;
    for (const [x, y] of line.points) { if (!Number.isFinite(x) || !Number.isFinite(y)) { begun = false; continue; } if (!begun) { ctx.moveTo(X(x), Y(y)); begun = true; } else ctx.lineTo(X(x), Y(y)); }
    ctx.stroke();
  }
}
const baseline = document.querySelector('#baseline');
baseline.addEventListener('change', renderPerformance);

const performanceRows = [
  ['rms', 'Помилка RMS, °/с'], ['errorPeak', 'Макс. |помилка|, °/с'],
  ['delay', 'Затримка до 10%, мс'], ['rise', 'Наростання, мс'],
  ['overshoot', 'Переліт, %'], ['settling', 'Стабілізація, мс'],
  ['undershoot', 'Провал після піка, %'], ['ringHz', 'Коливання відгуку, Hz'], ['amplitude', 'Амплітуда, %'],
  ['frequency', 'Пік спектра помилки, Hz'], ['iPeak', 'Макс. |I|'], ['dRms', 'D RMS'],
  ['upper', 'Мотори ≥ 99%, %'], ['lower', 'Мотори ≤ 1%, %']
];

function metricValue(session, axis, key) {
  if (key === 'upper' || key === 'lower') return session.motors?.[key];
  const data = session.traces[axis].performanceData;
  return key === 'frequency' ? data?.errorPeak : data?.metrics[key];
}

function renderPerformance() {
  const session = sessions[sessionIndex], trace = session.traces[axisIndex];
  const data = trace.performanceData;
  const reference = baseline.value ? sessions[Number(baseline.value)] : null;
  const format = value => Number.isFinite(value) ? (trace.ardu && value && Math.abs(value) < 0.1 ? value.toPrecision(3) : value.toFixed(2)) : '—';
  const header = AXIS_LABELS.map((label, i) => `<th class="${i === axisIndex ? 'chosen' : ''}">${label}</th>`).join('');
  const rows = performanceRows.map(([key, label]) => {
    const shared = key === 'upper' || key === 'lower';
    const cells = AXIS_LABELS.slice(0, shared ? 1 : 3).map((_, i) => {
      const value = metricValue(session, i, key);
      let detail = '';
      if (reference) {
        const prior = metricValue(reference, i, key);
        const diff = value - prior;
        const delta = Number.isFinite(value) && Number.isFinite(prior) ? ` (Δ ${diff > 0 ? '+' : ''}${format(diff)})` : '';
        detail = `<small>${format(prior)}${delta}</small>`;
      }
      return `<td colspan="${shared ? 3 : 1}" class="${!shared && i === axisIndex ? 'chosen' : ''}">${format(value)}${detail}</td>`;
    }).join('');
    return `<tr><th scope="row">${label}</th>${cells}</tr>`;
  }).join('');
  document.querySelector('#metric-table').innerHTML = `<table><thead><tr><th>Метрика</th>${header}</tr></thead><tbody>${rows}</tbody></table>`;
  function describe(s) {
    const t = s.traces[axisIndex], source = t.performanceData?.source;
    const target = source === 'P' ? 'оцінка через P' : source || 'немає цілі';
    return `${AXIS_LABELS[axisIndex]} · ${target} · PID ${s.metadata[t.name + 'PID'] || '—'} · ${s.sampleRate} Hz`;
  }
  document.querySelector('#metric-source').textContent = describe(session) + (reference ? ' / Попередня сесія · ' + describe(reference) : '');
  const hints = [];
  const support = trace.diagnosis.low;
  if (support.confidence === 'low' || (!support.metrics && trace.performanceData.source))
    hints.push(insightItem('caution','Обмежена достовірність','Показники відгуку потребують перевірки. Відкрий «Якість логу» для цієї осі.'));
  if (trace.pidAdvice) hints.push(...trace.pidAdvice.filter(a=> a.kind!=='caution' || support.confidence!=='low').map(a=>insightItem(a.kind,a.title,a.text)));
  else if (!data?.source || !trace.filteredPrefix) hints.push(insightItem('caution', 'Неповний запис', 'Для оцінки відстеження потрібні gyro після фільтрів і setpoint або axisP з відомим P.'));
  else if (data.source === 'P') hints.push(insightItem('caution', 'Ціль реконструйована', 'Помилка оцінена за P. Зміна підсилення під час польоту може спотворити результат.'));
  if (reference && data?.source !== reference.traces[axisIndex].performanceData?.source) hints.push(insightItem('caution', 'Різні джерела команди', 'Різницю метрик не можна приписати лише змінам PID.'));
  if (session.motors?.upper > 0) hints.push(insightItem('info', 'Мотори біля верхньої межі', 'Зістав піки помилки з командами моторів. Поблизу максимуму може бракувати запасу для корекції.'));
  if (!trace.pidAdvice && support.confidence !== 'low' && data?.metrics.overshoot > diagnostics.limits.overshoot) hints.push(insightItem('caution', 'Переліт понад обраний поріг', 'Звір зупинки після маневрів з графіками P, D і Feedforward. Перед зміною демпфування перевір шум D-term.'));
  if (data?.errorPeak) hints.push(insightItem('info', 'Коливання помилки', `Порівняй смугу біля ${format(data.errorPeak)} Hz зі спектрами Gyro та D-term. Частота сама по собі не визначає причину.`));
  if (!trace.pidAdvice) hints.push(insightItem('hint', 'I та Feedforward', 'Перевір, чи довго I залишається великим після маневру і чи збігається переліт з імпульсом F. За одним максимумом I підсилення не визначити.'));
  document.querySelector('#performance-hints').innerHTML = hints.join('');

  const series = data?.series || {};
  function chart(id, lines, empty, unit) {
    const canvas = document.getElementById(id + '-chart');
    const active = lines.filter(([, points]) => points?.length);
    const legend = canvas.parentElement.querySelector('.legend');
    legend.replaceChildren();
    if (unit) canvas.parentElement.querySelector('.chart-unit').textContent = unit;
    for (const [label, , color] of active) {
      const span = document.createElement('span'), swatch = document.createElement('i');
      swatch.className = 'line';
      swatch.style.background = color;
      span.append(swatch, label);
      legend.append(span);
    }
    if (!active.length) legend.textContent = empty;
    drawChart(canvas, active.map(([, points, color]) => ({ points, color })), {
      empty: 'Немає даних', formatY: value => Number(value.toFixed(trace.ardu && id === 'terms' ? 5 : 2)).toString(),
      formatX: value => value.toFixed(1) + 's', rightMargin: 24
    });
  }
  const blue = '#7aa7ef', green = '#6ac582', amber = '#e9bc71';
  chart('tracking', [[trace.pidAdvice ? data.source : data?.source === 'P' ? 'Оцінка через P' : 'Setpoint', series.target, green], ['Gyro', series.gyro, blue]], 'Потрібні setpoint і gyro.');
  chart('error', [['Ціль − gyro', series.error, amber]], 'Бракує цілі або gyro після фільтрації.');
  chart('terms', ['P','I','D','F'].map((term, i) => [term === 'F' ? (trace.feedforwardLabel || 'Feedforward') : term, series[term], [green,blue,amber,'#ff9bd5'][i]]), 'Бракує запису PID.');
  chart('dlpf', series.before && series.after ? [['До фільтрів', series.before, amber], ['Після DMin/DMax, до TPA', series.after, blue]] : [],
    axisIndex === 2 ? 'D_LPF доступний для Roll і Pitch.' : 'Потрібен debug_mode D_LPF із двома активними каналами цієї осі.');
  const motor = session.motors;
  chart('motors', [['Мінімум', motor?.points.map(p => [p[0], p[1]]), blue], ['Максимум', motor?.points.map(p => [p[0], p[2]]), amber]],
    'Немає команд моторів у робочому діапазоні.', motor?.scaled ? '%' : 'сирі значення');
}

function renderCharts() {
  const s=sessions[sessionIndex], tr=s.traces[axisIndex];
  document.querySelector('#export-report').disabled=currentView==='dyn-view' && !dynamicView.ready();
  if (currentView==='dyn-view') return dynamicView.draw(axisIndex);
  if (currentView==='overview-view') return flightAnalysis.overview(s);
  if (currentView==='sim-view') return flightAnalysis.simulate(s,tr);
  if (currentView==='bode-view') return flightAnalysis.bode(tr);
  if (currentView === 'throttle-view') {
    const session = sessions[sessionIndex];
    return diagnostics.throttle(session,session.traces[axisIndex]);
  }
  if (currentView === 'performance-view') return renderPerformance();
  if (currentView === 'noise-view') renderNoise(); else renderResponse();
  renderInsights();
}

function insightItem(kind, title, text) {
  return `<div class="insight-item ${kind}"><strong>${escapeHtml(title)}</strong><p>${escapeHtml(text)}</p></div>`;
}

function renderInsights() {
  const session = sessions[sessionIndex];
  if (!session?.traces?.[axisIndex]) return;
  const trace = session.traces[axisIndex];
  const responseBox = document.querySelector('#response-insights');
  const noiseBox = document.querySelector('#noise-insights');
  if (!responseBox || !noiseBox) return;

  const report = trace.filters;
  document.querySelector('#filter-report').hidden = !report;
  if (report) {
    document.querySelector('#filter-axis').textContent = AXIS_LABELS[axisIndex];
    document.querySelector('#filter-settings').innerHTML = report.settings.map(([label, value]) =>
      `<div><strong>${escapeHtml(label)}</strong>${escapeHtml(value)}</div>`).join('');
    document.querySelector('#filter-actions').innerHTML = report.actions.map(item =>
      insightItem(item.kind, item.title, item.text)).join('');
  }
  const support = trace.diagnosis.low;
  if ((!support.metrics || support.confidence === 'low') && trace.performanceData.source) {
    responseBox.innerHTML = insightItem('caution','Обмежена достовірність','Перевір якість логу й повтори маневри. Цієї кривої недостатньо для підбору PID.');
    if (trace.pidAdvice) return;
  }
  if (trace.pidAdvice) {
    responseBox.innerHTML = trace.pidAdvice.map(a=>insightItem(a.kind,a.title,a.text)).join('');
    return;
  }
  const selectedWindows = trace.windows.low;
  const responseLevel = info => info.metrics && ({
    settled:info.metrics.level, peak:info.metrics.level*(1+info.metrics.overshoot/100), overshoot:info.metrics.overshoot/100
  });
  const low = responseLevel(support), high = responseLevel(trace.diagnosis.high);
  const responseItems = [];
  if (trace.performanceData && !trace.performanceData.source) {
    responseItems.push(insightItem('caution', 'Немає цілі', 'Увімкни запис setpoint або P для розрахунку відгуку.'));
  } else if (trace.rawPrefix && !trace.filteredPrefix) {
    responseItems.push(insightItem('caution', 'Доступний лише gyro до фільтрів', 'Відгук побудовано за ' + trace.rawPrefix + '. Для оцінки PID потрібен запис gyro після фільтрації.'));
  } else if (selectedWindows < 10 || !low) {
    responseItems.push(insightItem('caution', 'Мало придатних вікон', `Є ${selectedWindows} придатних response-вікон. Цього недостатньо для висновку про P або D; потрібен лог із сильнішими рухами по цій осі.`));
  } else {
    responseItems.push(insightItem('info', 'Пізній відгук', `Low input: медіана на 300–450 ms — ${low.settled.toFixed(2)} при нормалізованому орієнтирі 1. Це опис виміряного відгуку, не готове значення PID.`));
    if (low.overshoot * 100 > diagnostics.limits.overshoot) {
      responseItems.push(insightItem('caution', 'Помітний перехідний пік', `Пік low input близько ${low.peak.toFixed(2)}, приблизно на ${(low.overshoot * 100).toFixed(0)}% вище пізнього відгуку. Перевір bounceback/коливання; не підвищуй P лише за цим числом. D може додати демпфування, якщо D-term шум і температура моторів це дозволяють.`));
    } else if (low.overshoot <= 0.1) {
      responseItems.push(insightItem('good', 'Великий overshoot не видно', 'У зваженій low-input кривій пік близький до пізнього рівня. Звір це з реальною поведінкою в польоті та графіком vs log time.'));
    } else {
      responseItems.push(insightItem('info', 'Перехідний пік помірний', `Low input peak: ${low.peak.toFixed(2)}. Перевір розкид окремих вікон у графіку vs log time, перш ніж змінювати PID.`));
    }
    if (low.settled < 0.8 || low.settled > 1.2) {
      responseItems.push(insightItem('caution', 'Відгук відрізняється від орієнтира 1', 'Перевір Blackbox header, P gain і відповідність input/gyro. Weighted response не примусово нормалізується до 1, тому саме відхилення не визначає, який PID змінювати.'));
    }
    if (high) {
      const difference = Math.abs(high.settled - low.settled);
      responseItems.push(insightItem(difference > 0.2 ? 'caution' : 'info', 'Low / high input', `High input пізній відгук ${high.settled.toFixed(2)} проти low input ${low.settled.toFixed(2)}. ${difference > 0.2 ? 'Помітна різниця: перевір високий throttle, TPA та окремі вікна.' : 'Рівні близькі у цьому логу.'}`));
    } else {
      responseItems.push(insightItem('info', 'High input', 'Немає достатньо high-input вікон для окремого порівняння.'));
    }
  }
  responseItems.push(insightItem('hint', 'Як застосовувати підказки', 'Змінюй один параметр за раз і порівнюй новий лог із цим. Step response не оцінює I-term або feedforward окремо.'));
  if (!trace.performanceData.source || (support.metrics && support.confidence !== 'low')) responseBox.innerHTML = responseItems.join('');

  if (!trace.noiseGyro.analysis || !trace.noiseD.analysis) {
    noiseBox.textContent = 'Аналіз резонансів недоступний. Онови сторінку й відкрий лог повторно.';
    return;
  }
  const noiseItems = [];
  const { bands, peaks } = trace.noiseGyro.analysis;
  const fixed = peaks.filter(p => p.kind === 'fixed');
  const moving = peaks.filter(p => p.kind === 'moving');
  if (!peaks.length) {
    noiseItems.push(insightItem('caution', 'Gyro · ' + trace.gyroPrefix, bands < 3
      ? `Достатньо даних лише в ${bands} діапазонах газу з 20. Для порівняння потрібно хоча б три.`
      : 'У межах 100–1000 Hz до половини частоти запису немає повторюваних піків за критеріями пошуку. Широкосмуговий шум може залишатися.'));
  }
  if (trace.filteredPrefix && fixed.length) noiseItems.push(insightItem('info', 'Стабільна частота · Static notch',
    `Близько ${fixed.map(p => p.frequency.toFixed(0)).join(', ')} Hz. Перевір кріплення, раму й пропелери. Якщо смуга повторюється в іншому логу, оціни потребу у вузькому статичному фільтрі.`));
  if (trace.filteredPrefix && moving.length) noiseItems.push(insightItem('info', 'Частота змінюється з газом',
    `Діапазони ${moving.map(p => p.min.toFixed(0) + '–' + p.max.toFixed(0)).join(', ')} Hz. Зістав із телеметрією моторів для перевірки RPM filter. Для рухомих піків перевір також покриття Dynamic notch.`));
  if (peaks.length && !fixed.length && !moving.length) noiseItems.push(insightItem('caution', 'Невизначений характер піків', 'Запиши довші ділянки на різних рівнях газу перед вибором типу фільтра.'));
  if (!trace.noiseD.histSum) noiseItems.push(insightItem('caution', 'D-term недоступний',
    trace.hasDTrace ? 'Спектр порожній. Перевір запис D-term.' : 'На цій осі немає axisD. За одним gyro оцінити шум D-term неможливо.'));
  else noiseItems.push(insightItem('info', 'D-term', `Повторюваних піків на графіку — ${trace.noiseD.analysis.peaks.length}. Зістав їх із gyro на тих самих рівнях газу.`));
  if (!trace.comparison) {
    noiseItems.unshift(insightItem('caution', 'Ослаблення недоступне', missingPair(trace)));
  } else {
    const measured = trace.noiseRaw.analysis?.peaks.filter(p => p.comparison) ?? [];
    const persistent = measured.filter(p => p.comparison.matches >= 3);
    const reduced = measured.filter(p => p.comparison.db >= 6);
    const names = list => list.map(p => p.frequency.toFixed(0) + ' Hz').join(', ');
    if (reduced.length) noiseItems.unshift(insightItem('good', 'Ослаблення від 6 dB',
      `На частотах ${names(reduced)} медіанна амплітуда зменшилася приблизно вдвічі або більше. Перевір залишковий рівень на D-term.`));
    if (persistent.length) noiseItems.unshift(insightItem('caution', 'Піки залишилися після фільтрації',
      `${names(persistent)}. Збіг є щонайменше у трьох діапазонах газу. Перевір, чи повторюється він у наступному логу.`));
    if (!persistent.length && !reduced.length) noiseItems.unshift(insightItem('info', 'Порівняння gyro',
      'Обидва канали доступні. Наведи курсор на графік ослаблення для порівняння на вибраній частоті.'));
  }
  noiseItems.push(insightItem('hint', 'Перед зміною фільтрів', 'Зістав шум із частотою моторів і throttle, подивись на D-term та перевір температуру моторів. Не прибирай фільтри лише тому, що спектр здається чистим у короткій ділянці.'));
  noiseBox.innerHTML = noiseItems.join('');
}

const peakColors = ['#ffda70', '#ff9bd5', '#8ceaff', '#ffffff', '#ff9a77'];

function renderPeaks(canvas, plot) {
  const labels = { fixed: 'Стабільна', moving: 'Змінна', uncertain: 'Невизначена' };
  const list = canvas.parentElement.querySelector('.peak-list');
  if (!list) return;
  list.replaceChildren();
  if (!plot?.histSum || !plot.analysis) return;
  const { bands, peaks } = plot.analysis;
  if (!peaks.length) list.textContent = bands < 3 ? 'Замало діапазонів газу' : 'Повторюваних піків не знайдено';
  peaks.forEach((peak, i) => {
    const item = document.createElement('div');
    item.style.borderColor = peakColors[i];
    const title = document.createElement('strong');
    const { points, frequency, min, max, width, q, harmonic } = peak;
    title.textContent = `#${i + 1} · ${frequency.toFixed(1)} Hz · ${labels[peak.kind]}`;
    const metrics = [
      `${min.toFixed(0)}–${max.toFixed(0)} Hz при ${points[0].throttle.toFixed(0)}–${points.at(-1).throttle.toFixed(0)}% газу`,
      `${points.length}/${bands} діапазонів · впевненість ${peak.confidence}`,
      width ? `Ширина −3 dB ≈ ${width.toFixed(1)} Hz · Q ≈ ${q.toFixed(1)}` : 'Ширина й Q не визначені',
      `Амплітуда ×${peak.contrast.toFixed(1)} відносно фону`
    ];
    if (harmonic) metrics.push(`Можлива гармоніка ×${harmonic.multiple} від ${harmonic.base.toFixed(1)} Hz`);
    if (peak.comparison) {
      const { db, matches, count } = peak.comparison;
      metrics.push(`Ослаблення ${db.toFixed(1)} dB · залишилося ${(100 * 10 ** (-db / 20)).toFixed(1)}% амплітуди`);
      if (matches !== null) metrics.push(`Збіг із піками після фільтрації у ${matches}/${count} діапазонах газу`);
    }
    item.append(title, metrics.join('\n'));
    list.append(item);
  });
}

function renderResponse() {
  const s = sessions[sessionIndex], tr = s.traces[axisIndex];
  diagnostics.diagnosis(s);
  document.querySelector('#step-markers').replaceChildren();
  const traceLabel = document.querySelector('#trace-chart').parentElement.querySelector('.legend span');
  traceLabel.lastChild.textContent = tr.pidAdvice && tr.performanceData.source ? tr.performanceData.source : tr.performanceData?.source === 'setpoint' ? 'Setpoint' : tr.performanceData?.source === 'P' ? 'Оцінка через P' : 'Ціль недоступна';
  const missingTarget = tr.performanceData && !tr.performanceData.source;
  drawChart(document.querySelector('#trace-chart'), [{ points: missingTarget ? [] : tr.samples.map(p => [p[0], p[1]]), color: '#6ac582' }, { points: tr.samples.map(p => [p[0], p[2]]), color: '#7aa7ef' }], { yDomain: [-tr.traceLimit * 1.1, tr.traceLimit * 1.1], formatX: x => `${x.toFixed(0)}s` });
  drawChart(document.querySelector('#throttle-chart'), [{ points: tr.samples.map(p => [p[0], p[3]]), color: '#e9bc71', fillTo: 0, fillColor: '#e9bc7133' }], { yDomain: [0, 100], hlines: tr.tpaPercent == null ? [] : [tr.tpaPercent], formatX: x => `${x.toFixed(0)}s`, formatY: y => `${Math.round(y)}` });
  if (missingTarget || tr.sampleRate < 50 || !tr.windows.total) {
    const windowChart = responseStyle === 'throttle' ? '#response-throttle-chart' : '#response-time-chart';
    for (const selector of [windowChart, '#response-chart']) {
      drawChart(document.querySelector(selector), [], { empty: missingTarget ? 'Ціль недоступна' : tr.sampleRate < 50 ? 'Частота запису нижча за 50 Hz' : 'Немає неперервних вікон' });
    }
    return;
  }
  if (responseStyle === 'throttle' && !tr.diagnosis.hasThrottle) drawChart(document.querySelector('#response-throttle-chart'), [], {empty:'Газ не записано. Вибери vs log time.'});
  else if (responseStyle === 'throttle') drawHeatmap(document.querySelector('#response-throttle-chart'), tr.throttleResponse.values, tr.throttleResponse.rows, tr.throttleResponse.columns, tr.throttleResponse.throttleEdges, tr.throttleResponse.time, { yMax: 0.5, valueMin: 0, valueMax: 2, xMin: 0, xMax: 100, xFormat: value => `${value.toFixed(0)}%`, yFormat: value => `${Math.round(value * 1000)}ms`, yLabel: 'response time' });
  else drawHeatmap(document.querySelector('#response-time-chart'), tr.responseByTime, tr.responseTime.length, tr.avgWindowTime.length, tr.avgWindowTime, tr.responseTime, { yMin: 0, yMax: 0.5, valueMin: 0, valueMax: 2, xMin: tr.avgWindowTime[0] || 0, xMax: tr.avgWindowTime.at(-1) || 1, xFormat: value => `${value.toFixed(1)}s`, yFormat: value => `${Math.round(value * 1000)}ms`, yLabel: 'response time' });
  drawResponseDensity(document.querySelector('#response-chart'), tr);
}

function palette(value) {
  const stops = [[39, 52, 119], [34, 144, 140], [82, 197, 105], [253, 231, 37]];
  if (!Number.isFinite(value)) return [0, 0, 0];
  const t = Math.max(0, Math.min(0.999999, value)) * (stops.length - 1);
  const a = Math.floor(t), f = t - a;
  return stops[a].map((channel, i) => Math.round(channel + (stops[a + 1][i] - channel) * f));
}

function drawHeatmap(canvas, data, rows, columns, xEdges, yEdges, options = {}) {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const w = rect.width, h = rect.height, W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  if (!rows || !columns || !data.length) { ctx.fillStyle = '#819087'; ctx.font = '12px sans-serif'; ctx.fillText(options.empty || 'Недостатньо даних для графіка', 12, Math.max(20, h / 2)); return; }
  const m = { l: 48, r: 13, t: 10, b: 30 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  const yMin = options.yMin ?? yEdges[0], yMax = options.yMax ?? yEdges[yEdges.length - 1];
  const image = ctx.createImageData(W, H);
  for (let py = 0; py < H; py++) {
    const cy = py / dpr;
    if (cy < m.t || cy >= m.t + ph) continue;
    const normalizedY = 1 - (cy - m.t) / ph;
    const yValue = yMin + normalizedY * (yMax - yMin);
    let row = Math.floor((yValue - yEdges[0]) / (yEdges[yEdges.length - 1] - yEdges[0]) * rows);
    row = Math.max(0, Math.min(rows - 1, row));
    for (let px = 0; px < W; px++) {
      const cx = px / dpr;
      if (cx < m.l || cx >= m.l + pw) continue;
      const col = Math.max(0, Math.min(columns - 1, Math.floor((cx - m.l) / pw * columns)));
      const value = data[row * columns + col];
      let intensity;
      if (options.log) intensity = (Math.log(Math.max(1e-9, value + 1)) - Math.log(Math.max(1e-9, options.valueMin))) / (Math.log(Math.max(1e-9, options.valueMax)) - Math.log(Math.max(1e-9, options.valueMin)));
      else intensity = (value - options.valueMin) / (options.valueMax - options.valueMin || 1);
      const color = palette(Math.max(0, Math.min(1, intensity)));
      const at = (py * W + px) * 4;
      image.data[at] = color[0]; image.data[at + 1] = color[1]; image.data[at + 2] = color[2]; image.data[at + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  ctx.font = '10px DM Mono, monospace';
  for (let i = 0; i <= 4; i++) {
    const y = m.t + ph * i / 4, value = yMax - (yMax - yMin) * i / 4;
    ctx.strokeStyle = '#26332b'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke();
    ctx.fillStyle = '#87948a'; ctx.textAlign = 'right'; ctx.fillText(options.yFormat ? options.yFormat(value) : (value >= 100 ? value.toFixed(0) : value.toFixed(2)), m.l - 7, y + 3);
    const x = m.l + pw * i / 4, xValue = (options.xMin ?? xEdges[0]) + ((options.xMax ?? xEdges[xEdges.length - 1]) - (options.xMin ?? xEdges[0])) * i / 4;
    ctx.strokeStyle = '#26332b'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke();
    ctx.fillStyle = '#87948a'; ctx.textAlign = 'center'; ctx.fillText(options.xFormat ? options.xFormat(xValue) : `${xValue.toFixed(0)}%`, x, h - 8);
  }
  if (options.yLabel) {
    ctx.save();
    ctx.fillStyle = '#8b988f'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.translate(13, m.t + ph / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText(options.yLabel, 0, 0);
    ctx.restore();
  }
  if (options.empty) { ctx.fillStyle = '#d0b980'; ctx.textAlign = 'center'; ctx.fillText(options.empty, m.l + pw / 2, m.t + ph / 2); }
}

function drawNoiseHeatmap(canvas, plot, bounds, empty, peakMarkers = []) {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const w = rect.width, h = rect.height, W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const m = { l: 50, r: 14, t: 12, b: 30 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  ctx.fillStyle = '#111713'; ctx.fillRect(m.l, m.t, pw, ph);
  if (!plot?.rows || !plot.columns || !plot.histSum) {
    ctx.fillStyle = '#d0b980'; ctx.font = '12px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(empty, w / 2, m.t + ph / 2, w - 16);
    canvas.onpointerdown = canvas.onpointermove = canvas.onpointerleave = null;
    return;
  } else {
    const frequencyMin = plot.frequencies[0];
    const frequencyMax = Math.min(1000, plot.frequencies.at(-1));
    const image = ctx.createImageData(W, H);
    for (let py = Math.floor(m.t * dpr); py < Math.ceil((m.t + ph) * dpr); py++) {
      const throttle = 100 - ((py / dpr - m.t) / ph) * 100;
      const column = Math.max(0, Math.min(plot.columns - 1, Math.floor(throttle / 100 * plot.columns)));
      for (let px = Math.floor(m.l * dpr); px < Math.ceil((m.l + pw) * dpr); px++) {
        const frequency = frequencyMin + ((px / dpr - m.l) / pw) * (frequencyMax - frequencyMin);
        const row = Math.max(0, Math.min(plot.rows - 1, Math.round((frequency - frequencyMin) / plot.step)));
        const value = plot.smooth[row * plot.columns + column];
        const intensity = (Math.log(Math.max(1e-9, value + 1)) - Math.log(Math.max(1e-9, bounds[0]))) / (Math.log(Math.max(1e-9, bounds[1])) - Math.log(Math.max(1e-9, bounds[0])) || 1);
        const color = palette(Math.max(0, Math.min(1, intensity))), at = (py * W + px) * 4;
        image.data[at] = color[0]; image.data[at + 1] = color[1]; image.data[at + 2] = color[2]; image.data[at + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    ctx.font = '10px DM Mono, monospace';
    for (let i = 0; i <= 4; i++) {
      const y = m.t + ph * i / 4, throttle = 100 - i * 25;
      ctx.strokeStyle = '#26332b'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke();
      ctx.fillStyle = '#87948a'; ctx.textAlign = 'right'; ctx.fillText(`${throttle}%`, m.l - 7, y + 3);
      const x = m.l + pw * i / 4, frequency = frequencyMin + (frequencyMax - frequencyMin) * i / 4;
      ctx.strokeStyle = '#26332b'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke();
      ctx.fillStyle = '#87948a'; ctx.textAlign = 'center'; ctx.fillText(`${frequency.toFixed(0)} Hz`, x, h - 8);
    }
    ctx.save(); ctx.fillStyle = '#8b988f'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.translate(13, m.t + ph / 2); ctx.rotate(-Math.PI / 2); ctx.fillText('Throttle', 0, 0); ctx.restore();
    ctx.save(); ctx.font = '9px DM Mono, monospace'; ctx.setLineDash([4, 3]);
    peakMarkers.forEach(({ points }, i) => {
      const X = point => m.l + point.frequency / frequencyMax * pw;
      const Y = point => m.t + (1 - point.throttle / 100) * ph;
      ctx.strokeStyle = peakColors[i];
      ctx.beginPath();
      for (const point of points) ctx.lineTo(X(point), Y(point));
      ctx.stroke();
      const last = points.at(-1);
      const x = Math.min(w - m.r - 20, X(last) + 3), y = Math.max(m.t, Y(last) - 14);
      ctx.fillStyle = '#101512';
      ctx.fillRect(x, y, 19, 14);
      ctx.fillStyle = peakColors[i];
      for (const point of points) ctx.fillRect(X(point) - 2, Y(point) - 2, 4, 4);
      ctx.fillText('#' + (i + 1), x + 9, y + 10);
    });
    ctx.restore();
  }

  const base = document.createElement('canvas'); base.width = W; base.height = H; base.getContext('2d').drawImage(canvas, 0, 0);
  canvas.onpointerdown = canvas.onpointermove = event => {
    const currentRect = canvas.getBoundingClientRect(), x = event.clientX - currentRect.left, y = event.clientY - currentRect.top;
    if (x < m.l || x > w - m.r || y < m.t || y > m.t + ph || !plot.rows || !plot.columns || !plot.histSum) {
      const target = canvas.getContext('2d'); target.setTransform(1, 0, 0, 1, 0, 0); target.drawImage(base, 0, 0); return;
    }
    const frequencyMin = plot.frequencies[0], frequencyMax = Math.min(1000, plot.frequencies.at(-1));
    const frequency = frequencyMin + (x - m.l) / pw * (frequencyMax - frequencyMin);
    const throttle = 100 - (y - m.t) / ph * 100;
    const row = Math.max(0, Math.min(plot.rows - 1, Math.round((frequency - frequencyMin) / plot.step)));
    const column = Math.max(0, Math.min(plot.columns - 1, Math.floor(throttle / 100 * plot.columns)));
    const value = plot.smooth[row * plot.columns + column];
    const target = canvas.getContext('2d'); target.setTransform(1, 0, 0, 1, 0, 0); target.drawImage(base, 0, 0); target.scale(dpr, dpr);
    target.strokeStyle = '#b8f4c3'; target.lineWidth = 1; target.beginPath(); target.moveTo(x, m.t); target.lineTo(x, m.t + ph); target.moveTo(m.l, y); target.lineTo(w - m.r, y); target.stroke();
    const label = `${plot.frequencies[row].toFixed(1)} Hz  ·  ${throttle.toFixed(1)}%  ·  ${value.toFixed(2)} a.u.`;
    target.font = '10px DM Mono, monospace'; const labelWidth = target.measureText(label).width + 14;
    const labelX = Math.max(m.l + 3, Math.min(w - m.r - labelWidth - 3, x + 9)), labelY = m.t + 5;
    target.fillStyle = '#101512e8'; target.fillRect(labelX, labelY, labelWidth, 19); target.fillStyle = '#b8f4c3'; target.textAlign = 'left'; target.fillText(label, labelX + 7, labelY + 13);
  };
  canvas.onpointerleave = event => {
    if (event.pointerType === 'touch') return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(base, 0, 0);
  };
}

function drawResponseDensity(canvas, trace) {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const w = rect.width, h = rect.height, W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const m = { l: 48, r: 13, t: 10, b: 28 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  const averages = [...trace.lowResponse.average, ...(trace.highResponse?.average || [])].filter(Number.isFinite);
  const yMin = Math.min(0, Math.floor(Math.min(...averages, 0) * 2) / 2);
  const yMax = Math.max(2, Math.ceil(Math.max(...averages, 2) * 2) / 2);
  ctx.fillStyle = '#151c18'; ctx.fillRect(m.l, m.t, pw, ph);
  // Blend the low and high input density layers before writing the raster to canvas.
  const image = ctx.createImageData(W, H);
  for (let py = Math.floor(m.t * dpr); py < Math.ceil((m.t + ph) * dpr); py++) {
    const y = py / dpr, value = yMax - (y - m.t) / ph * (yMax - yMin);
    if (value < RESPONSE_RANGE[0] || value > RESPONSE_RANGE[1]) continue;
    const row = Math.max(0, Math.min(trace.lowResponse.densityRows - 1, Math.floor((value - RESPONSE_RANGE[0]) / (RESPONSE_RANGE[1] - RESPONSE_RANGE[0]) * trace.lowResponse.densityRows)));
    for (let px = Math.floor(m.l * dpr); px < Math.ceil((m.l + pw) * dpr); px++) {
      const x = px / dpr, lowCol = Math.max(0, Math.min(trace.lowResponse.densityColumns - 1, Math.floor((x - m.l) / pw * trace.lowResponse.densityColumns)));
      const lowAlpha = Math.min(0.5, trace.lowResponse.density[row * trace.lowResponse.densityColumns + lowCol] * 0.5);
      const highAlpha = trace.highResponse ? Math.min(0.5, trace.highResponse.density[row * trace.highResponse.densityColumns + lowCol] * 0.5) : 0;
      const a = highAlpha + lowAlpha * (1 - highAlpha);
      if (!a) continue;
      const colors = [[86, 145, 222], [235, 160, 65]];
      const r = (colors[1][0] * highAlpha + colors[0][0] * lowAlpha * (1 - highAlpha)) / a;
      const g = (colors[1][1] * highAlpha + colors[0][1] * lowAlpha * (1 - highAlpha)) / a;
      const b = (colors[1][2] * highAlpha + colors[0][2] * lowAlpha * (1 - highAlpha)) / a;
      const at = (py * W + px) * 4;
      image.data[at] = r; image.data[at + 1] = g; image.data[at + 2] = b; image.data[at + 3] = Math.round(a * 255);
    }
  }
  ctx.putImageData(image, 0, 0);
  ctx.font = '10px DM Mono, monospace';
  const X = value => m.l + value / 0.5 * pw, Y = value => m.t + (yMax - value) / (yMax - yMin || 1) * ph;
  for (let i = 0; i <= 4; i++) {
    const y = m.t + ph * i / 4, val = yMax - (yMax - yMin) * i / 4;
    ctx.strokeStyle = '#29342d'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke();
    ctx.fillStyle = '#7c8980'; ctx.textAlign = 'right'; ctx.fillText(val.toFixed(1), m.l - 8, y + 3);
    const x = m.l + pw * i / 4;
    ctx.strokeStyle = '#222d26'; ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke();
    ctx.fillStyle = '#7c8980'; ctx.textAlign = 'center'; ctx.fillText(`${Math.round(i * 125)}ms`, x, h - 7);
  }
  for (const [response, color] of [[trace.lowResponse, '#7aa7ef'], [trace.highResponse, '#e9bc71']]) {
    if (!response || (response === trace.lowResponse && !trace.windows.low)) continue;
    ctx.beginPath(); ctx.strokeStyle = color; ctx.lineWidth = 2;
    let started = false;
    for (let i = 0; i < response.average.length; i++) {
      const x = X(trace.responseTime[i]), y = Y(response.average[i]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  diagnostics.markers(ctx,trace,X,Y,m.l,w-m.r,m.t,h-m.b);
}

function renderNoise() {
  const session = sessions[sessionIndex], tr = session.traces[axisIndex];
  const configs = [
    ['noise-raw-chart', tr.noiseRaw, noiseBounds[0], tr.rawPrefix ? 'Немає сигналу до фільтрів' : tr.ardu ? 'Немає GYR / ISB до фільтрації' : tr.inav ? 'Канал gyroRaw відсутній' : 'Канал gyroUnfilt відсутній'],
    ['noise-gyro-chart', tr.filteredPrefix || !('filteredPrefix' in tr) ? tr.noiseGyro : null, noiseBounds[0], tr.filteredPrefix ? 'Немає сигналу після фільтрів' : tr.ardu ? 'Немає другого каналу gyro' : 'Канал gyroADC відсутній'],
    ['noise-debug-chart', tr.noiseDebug, noiseBounds[1], 'Немає сигналу Debug'],
    ['noise-d-chart', tr.noiseD, noiseBounds[2], 'Немає сигналу D-term']
  ];
  for (const [id, plot, bounds, empty] of configs) {
    const canvas = document.getElementById(id);
    const source = id === 'noise-raw-chart' ? tr.rawPrefix : id === 'noise-gyro-chart' ? tr.filteredPrefix : null;
    canvas.parentElement.querySelector('.chart-unit').textContent = source || (plot ? 'log color' : '—');
    if (!tr.diagnosis.hasThrottle) drawChart(canvas,[],{empty:'Газ не записано'});
    else if (tr.pidAdvice && plot && !plot.histSum && tr.sampleRate < 50 && id !== 'noise-debug-chart') drawChart(canvas,[],{empty:'Замала частота запису або немає сигналу'});
    else drawNoiseHeatmap(canvas, plot, bounds, empty, plot?.analysis?.peaks);
  }
  drawChart(document.querySelector('#noise-throttle-chart'), [{ points: tr.samples.map(point => [point[0], point[3]]), color: '#e9bc71', fillTo: 0, fillColor: '#e9bc7133' }], { yDomain: [0, 100], hlines: tr.tpaPercent == null ? [] : [tr.tpaPercent], formatX: value => `${value.toFixed(0)}s`, formatY: value => `${Math.round(value)}` });
  drawAttenuation(tr);
  drawFilterChart(document.querySelector('#filter-chart'), tr, noiseBounds[3]);
  drawThrottleHistogram(document.querySelector('#throttle-hist-chart'), tr);
  for (const [id, plot] of configs) renderPeaks(document.getElementById(id), plot);
}

function missingPair(trace) {
  if (trace.inav) return 'Потрібні одночасні дані gyroRaw і gyroADC у логу INAV.';
  if (trace.ardu) return 'Потрібні синхронні вимірювання GYR до і після фільтрів тієї самої IMU.';
  if (!('filteredPrefix' in trace)) return 'Онови сторінку й відкрий лог повторно для порівняння каналів.';
  if (!trace.filteredPrefix) return 'Бракує gyroADC після фільтрації. За сигналом до фільтрів неможливо оцінити залишковий шум.';
  if (!trace.rawPrefix) return 'Бракує gyroUnfilt. Для наступного логу ввімкни запис обох каналів gyro. Debug залежить від обраного режиму.';
  if (trace.rawPrefix !== 'gyroUnfilt') return 'Масштаб ' + trace.rawPrefix + ' невідомий. Для порівняння потрібен gyroUnfilt.';
  return 'Для порівняння бракує вікон із сигналом на обох каналах.';
}

function drawAttenuation(trace) {
  const canvas = document.querySelector('#attenuation-chart');
  const readout = document.querySelector('#loss-readout');
  const { comparison, noiseGyro } = trace;
  const points = comparison ? Array.from(comparison.attenuation, (db, i) => [noiseGyro.frequencies[i], db]) : [];
  const values = points.map(point => point[1]).filter(Number.isFinite);
  const maxHz = noiseGyro.frequencies.at(-1);
  const yDomain = [Math.floor(Math.min(-1, ...values)), Math.ceil(Math.max(1, ...values))];
  drawChart(canvas, [{ points, color: '#6ac582' }], {
    yDomain, hlines: [0], rightMargin: 28, formatX: x => Math.round(x) + ' Hz',
    empty: 'Немає парних даних gyro'
  });
  canvas.onpointermove = canvas.onpointerdown = canvas.onpointerleave = null;
  if (!values.length) {
    readout.textContent = missingPair(trace);
    return;
  }
  const hint = 'Наведи курсор або торкнися графіка для вимірювання.';
  readout.textContent = hint;
  const context = canvas.getContext('2d');
  const base = document.createElement('canvas');
  base.width = canvas.width;
  base.height = canvas.height;
  base.getContext('2d').drawImage(canvas, 0, 0);
  function clear() {
    context.save();
    context.resetTransform();
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(base, 0, 0);
    context.restore();
    readout.textContent = hint;
  }
  canvas.onpointerleave = event => { if (event.pointerType !== 'touch') clear(); };
  canvas.onpointermove = canvas.onpointerdown = event => {
    clear();
    const rect = canvas.getBoundingClientRect();
    const fraction = (event.clientX - rect.left - 48) / (rect.width - 48 - 28);
    if (fraction < 0 || fraction > 1) return;
    const i = Math.round(fraction * (points.length - 1));
    const [hz, db] = points[i];
    const x = 48 + hz / maxHz * (rect.width - 48 - 28);
    context.fillStyle = '#b8f4c3';
    context.fillRect(x, 10, 1, rect.height - 37);
    readout.textContent = hz.toFixed(1) + ' Hz · ' + (Number.isFinite(db)
      ? `${db.toFixed(1)} dB · ${(100 * comparison.transmission[i]).toFixed(1)}% початкової амплітуди`
      : 'немає парних даних');
  };
}

function drawFilterChart(canvas, trace, bounds) {
  const spectrum = trace.meanGyroSpectrum;
  if (trace.pidAdvice && !trace.noiseGyro.histSum) {
    canvas.parentElement.querySelector('h3').textContent = 'Середній спектр';
    drawChart(canvas, [], {empty:'Немає достатньо частого запису gyro'});
    return;
  }
  const points = Array.from(spectrum, (value, i) => [trace.noiseGyro.frequencies[i], value]);
  drawChart(canvas, [{ points, color: '#7aa7ef', width: 1.6 }], { yDomain: bounds, rightMargin: 35, formatX: x => `${x.toFixed(0)}Hz`, formatY: y => y.toFixed(1) });
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1, ctx = canvas.getContext('2d');
  const m = { l: 48, r: 35, t: 10, b: 27 }, pw = rect.width - m.l - m.r, ph = rect.height - m.t - m.b;
  const freqMax = trace.noiseGyro.frequencies.at(-1);
  const transmission = trace.comparison?.transmission ?? (!trace.inav && !trace.dLowpass && trace.filteredPrefix && trace.noiseDebug.histSum ? trace.filterTransmission : null);
  canvas.parentElement.querySelector('h3').textContent = trace.comparison ? 'Спектр і пропускання фільтрів'
    : transmission ? 'Спектр і відношення Gyro / Debug' : 'Середній спектр · ' + trace.gyroPrefix;
  if (!transmission) return;
  ctx.strokeStyle = '#e9bc71'; ctx.lineWidth = 1.7; ctx.beginPath();
  let begun = false;
  for (let i = 0; i < transmission.length; i++) {
    const value = transmission[i];
    if (!Number.isFinite(value)) { begun = false; continue; }
    const x = m.l + trace.noiseGyro.frequencies[i] / freqMax * pw;
    const y = m.t + (100 - Math.max(0, Math.min(100, value * 100))) / 100 * ph;
    if (!begun) { ctx.moveTo(x, y); begun = true; } else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.font = '10px DM Mono, monospace'; ctx.fillStyle = '#7c8980'; ctx.textAlign = 'left';
  for (let i = 0; i <= 4; i++) ctx.fillText(`${100 - 25 * i}%`, rect.width - m.r + 3, m.t + ph * i / 4 + 3);
  ctx.fillStyle = '#7aa7ef'; ctx.fillRect(m.l + 5, m.t + 4, 8, 2); ctx.fillStyle = '#89968d'; ctx.fillText('gyro noise', m.l + 17, m.t + 8);
  ctx.fillStyle = '#e9bc71'; ctx.fillRect(m.l + 86, m.t + 4, 8, 2); ctx.fillStyle = '#89968d'; ctx.fillText(trace.comparison ? 'transmission' : 'gyro / debug', m.l + 98, m.t + 8);
}

function drawThrottleHistogram(canvas, trace) {
  const values = Array.from(trace.throttleHistogram, value => value * 100);
  const max = Math.max(1, ...values) * 1.1;
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * dpr); canvas.height = Math.round(rect.height * dpr);
  const ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  const w = rect.width, h = rect.height, m = { l: 48, r: 13, t: 12, b: 28 }, pw = w - m.l - m.r, ph = h - m.t - m.b;
  for (let i = 0; i <= 4; i++) {
    const y = m.t + ph * i / 4;
    ctx.strokeStyle = '#29342d'; ctx.beginPath(); ctx.moveTo(m.l, y); ctx.lineTo(w - m.r, y); ctx.stroke();
    ctx.fillStyle = '#7c8980'; ctx.textAlign = 'right'; ctx.font = '10px DM Mono, monospace'; ctx.fillText((max * (1 - i / 4)).toFixed(1), m.l - 7, y + 3);
  }
  const barW = pw / values.length;
  for (let i = 0; i < values.length; i++) {
    const bh = values[i] / max * ph;
    ctx.fillStyle = '#e9bc7180'; ctx.fillRect(m.l + i * barW, m.t + ph - bh, Math.max(1, barW - 0.5), bh);
  }
  const x = m.l + trace.tpaPercent / 100 * pw;
  if (trace.tpaPercent != null) { ctx.strokeStyle = '#df7770'; ctx.setLineDash([5, 4]); ctx.beginPath(); ctx.moveTo(x, m.t); ctx.lineTo(x, m.t + ph); ctx.stroke(); ctx.setLineDash([]); }
  for (let i = 0; i <= 4; i++) { ctx.fillStyle = '#7c8980'; ctx.textAlign = 'center'; ctx.fillText(`${i * 25}%`, m.l + pw * i / 4, h - 7); }
}

function tableLines(selector) {
  return Array.from(document.querySelectorAll(selector+' tr'),row=>Array.from(row.cells,cell=>cell.innerText).join('  |  '));
}

function exportCurrentReport() {
  const section = document.querySelector(`#${currentView}`);
  const originalAxis = axisIndex, reports = [];
  for (let axis = 0; axis < (currentView==='overview-view'?1:3); axis++) {
    axisIndex = axis;
    renderCharts();
    const charts = [...section.querySelectorAll('canvas')].filter(canvas => canvas.getBoundingClientRect().width > 0 && canvas.getBoundingClientRect().height > 0);
    const snapshots = charts.map(chart => {
      const copy = document.createElement('canvas'); copy.width = chart.width; copy.height = chart.height;
      copy.getContext('2d').drawImage(chart, 0, 0);
      const card = chart.parentElement;
      copy.title = card.querySelector('.chart-kicker').textContent + ' · ' + card.querySelector('h3').textContent;
      if (['dyn-view','performance-view','sim-view','bode-view','overview-view'].includes(currentView)) copy.title += ' · ' + [...card.querySelectorAll('.legend span')].map(node => node.textContent).join(' / ');
      return copy;
    });
    const notes = [];
    if (currentView==='overview-view') {
      notes.push(document.querySelector('#overview-title').textContent);
      for (const card of document.querySelectorAll('#overview-status button')) notes.push(card.innerText.replace(/\n/g,' '));
      for (const card of document.querySelectorAll('#priorities button')) notes.push(card.textContent);
    } else if (currentView==='dyn-view') {
      notes.push(...dynamicView.notes());
    } else if (currentView==='sim-view' || currentView==='bode-view') {
      for (const fact of section.querySelectorAll('.fact-strip div')) notes.push(fact.innerText.replace(/\n/g,' '));
      notes.push(section.querySelector('.filter-note').textContent);
      if (currentView==='sim-view') notes.push(['sim-gyro','sim-d'].map(id=>id+' '+document.getElementById(id+'-type').selectedOptions[0].text+' '+document.getElementById(id+'-hz').value+' Hz').join(' / ')+
        (document.getElementById('sim-notch').checked?' · Notch '+document.getElementById('sim-center').value+' Hz Q '+document.getElementById('sim-q').value:'')+' · Проба '+document.getElementById('sim-probe').value+' Hz');
    } else if (currentView === 'throttle-view') {
      notes.push('Команда '+document.querySelector('#band-group').selectedOptions[0].textContent,...tableLines('#band-table'));
      notes.push(...Array.from(document.querySelectorAll('#band-advice p'),p=>p.textContent));
    } else if (currentView === 'response-view') {
      notes.push(document.querySelector('#diag-advice').children[axis].querySelector('p').textContent);
      const key = document.querySelector('#step-markers');
      if (key.textContent) notes.push(document.querySelector('#mark-group').selectedOptions[0].textContent+' · '+
        (key.children.length ? Array.from(key.children,x=>x.innerText).join('  /  ') : key.textContent));
    }
    reports.push({ axis, charts: snapshots, notes });
  }
  axisIndex = originalAxis;
  document.querySelectorAll('[data-axis]').forEach(item => item.classList.toggle('active', Number(item.dataset.axis) === axisIndex));
  render();
  const width = Math.max(...reports.flatMap(report => report.charts.map(canvas => canvas.width)));
  const metadata = [...document.querySelectorAll('#metadata-grid .metadata-item')].map(item => [item.querySelector('span').textContent, item.querySelector('strong').textContent]);
  const summary = [document.querySelector('#active-range').textContent];
  if (currentView === 'response-view') summary.push(...tableLines('#axis-diagnosis'));
  if (currentView === 'performance-view') {
    if (baseline.value) summary.push('Порівняння · ' + baseline.selectedOptions[0].textContent + ' · поточна / попередня (Δ)');
    summary.push(...Array.from(document.querySelectorAll('#metric-table tr'), row =>
      Array.from(row.cells, cell => cell.innerText.replace(/\n/g, ' / ')).join('     |     ')));
  }
  const metadataRows = Math.ceil(metadata.length / 2);
  const height = reports.reduce((sum, report) => sum + 44 + report.notes.length*22 + report.charts.reduce((inner, canvas) => inner + canvas.height + 36, 0), 70) + 42 + (metadataRows + summary.length) * 22;
  const output = document.createElement('canvas'); output.width = width; output.height = height;
  const ctx = output.getContext('2d'); ctx.fillStyle = '#101512'; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#e8eee9'; ctx.font = 'bold 26px sans-serif'; ctx.fillText(`${sessions[sessionIndex].sourceName} · ${sessions[sessionIndex].name} · ${currentView.split('-')[0]}`, 24, 42);
  let top = 70;
  ctx.font = '13px monospace';
  for (const line of summary) {
    ctx.fillText(line, 24, top, width - 48);
    top += 22;
  }
  for (const report of reports) {
    ctx.fillStyle = '#a8e5b6'; ctx.font = 'bold 20px sans-serif'; ctx.fillText(currentView==='overview-view'?'Overview':AXIS_LABELS[report.axis], 24, top + 22); top += 40;
    ctx.font = '13px sans-serif';
    ctx.fillStyle = '#dce9de';
    for (const line of report.notes) {
      ctx.fillText(line,24,top+14,width-48);
      top+=22;
    }
    for (const chart of report.charts) {
      ctx.font = 'bold 13px sans-serif';
      ctx.fillStyle = '#dce9de';
      ctx.fillText(chart.title, 24, top + 14, width - 48);
      ctx.drawImage(chart, 0, top + 22);
      top += chart.height + 36;
    }
  }
  ctx.fillStyle = '#a8e5b6'; ctx.font = 'bold 20px sans-serif'; ctx.fillText(sessions[sessionIndex].metadata.fwType === 'ArduPilot' ? 'DataFlash · PARM' : 'Blackbox header', 24, top + 22); top += 42;
  ctx.font = '12px sans-serif';
  metadata.forEach(([label, value], i) => {
    const column = i < metadataRows ? 0 : 1, row = i < metadataRows ? i : i - metadataRows;
    const x = 24 + column * (width / 2), y = top + row * 22;
    ctx.fillStyle = '#89968d'; ctx.fillText(`${label}:`, x, y);
    ctx.fillStyle = '#e8eee9'; ctx.fillText(value, x + 150, y, width / 2 - 180);
  });
  const link = document.createElement('a');
  const fileBase = `${sessions[sessionIndex].sourceName}_${sessions[sessionIndex].name}_${currentView.split('-')[0]}`.replace(/[\\/:*?"<>|]/g, '_');
  const range=sessions[sessionIndex].range;
  link.download = fileBase+(range?'_'+range.start+'-'+range.end+'s':'')+'.png';
  link.href = output.toDataURL('image/png'); link.click();
}

