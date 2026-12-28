// INAV can report "Cleanflight" as its firmware type. Use the revision as well.
export function isInav(header) {
  return /^INAV\b/i.test(header?.version || '') || /^INAV\b/i.test(header?.fwType || '');
}

export function describeInav(header, index) {
  const fields = Object.keys(index);
  const fw = fields.some(key => /^fw(Alt|Pos|Nav)/.test(key));
  const mc = fields.some(key => /^mc(Pos|Vel|Surface)/.test(key));
  header.fwType = 'INAV';
  header.platform = fw === mc ? '' : fw ? 'fw' : 'mc';
  header.throttle = index['rcCommand[3]'] !== undefined || index['setpoint[3]'] !== undefined;
}

export function inavRecommendations(trace, header) {
  const { platform, throttle } = header;
  const { source, series, metrics } = trace.performanceData;
  const gains = header[trace.name + 'PID']?.split(',') || [];
  const pid = [], actions = [];
  const tip = (kind, title, text) => pid.push({kind, title, text});
  const add = (kind, title, text) => actions.push({kind, title, text});
  const value = key => header[key] || '—';
  const hz = key => header[key] === '0' ? 'вимкнено' : header[key] ? header[key] + ' Hz' : '—';
  const rpm = header.rpm_gyro_filter_enabled;
  const settings = [
    ['Gyro LPF · gyro_main_lpf_hz', hz('gyro_lowpass_hz')],
    ['D-term · dterm_lpf_hz', hz('dterm_lpf_hz')],
    ['Dynamic Gyro Notch', 'Мін. ' + value('dynamicGyroNotchMinHz') + ' Hz · Q ' + value('dynamicGyroNotchQ')],
    ['RPM Gyro', rpm === '0' ? 'Вимкнено' : (rpm === '1' ? 'Увімкнено' : 'Стан невідомий') +
      ' · гармонік ' + value('rpm_gyro_harmonics') + ' · мін. ' + value('rpm_gyro_min_hz') + ' Hz']
  ];
  const term = platform === 'mc' ? 'CD' : platform === 'fw' ? 'FF' : 'CD / FF';
  const config = platform === 'mc' ? 'Мультикоптер' : platform === 'fw' ? 'Літак' : 'Тип апарата невідомий';
  trace.inav = true;
  trace.feedforwardLabel = term;
  trace.pidAdvice = pid;
  tip('info', config + ' · ' + trace.name, ['P','I','D',term].map((k,i) => k + ' = ' + (gains[i] || '—')).join(' · ') +
    (platform ? '. Тип визначено за навігаційними полями логу.' : '. Звір профіль INAV перед зміною параметрів.'));
  if (!source || !trace.filteredPrefix) {
    tip('caution', 'Бракує даних для PID', 'Потрібні axisRate та gyroADC. За положенням стиків неможливо точно визначити цільову швидкість.');
  } else if (trace.sampleRate < 50) {
    tip('caution', 'Запис нижче 50 Hz', 'Порівнюй команду і gyro на графіку. Для оцінки швидкого відгуку збільш частоту Blackbox.');
  } else if (trace.windows.low < 10) {
    tip('hint', 'Замало маневрів', 'Потрібно щонайменше 10 придатних вікон для оцінки відгуку по цій осі.');
  } else if (platform) {
    const param = k => platform + '_' + k + '_' + trace.name;
    if (metrics.overshoot > 15) tip('caution','Переліт ' + metrics.overshoot.toFixed(1) + '%',
      'Звір ' + param('p') + ' і ' + param('d') + ' на зупинках. Перевір шум D та обмеження ' +
      (platform === 'fw' ? 'ходу сервоприводів.' : 'команд моторів.'));
    else tip('hint', 'Відстеження команди', 'Якщо на сталій команді похибка зберігається, перевір ' + param('i') +
      ' і запас керування. Для коливань після маневру звір ' + param('p') + ' та ' + param('d') + '.');
    if (series.F) tip('info', param(platform === 'mc' ? 'cd' : 'ff'), platform === 'mc'
      ? 'Зістав імпульс Control Derivative зі зміною axisRate та перельотом після руху стика.'
      : 'Зістав Feedforward з потрібною швидкістю обертання на однаковій повітряній швидкості.');
  }

  const limit = Math.floor(Math.min(1000, trace.sampleRate / 2));
  const peaks = trace.noiseGyro.analysis?.peaks || [];
  if (!trace.comparison) add('hint', 'Ослаблення недоступне', 'Для порівняння потрібні gyroRaw і gyroADC в одному записі. Debug не замінює gyroRaw.');
  if (!throttle || limit <= 100 || !trace.filteredPrefix || !peaks.length) {
    add('info', 'Спектр до ' + limit + ' Hz', !throttle ? 'Немає газу для класифікації резонансів.' :
      limit <= 100 ? 'Пошук від 100 Hz недоступний. Запиши Blackbox з вищою частотою.' :
      !trace.filteredPrefix ? 'Бракує gyroADC для оцінки залишкових піків.' :
      'Повторюваних піків після фільтрів не виявлено. Перевір покриття різних рівнів газу перед змінами.');
  } else {
    for (const [i, p] of peaks.entries()) {
      const title = 'Gyro №' + (i+1) + ' · ' + Math.round(p.frequency) + ' Hz';
      const detail = Math.floor(p.min) + '–' + Math.ceil(p.max) + ' Hz · впевненість ' + p.confidence + '. ' +
        (p.width ? 'Ширина ' + p.width.toFixed(1) + ' Hz · Q ≈ ' + p.q.toFixed(1) + '. ' : '');
      if (p.kind === 'moving') add('info', title, detail +
        'Частота змінюється з газом. Звір оберти з піком, rpm_gyro_filter_enabled і rpm_gyro_min_hz. ' +
        (Number(header.dynamicGyroNotchMinHz) > p.min ? 'Нижній край нижче dynamic_gyro_notch_min_hz. Перевір межу пошуку.' :
          'Перевір dynamic_gyro_notch_enabled і діапазон відстеження.'));
      else if (p.kind === 'fixed') add('info', title, detail +
        'Пік стабільний. Перевір механіку і повтори вимірювання. Звір dynamic_gyro_notch_min_hz та dynamic_gyro_notch_q. Q піка не переноситься напряму в CLI.');
      else add('hint', title, detail + 'Запиши довші ділянки на різних рівнях газу для вибору типу фільтра.');
    }
  }
  const d = trace.noiseD.analysis?.peaks || [];
  if (d.length) add('caution','D-term · ' + d.map(p=>Math.round(p.frequency)).join(', ') + ' Hz',
    'Зістав із gyro на тих самих рівнях газу. Перевір dterm_lpf_hz, а після зміни порівняй затримку та шум.');
  return {settings,actions};
}
