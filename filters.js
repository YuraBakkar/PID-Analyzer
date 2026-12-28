// Betaflight settings are shared across axes. Diagnose each trace independently.
const number = value => /^\d+$/.test(String(value).trim()) ? Number(value) : null;
const list = value => String(value ?? '').split(',').map(number);
const hz = value => value === null ? '—' : value ? value + ' Hz' : 'вимкнено';
const range = (lo, hi) => lo > 0 && hi >= lo ? lo + '–' + hi + ' Hz' : '—';

function lowpass(header, prefix, first) {
  const [lo, hi] = list(header[prefix + '_lpf1_dyn_hz']);
  const lpf1 = lo > 0 ? 'динамічний ' + range(lo, hi) : hz(number(first));
  return 'LPF1 · ' + lpf1 + ' / LPF2 · ' + hz(number(header[prefix + '_lpf2_static_hz']));
}

// Require the same trajectory in at least three 5% throttle bands.
function matchingTrack(peak, tracks, tolerance) {
  let best, hits = 2;
  for (const track of tracks) {
    const count = peak.points.filter(p => track.points.some(q =>
      p.band === q.band && Math.abs(p.frequency - q.frequency) <= tolerance)).length;
    if (count > hits) {
      best = track;
      hits = count;
    }
  }
  return best;
}

export function filterRecommendations(trace, h) {
  if (!/\bBetaflight\b/i.test([h.version, h.fwType].join(' '))) return null;
  const min = number(h.dyn_notch_min_hz), max = number(h.dyn_notch_max_hz);
  const count = number(h.dyn_notch_count), harmonics = number(h.rpm_filter_harmonics);
  const bidir = number(h.dshot_bidir);
  const centers = list(h.gyro_notch_hz), cuts = list(h.gyro_notch_cutoff);
  const settings = [
    ['Dynamic Notch', count === 0 ? 'Вимкнено' : range(min, max) + ' · кількість ' + (count ?? '—') + ' · Q ' + (number(h.dyn_notch_q) ?? '—')],
    ['RPM Filter', harmonics === 0 ? 'Вимкнено' : 'Гармонік ' + (harmonics ?? '—') + ' · мін. ' + hz(number(h.rpm_filter_min_hz))],
    ['Bidirectional DShot', bidir === null ? '—' : bidir ? 'Увімкнено' : 'Вимкнено'],
    ['Gyro Notch · центр / зріз', centers.map((f, i) => f ? f + ' / ' + (cuts[i] ?? '—') + ' Hz' : hz(f)).join(' · ')],
    ['Gyro', lowpass(h, 'gyro', h.gyro_lowpass_hz)],
    ['D-term', lowpass(h, 'dterm', h.dterm_lpf_hz)]
  ];
  const actions = [];
  const add = (kind, title, text) => actions.push({kind, title, text});
  const report = {settings, actions};
  const gyro = trace.noiseGyro;
  if (!trace.filteredPrefix || !gyro.analysis || !gyro.histSum || gyro.analysis.bands < 3) {
    add('caution', 'Недостатньо даних', !trace.filteredPrefix
      ? 'Запиши gyroADC після фільтрації. За одним сирим сигналом неможливо визначити залишкові піки.'
      : 'Потрібен спектр gyro після фільтрації хоча б у трьох діапазонах газу. Перевір запис gyro і throttle.');
    return report;
  }
  const tolerance = Math.max(5, 2 * gyro.step);
  const raw = trace.comparison ? trace.noiseRaw?.analysis?.peaks ?? [] : [];
  const dPeaks = trace.noiseD.analysis?.peaks ?? [];
  const peaks = gyro.analysis.peaks;
  const moving = peaks.filter(p => p.kind === 'moving');
  if (moving.length) {
    const lo = Math.floor(Math.min(...moving.map(p => p.min)));
    const hi = Math.ceil(Math.max(...moving.map(p => p.max)));
    const below = min > 0 && lo < min, above = max > 0 && hi > max;
    let advice;
    if (count === 0) advice = 'Dynamic Notch вимкнено. Перевір RPM і повторюваність піків перед увімкненням.';
    else if (count && (below || above)) {
      const bounds = [below && 'мінімум ' + min + ' → ≤ ' + lo + ' Hz', above && 'максимум ' + max + ' → ≥ ' + hi + ' Hz'].filter(Boolean);
      advice = 'Якщо пік повториться, перевір розширення діапазону пошуку (' + bounds.join(', ') + '). Звір допустимі межі своєї прошивки.';
    } else if (count && min && max) advice = 'Діапазон пошуку охоплює ці частоти. Розширювати його за цим логом підстав немає.';
    else advice = 'Звір межі пошуку з цим діапазоном у Configurator. У BBL бракує налаштувань.';
    add('info', 'Dynamic Notch · рухомі піки ' + range(lo, hi), advice);
    const rpm = harmonics === 0 ? 'RPM Filter вимкнено.' : harmonics === null
      ? 'Перевір наявність RPM Filter у цій версії Betaflight.'
      : 'Перевір гармоніки та мінімальну частоту RPM Filter.';
    add('hint', 'RPM Filter · перевір телеметрію', rpm + (bidir === 0
      ? ' Bidirectional DShot вимкнено. Перевір підтримку ESC і наявність даних обертів.'
      : ' Зістав піки з обертами кожного мотора. Залежність від газу сама по собі не підтверджує моторне походження.'));
  }
  for (const [i, p] of peaks.entries()) {
    const source = matchingTrack(p, raw, tolerance);
    const d = matchingTrack(p, dPeaks, tolerance);
    const f = Math.round(p.frequency);
    const loss = source?.comparison?.db;
    const evidence = [p.points.length + ' ділянок газу', 'впевненість ' + p.confidence,
      Number.isFinite(loss) && 'ослаблення gyro ' + loss.toFixed(1) + ' dB',
      d && 'збіг із D-term', p.harmonic && 'можлива гармоніка ×' + p.harmonic.multiple].filter(Boolean).join(' · ');
    let advice;
    if (p.kind === 'fixed') {
      const slot = centers.findIndex(c => c > 0 && Math.abs(c - p.frequency) <= tolerance);
      advice = slot >= 0 ? 'Центр Gyro Notch ' + (slot + 1) + ' вже поруч. Перевір зріз і механіку перед додаванням ще одного фільтра.'
        : 'Перевір раму, кріплення й пропелери. Якщо пік збережеться в іншому логу, розглянь Static Notch із центром близько ' + f + ' Hz.';
    } else if (p.kind === 'moving') advice = 'Перевір RPM і Dynamic Notch. Статичний центр не відстежить рух піка.';
    else advice = 'Бракує стабільної траєкторії. Повтори запис на різних рівнях газу перед вибором фільтра.';
    const title = p.kind === 'moving' ? range(Math.floor(p.min), Math.ceil(p.max)) : f + ' Hz';
    add(d ? 'caution' : 'info', 'Gyro №' + (i + 1) + ' · ' + title, evidence + '. ' + advice);
  }
  if (!peaks.length) {
    const reduced = raw.filter(p => p.comparison?.db >= 6);
    add('info', 'Залишкових піків не виявлено', (reduced.length
      ? 'Ослаблення ≥ 6 dB біля ' + reduced.map(p => Math.round(p.frequency)).join(', ') + ' Hz. ' : '') +
      'Підстав додавати notch немає. Широкосмуговий шум і частоти поза межами аналізу можуть залишатися.');
  }
  if (dPeaks.length) {
    const shared = dPeaks.some(p => matchingTrack(p, peaks, tolerance));
    add('caution', 'D-term LPF · ' + dPeaks.map(p => Math.round(p.frequency)).join(', ') + ' Hz',
      (shared ? 'Спочатку перевір спільні з gyro піки та їх джерело.' : 'Стійкого збігу з піками gyro немає. Перевір спектр D окремо.') +
      ' Якщо шум зберігається, перевір посилення фільтрації D-term і порівняй затримку в PID Performance. Частота піка не дорівнює частоті зрізу.');
  }
  return report;
}
