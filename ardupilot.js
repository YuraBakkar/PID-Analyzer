// ArduPilot DataFlash uses a fixed FMT bootstrap record and little-endian fields.
// The length of every other packet (including skipped ones) comes from its FMT.
const sizes = { b:1, B:1, M:1, h:2, H:2, c:2, C:2, i:4, I:4, e:4, E:4,
  L:4, f:4, d:8, q:8, Q:8, n:4, N:16, Z:64, a:64 };
const axes = ['R', 'P', 'Y'];
const names = ['roll', 'pitch', 'yaw'];
const params = ['RLL','PIT','YAW'];
const deg = 180 / Math.PI;
const finite = Number.isFinite;

function parse(bytes, report) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const string = (i,n) => decoder.decode(bytes.subarray(i,i+n)).split('\0')[0].trim();
  function read(i, type) {
    switch (type) {
      case 'b': return view.getInt8(i);
      case 'B': case 'M': return bytes[i];
      case 'h': return view.getInt16(i,true);
      case 'H': return view.getUint16(i,true);
      case 'c': return view.getInt16(i,true)/100;
      case 'C': return view.getUint16(i,true)/100;
      case 'i': return view.getInt32(i,true);
      case 'I': return view.getUint32(i,true);
      case 'e': return view.getInt32(i,true)/100;
      case 'E': return view.getUint32(i,true)/100;
      case 'L': return view.getInt32(i,true)/1e7;
      case 'f': return view.getFloat32(i,true);
      case 'd': return view.getFloat64(i,true);
      case 'Q': return Number(view.getBigUint64(i,true));
      case 'q': return Number(view.getBigInt64(i,true));
      case 'a': return Int16Array.from({length:32}, (_,k)=>view.getInt16(i+2*k,true));
      default: return string(i,sizes[type]);
    }
  }
  const formats = new Map(), data = Object.create(null), p = Object.create(null);
  const wanted = new Set(['RATE','PIDR','PIDP','PIDY','CTUN','RCOU','PARM','MSG','GYR','ISBH','ISBD','IMU']);
  let version = '', next = 0, truncated = false;
  const gyros = new Map(), imuIds = new Set();
  let batch;
  function gyro(key,t,x,y,z) {
    if (![t,x,y,z].every(finite) || t <= 0) return;
    if (!gyros.has(key)) gyros.set(key,[[],[],[],[]]);
    const g = gyros.get(key);
    if (g[0].at(-1) >= t) return;
    g[0].push(t); g[1].push(x*deg); g[2].push(y*deg); g[3].push(z*deg);
  }
  for (let i=0; i+3<=bytes.length;) {
    if (i>=next) { report(0.03+0.15*i/bytes.length,'Читання ArduPilot DataFlash'); next=i+262144; }
    if (bytes[i]!==0xa3 || bytes[i+1]!==0x95) { i++; continue; }
    const id=bytes[i+2];
    if (id===128) {
      if (i+89>bytes.length) { truncated=true; break; }
      const len=bytes[i+4], name=string(i+5,4), types=string(i+9,16), labels=string(i+25,64).split(',');
      if (len<3 || !/^[\w]{1,4}$/.test(name)) { i++; continue; }
      let offset=3;
      const fields=Array.from(types,(type,j)=>{
        const field=[labels[j]?.trim(),offset,type];
        offset+=sizes[type];
        return field;
      });
      formats.set(bytes[i+3],{len,name,fields:wanted.has(name) && offset===len ? fields : null});
      i+=89;
      continue;
    }
    const fmt=formats.get(id);
    if (!fmt) { i++; continue; }
    if (i+fmt.len>bytes.length) { truncated=true; break; }
    if (fmt.fields) {
      const r=Object.create(null), name=fmt.name;
      for (const [key,offset,type] of fmt.fields) r[key]=read(i+offset,type);
      if (name==='PARM') {
        if (finite(r.Value)) p[r.Name]=Number(r.Value.toPrecision(7));
      } else if (name==='MSG') {
        if (!version && /^(Ardu|APM:)/i.test(r.Message)) version=r.Message;
      } else if (name==='IMU') {
        imuIds.add(r.I ?? 0);
        if (!r.I) gyro('IMU0',r.TimeUS,r.GyrX,r.GyrY,r.GyrZ);
      }
      else if (name==='GYR') gyro('GYR'+(r.I??0),r.SampleUS || r.TimeUS,r.GyrX,r.GyrY,r.GyrZ);
      else if (name==='ISBH') batch=r;
      else if (name==='ISBD') {
        if (batch?.type===1 && batch.N===r.N && batch.mul>0 && batch.smp_rate>0 && r.x?.length===32 && r.y && r.z) {
          for (let j=0;j<32;j++) {
            const k=32*r.seqno+j;
            if (k>=batch.smp_cnt) break;
            gyro('ISB'+batch.instance,batch.SampleUS+k*1e6/batch.smp_rate,r.x[j]/batch.mul,r.y[j]/batch.mul,r.z[j]/batch.mul);
          }
        }
      } else if (finite(r.TimeUS)) (data[name]??=[]).push(r);
    }
    i+=fmt.len;
  }
  if (!formats.size) throw new Error('Не знайдено FMT. Потрібен бінарний лог ArduPilot DataFlash (.BIN).');
  for (const records of Object.values(data)) records.sort((a,b)=>a.TimeUS-b.TimeUS);
  return {data,p,version,gyros,imuIds,truncated};
}

// Match only nearby samples. Never stretch the last recorded actuator value over a gap.
function sampler(records=[]) {
  let i=0;
  const dt=records.length>1 ? (records.at(-1).TimeUS-records[0].TimeUS)/(records.length-1) : 0;
  const limit=Math.min(500000,Math.max(10000,dt*2));
  return t=>{
    while (i+1<records.length && Math.abs(records[i+1].TimeUS-t)<=Math.abs(records[i].TimeUS-t)) i++;
    if (records[i] && Math.abs(records[i].TimeUS-t)<=limit) return records[i];
  };
}

function sensorStreams({gyros,p,imuIds}) {
  for (const prefix of ['GYR','ISB']) {
    const keys=[...gyros.keys()].filter(k=>k.startsWith(prefix)).sort((a,b)=>+a.slice(3)-b.slice(3));
    if (!keys.length) continue;
    const batch=prefix==='ISB';
    const opt=p[batch?'INS_LOG_BAT_OPT':'INS_RAW_LOG_OPT'];
    const paired=opt & (batch?4:8);
    const post=opt & (batch?2:4);
    const first=keys[0], id=Number(first.slice(3));
    const other=prefix+(id+imuIds.size);
    if (!finite(opt) || (paired && (!imuIds.size || id>=imuIds.size))) {
      return {unknown:first,signal:gyros.get(first)};
    }
    if (paired || !post) return {raw:first,pre:gyros.get(first),
      filtered:paired && gyros.has(other) ? other : null,after:paired ? gyros.get(other) : null};
    return {filtered:first,after:gyros.get(first)};
  }
  return gyros.has('IMU0') ? {filtered:'IMU0',after:gyros.get('IMU0')} : {};
}

export function decodeArduPilot(bytes,report) {
  const parsed=parse(bytes,report);
  const {data,p,version,truncated}=parsed;
  let streams=sensorStreams(parsed);
  const warnings=[];
  if (truncated) warnings.push('Останній пакет DataFlash неповний. Використано цілі пакети.');
  const pid=axes.map(a=>(data['PID'+a]||[]).filter(r=>finite(r.Tar)&&finite(r.Act)));
  const rate=(data.RATE||[]).filter(r=>axes.every(a=>finite(r[a])&&finite(r[a+'Des'])));
  const hasRate=rate.length>=4;
  // A normal IMU record duplicates the rate feedback at a lower frequency.
  if (streams.filtered==='IMU0' && (hasRate || pid.every(records=>records.length>=4))) streams={};
  const fromPid=!hasRate && pid.every(records=>records.length>=4);
  const signal=streams.after || streams.pre || streams.signal;
  if (!hasRate && !fromPid && !signal) throw new Error('У DataFlash немає RATE, повного набору PIDR/PIDP/PIDY або запису IMU, GYR чи ISBH/ISBD із даними gyro.');
  const clock=hasRate ? rate : fromPid ? pid[0] : null;
  const timeline=clock ? clock.map(r=>r.TimeUS) : signal[0];
  const source=hasRate?'RATE':fromPid?'PIDR/PIDP/PIDY':'IMU';
  const samples=pid.map(sampler), ctun=sampler(data.CTUN);
  const index={'time (us)':0};
  const columns=[];
  const add=(key,fn)=>{ index[key]=1+columns.length; columns.push(fn); };
  for (const [i,a] of axes.entries()) {
    if (clock) add('setpoint['+i+']',(j,terms)=>hasRate?rate[j][a+'Des']:terms[i]?.Tar*deg);
    add('gyroADC['+i+']',(j,terms)=>hasRate?rate[j][a]:fromPid?terms[i]?.Act*deg:signal[i+1][j]);
    for (const term of ['P','I','D','FF']) {
      if (pid[i].some(r=>finite(r[term]))) add('axis'+term[0]+'['+i+']',(_,terms)=>terms[i]?.[term]);
    }
  }
  const throttle=hasRate && rate.some(r=>finite(r.AOut))?'RATE.AOut':data.CTUN?.some(r=>finite(r.ThO))?'CTUN.ThO':null;
  if (throttle) add('setpoint[3]',j=>1000*(throttle==='RATE.AOut'?rate[j].AOut:ctun(timeline[j])?.ThO));
  const rows=[];
  for (let j=0;j<timeline.length;j++) {
    const t=timeline[j];
    if (t<=0 || t<=rows.at(-1)?.[0]) continue;
    const terms=samples.map(fn=>fn(t));
    if (fromPid && !terms.every(Boolean)) continue;
    const row=[t,...columns.map(fn=>fn(j,terms))];
    rows.push(row);
  }
  if (rows.length<4) throw new Error('Замало синхронних записів кутової швидкості в DataFlash.');
  const hz=(rows.length-1)*1e6/(rows.at(-1)[0]-rows[0][0]);
  if (!(hz>=4 && hz<=16000)) throw new Error('Некоректна або надто низька частота запису DataFlash.');
  // Incomplete PID channels are omitted rather than filled with invented zeroes.
  for (const [key,col] of Object.entries(index)) {
    if (rows.some(row=>!finite(row[col]))) delete index[key];
  }
  const family=Object.keys(p).some(k=>k.startsWith('Q_A_RAT_'))?'Q_A_RAT_':
    Object.keys(p).some(k=>k.startsWith('ATC_RAT_')) || /Copter/i.test(version)?'ATC_RAT_':'';
  const metadata={fwType:'ArduPilot',version,p,source,family,throttle:index['setpoint[3]']?throttle:null};
  for (const [i,name] of names.entries()) {
    const gains=['P','I','D'].map(k=>p[family+params[i]+'_'+k]??'—');
    metadata[name+'PID']=gains.join(',');
  }
  const motorIds=[];
  for (let i=1;i<=14;i++) {
    const f=p['SERVO'+i+'_FUNCTION'];
    if ((f>=33 && f<=40)||(f>=82 && f<=85)) motorIds.push('C'+i);
  }
  const motorRows=(data.RCOU||[]).filter(r=>r.TimeUS>=rows[0][0] && r.TimeUS<=rows.at(-1)[0] && motorIds.length && motorIds.every(k=>r[k]>0));
  const motorIndex={'time (us)':0};
  motorIds.forEach((_,i)=>motorIndex['motor['+i+']']=i+1);
  const min=p.MOT_PWM_MIN, max=p.MOT_PWM_MAX;
  if (min>0 && max>min) metadata.motorOutput=min+','+max;
  return {rows,index,metadata,streams,warnings,motorIndex,pid,
    motorRows:motorRows.map(r=>[r.TimeUS-rows[0][0],...motorIds.map(k=>r[k])])};
}

// Use the native IMU sample grid. Do not interpolate across separate ISBH bursts.
export function imuWindows(stream,rows,index) {
  if (!stream || stream[0].length<32) return null;
  const t=stream[0], steps=[];
  for (let i=1;i<t.length;i+=Math.ceil(t.length/5000)) steps.push(t[i]-t[i-1]);
  steps.sort((a,b)=>a-b);
  const dt=steps[Math.floor(steps.length/2)];
  const rate=Math.round(1e6/dt);
  if (rate<50 || rate>16000) return null;
  const length=Math.round(0.3*rate), windows=[], throttle=new Float32Array(t.length);
  const col=index['setpoint[3]'];
  let j=0, start=0;
  for (let i=0;i<t.length;i++) {
    while (j+1<rows.length && rows[j+1][0]<=t[i]) j++;
    if (i && t[i]-t[i-1]>2.5*dt) start=i;
    if (col && Math.abs(t[i]-rows[j][0])>250000) { start=i+1; continue; }
    if (col) throttle[i]=rows[j][col]/10;
    if (i-start+1===length) {
      windows.push({start});
      start+=Math.max(1,Math.floor(length/16));
    }
  }
  return windows.length ? {stream,rate,length,windows,throttle} : null;
}

// Preserve PID terms on their own clock, even if RATE and PID start at different times.
export function pidChannels(trace, records, start, end) {
  const {series,metrics}=trace.performanceData;
  for (const key of ['P','I','D','FF']) {
    const samples=records.filter(r=>r.TimeUS>=start && r.TimeUS<=end && finite(r[key]));
    if (!samples.length) continue;
    const stride=Math.ceil(samples.length/4000);
    const points=[];
    let square=0, peak=0;
    for (const [i,r] of samples.entries()) {
      square+=r[key]**2;
      peak=Math.max(peak,Math.abs(r[key]));
      if (i%stride===0) points.push([(r.TimeUS-start)/1e6,r[key]]);
    }
    series[key[0]]=points;
    if (key==='I') metrics.iPeak=peak;
    if (key==='D') metrics.dRms=Math.sqrt(square/samples.length);
  }
}

export function recommendations(trace,h,i) {
  const {p,source,family}=h;
  const key=family+params[i]+'_';
  const fmt=k=>p[k]??'—';
  const settings=[['Gyro LPF · INS_GYRO_FILTER',fmt('INS_GYRO_FILTER')+' Hz']];
  const modes=['Fixed','Throttle','RPM','ESC','FFT','RPM 2'];
  for (const bank of ['INS_HNTCH','INS_HNTC2']) {
    const mode=p[bank+'_MODE'];
    settings.push([bank, p[bank+'_ENABLE']===0?'Вимкнено':
      (p[bank+'_ENABLE']===1?'Увімкнено':'Стан невідомий')+' · '+(modes[mode]??'—')+
      ' · FREQ '+fmt(bank+'_FREQ')+' Hz · BW '+fmt(bank+'_BW')+' Hz · HMNCS '+fmt(bank+'_HMNCS')]);
  }
  if (family) settings.push([key+'FLTD',fmt(key+'FLTD')+' Hz']);
  const actions=[], pid=[];
  const add=(kind,title,text)=>actions.push({kind,title,text});
  const tip=(kind,title,text)=>pid.push({kind,title,text});
  const rawOnly=trace.noiseRaw && (!trace.filteredPrefix || trace.noiseGyro.frequencies.at(-1)<=100);
  const plot=rawOnly ? trace.noiseRaw : trace.noiseGyro;
  const max=Math.min(1000,Math.floor(plot.frequencies.at(-1)));
  const peaks=plot.analysis?.peaks??[];
  const raw=trace.noiseRaw?.analysis?.peaks??[];
  const d=trace.noiseD.analysis?.peaks??[];
  const limit='Межа пошуку '+max+' Hz · '+(rawOnly ? trace.rawPrefix : trace.gyroPrefix);
  if (rawOnly) add('caution','Аналіз до фільтрів','Спектр після фільтрації недоступний або має замалу частоту. Перевір, чи залишаються ці піки після фільтрів, перш ніж змінювати налаштування.');
  if (!h.throttle) add('caution','Немає RATE.AOut або CTUN.ThO','Доступний середній спектр. Без газу неможливо відрізнити рухомі піки від стабільних.');
  if (max<=100 || !plot.analysis || plot.analysis.bands<3 || !peaks.length) {
    add('caution',limit,max<=100 ? 'Пошук від 100 Hz недоступний. Запиши високочастотний GYR або ISBH/ISBD. За RATE такої частоти оцінити моторний шум неможливо.'
      : 'Немає достатньо повторюваних піків для вибору notch. Перевір запис на різних рівнях газу та частоту IMU.');
  } else add('info',limit,'Кандидати визначені за зміною частоти з газом. Перевір повторюваність у другому логу та механіку.');
  if (!trace.comparison) add('hint','Ослаблення не визначено','Потрібні синхронні записи до і після фільтрів однієї IMU. Перевір INS_RAW_LOG_OPT або INS_LOG_BAT_OPT. Окремі пакети вимірювань не порівнюються в dB.');
  for (const [n,peak] of peaks.entries()) {
    const f=Math.round(peak.frequency);
    const span=Math.floor(peak.min)+'–'+Math.ceil(peak.max)+' Hz';
    const title='№'+(n+1)+' · '+f+' Hz · '+peak.confidence+' впевненість';
    const shape=peak.width?'Ширина '+peak.width.toFixed(1)+' Hz, Q ≈ '+peak.q.toFixed(1)+'. ':'Ширина та Q невідомі. ';
    if (peak.kind==='fixed') {
      const found=['INS_HNTCH','INS_HNTC2'].find(b=>p[b+'_ENABLE']===1 && p[b+'_MODE']===0 && Math.abs(p[b+'_FREQ']-f)<=Math.max(5,plot.step*2));
      add('info',title,shape+'Стабільна смуга '+span+'. '+(found?'Перевір '+found+'_BW та '+found+'_ATT для чинного фільтра.'
        :'Якщо пік залишиться, перевір фіксований notch (INS_HNTCH_MODE = 0, INS_HNTCH_FREQ близько '+f+' Hz). Якщо перший банк зайнятий, перевір INS_HNTC2. Ширину INS_HNTCH_BW підбирай окремо.'));
    } else if (peak.kind==='moving') {
      add('info',title,shape+'Пік рухається з газом у межах '+span+'. Перевір INS_HNTCH_MODE за джерелом відстеження (1 — газ для Copter, 2 — RPM, 3 — ESC, 4 — FFT). Звір INS_HNTCH_REF та INS_HNTCH_HMNCS з телеметрією. Межі піка не задають INS_HNTCH_FREQ напряму.');
    } else add('hint',title,shape+'Траєкторія непевна. Повтори запис перед вибором фільтра.');
  }
  if (raw.length && trace.noiseRaw!==plot) add('info','До фільтрації',raw.map(r=>Math.round(r.frequency)+' Hz'+(r.comparison?' ('+r.comparison.db.toFixed(1)+' dB)':'')).join(' · ')+'. Перевір залишкові піки після фільтрів.');
  if (d.length && family) add('caution','D-term · '+key+'FLTD','Піки '+d.map(v=>Math.round(v.frequency)).join(', ')+' Hz. Перевір спільні смуги з gyro перед зміною зрізу фільтра D.');
  const metrics=trace.performanceData.metrics;
  if (source==='IMU') tip('caution','Немає команди','Для оцінки PID потрібні RATE або PIDR, PIDP та PIDY з Tar і Act.');
  else {
    if (!family) tip('info','Джерело команди · '+source,'У логу не визначено групу PID. Перевір параметри PARM та порівняй команду з виміряною швидкістю для кожної осі.');
    if (family) tip('info',key+'P / I / D / FF',['P','I','D','FF'].map(k=>k+' = '+fmt(key+k)).join(' · ')+'. Зістав команду й фактичну швидкість на тих самих маневрах.');
    if (!h.throttle) tip('hint','Газ не записано','Для розподілу відгуку за часом вибери vs log time. Для порівняння за газом потрібен RATE.AOut або CTUN.ThO.');
    if (trace.windows.low<10 || trace.sampleRate<50) tip('caution','Недостатньо даних для оцінки відгуку',trace.sampleRate<50 ? 'Частота запису нижча за 50 Hz. Для оцінки швидкого відгуку потрібен частіший запис RATE.' : 'Потрібно хоча б 10 придатних вікон. Запиши більше маневрів по цій осі.');
    else if (family && metrics.overshoot>15) tip('caution','Переліт '+metrics.overshoot.toFixed(1)+'%', 'Перевір '+key+'P і '+key+'D на зупинках після маневру. Перед зміною D перевір шум і обмеження виходів.');
    else if (family && finite(metrics.rms)) tip('hint','Помилка RMS '+metrics.rms.toFixed(1)+' °/с','Якщо при сталій команді похибка зберігається, перевір '+key+'I, '+key+'IMAX і запас керування. Для відставання під час руху звір '+key+'FF.');
    if (!trace.performanceData.series.P) tip('hint','Немає повного запису PID'+axes[i],'Для окремих внесків P, I, D та FF перевір запис PID у LOG_BITMASK.');
  }
  trace.pidAdvice=pid;
  return {settings,actions};
}
