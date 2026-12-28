const flightAnalysis = (() => {
  const el = id => document.getElementById(id);
  const number = (x, digits=1) => Number.isFinite(x) ? x.toFixed(digits) : '—';
  const colors = ['#86b3ff','#82d69d','#efbb6b'];
  const facts = (id,items) => {
    el(id).innerHTML=items.map(([key,value])=>'<div>'+escapeHtml(key)+'<strong>'+escapeHtml(String(value))+'</strong></div>').join('');
  };
  const full = session => session.original || session;
  const start = el('range-start'), end = el('range-end'), plot=el('timeline-plot');
  let lastSession, anchor;
  function duration() { return full(sessions[sessionIndex]).duration; }
  function interval() { return [start.valueAsNumber,end.valueAsNumber]; }
  function paintRange() {
    const session=full(sessions[sessionIndex]), tr=session.traces[axisIndex];
    const [a,b]=interval(), total=session.duration;
    const valid=a>=0 && b<=total+0.001 && b-a>=1;
    el('range-run').disabled=!valid;
    const hasGas=tr.diagnosis.hasThrottle;
    el('range-note').textContent=valid ?
      number(b-a,2)+' с · '+(hasGas?'зелений — газ, ':'')+'синій — |gyro| відносно піка. Перетягни по графіку, щоб вибрати проміжок.' :
      'Вибери щонайменше 1 с у межах сесії. Для частотного аналізу потрібні довші ділянки.';
    const rect=plot.getBoundingClientRect(), w=rect.width, h=rect.height, ratio=devicePixelRatio||1;
    plot.width=w*ratio;plot.height=h*ratio;
    const ctx=plot.getContext('2d');
    ctx.scale(ratio,ratio);
    const x=t=>t/total*w;
    const height=h-20;
    ctx.fillStyle='#101713';ctx.fillRect(0,0,w,height);
    const max=Math.max(1,...tr.samples.map(r=>Math.abs(r[2])));
    for (const k of hasGas?[2,3]:[2]) {
      ctx.strokeStyle=colors[k-2];ctx.beginPath();
      for (const row of tr.samples) {
        const scale=k===2?Math.abs(row[k])/max:row[k]/100;
        ctx.lineTo(x(row[0]-tr.timeStart),height-2-(height-4)*Math.min(1,Math.max(0,scale)));
      }
      ctx.stroke();
    }
    if (valid) {
      ctx.fillStyle='#0c110fc9';ctx.fillRect(0,0,x(a),height);ctx.fillRect(x(b),0,w-x(b),height);
      ctx.fillStyle='#93e4ae25';ctx.fillRect(x(a),0,x(b-a),height);
      ctx.fillStyle='#abe9ba';
      for (const t of [a,b]) ctx.fillRect(Math.min(w-2,x(t)),0,2,height);
    }
    ctx.font='11px monospace';ctx.fillStyle='#a6baac';
    for (let i=0;i<=4;i++) {
      ctx.textAlign=i===0?'left':i===4?'right':'center';
      ctx.fillText(number(total*i/4,total<10?2:1)+'s',w*i/4,h-4);
    }
  }
  function setIntervalFields(a,b) {
    start.value=number(a,3);end.value=number(b,3);paintRange();
  }
  function timeline(session) {
    el('active-range').textContent=session.range?
      'У звіті '+number(session.range.start,3)+'–'+number(session.range.end,3)+' с · час від початку ділянки':'У звіті вся сесія';
    if (lastSession!==session) {
      lastSession=session;
      start.max=end.max=number(duration(),3);
      setIntervalFields(session.range?.start??0,session.range?.end??duration());
    } else paintRange();
  }
  start.oninput=end.oninput=paintRange;
  function pointerTime(e) {
    const rect=plot.getBoundingClientRect();
    return Math.min(1,Math.max(0,(e.clientX-rect.left)/rect.width))*duration();
  }
  plot.onpointerdown=e=>{
    const t=pointerTime(e),[a,b]=interval(), border=duration()*10/plot.clientWidth;
    anchor=Math.abs(t-a)<border?b:Math.abs(t-b)<border?a:t;
    plot.setPointerCapture(e.pointerId);
  };
  plot.onpointermove=e=>{
    if (anchor==null || !plot.hasPointerCapture(e.pointerId)) return;
    const t=pointerTime(e);
    setIntervalFields(Math.min(anchor,t),Math.max(anchor,t));
  };
  plot.onlostpointercapture=()=>{anchor=null;};
  el('range-auto').onclick=()=>{
    const s=full(sessions[sessionIndex]), tr=s.traces[0];
    const active=tr.samples.filter((row,i)=>tr.diagnosis.hasThrottle?
      row[3]>10:s.traces.some(axis=>Math.abs(axis.samples[i]?.[2])>20));
    if (!active.length || active.at(-1)[0]-active[0][0]<1) {
      el('range-note').textContent='Замало активності. Вибери ділянку вручну.';
      return;
    }
    setIntervalFields(active[0][0]-tr.timeStart,active.at(-1)[0]-tr.timeStart);
    el('range-note').textContent='Оцінка за '+(tr.diagnosis.hasThrottle?'газом понад 10%':'рухом понад 20°/с')+
      '. Перевір межі перед перерахунком. Це не точні моменти зльоту й посадки.';
  };
  function reset() {
    sessions[sessionIndex]=full(sessions[sessionIndex]);
    lastSession=null;
    render();
  }
  el('range-reset').onclick=reset;
  el('range-run').onclick=async()=>{
    if (el('range-run').disabled || activeWorker) return;
    const [a,b]=interval(), id=sessionIndex, previous=sessions[id], original=full(previous);
    if (a===0 && b>=original.duration-0.001) return reset();
    const range={start:a,end:b,entry:original.entry};
    results.inert=true;
    progress.classList.remove('hidden');
    el('progress-title').textContent='Перерахунок ділянки';
    showProgress(0,'Читання запису');
    el('range-note').textContent='Перерахунок…';
    try {
      const data=await decodeFile(original.file,(f,label)=>{
        showProgress(100*f,label);
        el('range-note').textContent=number(f*100,0)+'% · '+label;
      },range);
      if (!data.sessions.length) throw new Error(data.failures.join(' ') || 'Ділянку не знайдено');
      sessions[id]={...data.sessions[0],sourceName:original.sourceName,original,range};
      render();
    } catch(error) {
      sessions[id]=previous;
      el('range-note').textContent='Перерахунок не завершено. '+error.message;
    } finally {
      activeWorker?.terminate();activeWorker=undefined;
      results.inert=false;
      progress.classList.add('hidden');
    }
  };

  function legend(canvas,series) {
    canvas.parentElement.querySelector('.legend').innerHTML=series.map(s=>
      '<span><i class="line" style="background:'+s.color+'"></i>'+escapeHtml(s.label)+'</span>').join('');
  }
  function overview(session) {
    const traces=session.traces;
    el('overview-title').textContent=firmware(session)+' · '+number(session.duration,1)+' с · '+session.sampleRate+' Hz';
    const cards=[], priorities=[];
    function status(name,state,value,view,axis,priority,text) {
      const target=' data-dest="'+view+'-view" data-index="'+axis+'"';
      cards.push('<button type="button" class="'+state+'"'+target+'><span>'+name+' ↗</span><strong>'+escapeHtml(value)+'</strong></button>');
      if (text) priorities.push({priority,html:'<button type="button"'+target+'>'+escapeHtml(text)+' ↗</button>'});
    }
    const weak=traces.filter(t=>!t.diagnosis.low.metrics || t.diagnosis.low.confidence==='low');
    const axes=list=>list.map(t=>AXIS_LABELS[traces.indexOf(t)]).join(', ');
    status('Якість відгуку',weak.length?'watch':'ok',weak.length?'Обмежена · '+axes(weak):'Достатня для трьох осей',
      'response',weak.length?traces.indexOf(weak[0]):0,0,weak.length?'Перевір якість запису та маневри на '+axes(weak):null);
    const valid=traces.filter(t=>!weak.includes(t));
    const flagged=valid.filter(t=>{
      const m=t.diagnosis.low.metrics;
      return m.ringHz || m.settling==null || Object.entries(diagnostics.limits).some(([key,v])=>m[key]>v);
    });
    status('PID response',flagged.length?'watch':valid.length?'ok':'',flagged.length?axes(flagged):valid.length?'У межах порогів · '+axes(valid):'Замало даних',
      'response',flagged.length?traces.indexOf(flagged[0]):0,3,flagged.length?'Звір переліт, час відгуку й коливання на '+axes(flagged):null);
    for (const [key,title] of [['noiseGyro','Gyro після фільтрів'],['noiseD','D-term']]) {
      const recorded=traces.filter(t=>(key!=='noiseGyro'||t.filteredPrefix) && t[key].histSum && t[key].analysis?.bands>=3 && t[key].frequencies.at(-1)>100);
      const peaks=recorded.filter(t=>t[key].analysis.peaks.length);
      const best=peaks[0], frequency=best?.[key].analysis.peaks[0].frequency;
      status(title,peaks.length?'watch':recorded.length?'ok':'',peaks.length?'Піки · '+axes(peaks):recorded.length?'Без повторних піків · '+axes(recorded):'Замало даних',
        'noise',best?traces.indexOf(best):0,2,best?'Зістав '+title+' біля '+number(frequency,0)+' Hz · '+AXIS_LABELS[traces.indexOf(best)]:null);
    }
    const upper=session.motors?.upper;
    status('Мотори ≥99%',upper>0?'watch':Number.isFinite(upper)?'ok':'',Number.isFinite(upper)?number(upper,2)+'% зразків':'Немає меж або команд',
      'performance',0,1,upper>0?'Перевір збіги піків помилки з командами біля верхньої межі моторів':null);
    const raw=traces.filter(t=>t.comparison);
    status('Порівняння gyro',raw.length?'ok':'',raw.length?axes(raw):'Немає парних даних','noise',raw.length?traces.indexOf(raw[0]):0,4,
      !raw.length?'Перевір можливість запису gyro до та після фільтрів':null);
    el('overview-status').innerHTML=cards.join('');
    el('priorities').innerHTML=priorities.sort((a,b)=>a.priority-b.priority).map(p=>p.html).join('')||'За доступними даними немає пріоритетних зауважень.';
    const lines=traces.map((t,i)=>({label:AXIS_LABELS[i],color:colors[i],points:(t.performanceData.series.error||[]).map(([x,y])=>[x,Math.abs(y)])})).filter(l=>l.points.length);
    drawChart(el('overview-chart'),lines,{empty:'Для помилки потрібні команда та gyro.'});
    legend(el('overview-chart'),lines);
  }
  el('overview-view').onclick=e=>{
    const link=e.target.closest('button[data-dest]');
    if (!link) return;
    document.querySelector('[data-axis="'+link.dataset.index+'"]').click();
    document.querySelector('[data-view="'+link.dataset.dest+'"]').click();
    if (link.dataset.dest==='response-view') document.querySelector('.quality-panel').open=true;
  };

  function frequencyChart(id,points,fields,options={}) {
    const canvas=el(id);
    const lines=fields.map(([key,label,color],i)=>({label,color,width:i?2:1.5,
      points:points.map(p=>[Math.log10(p.frequency),p[key]])}));
    drawChart(canvas,lines,{...options,rightMargin:28,formatX:x=>number(10**x,x<1?1:0)+' Hz',
      formatY:y=>number(y,Math.abs(y)<10?2:1),empty:options.empty||'Недостатньо даних'});
    legend(canvas,points.length?lines:[]);
    canvas.onpointermove=canvas.onpointerdown=canvas.onpointerleave=null;
    if (!points.length) return;
    const readout=canvas.parentElement.querySelector('.legend');
    canvas.onpointermove=canvas.onpointerdown=e=>{
      const r=canvas.getBoundingClientRect(), fraction=Math.min(1,Math.max(0,(e.clientX-r.left-48)/(r.width-76)));
      const hz=points[0].frequency*(points.at(-1).frequency/points[0].frequency)**fraction;
      const hit=points.reduce((a,b)=>Math.abs(b.frequency-hz)<Math.abs(a.frequency-hz)?b:a);
      readout.textContent=number(hit.frequency,2)+' Hz · '+fields.map(([k,title])=>title+' '+number(hit[k],2)).join(' · ');
      if (hit.coherence!==undefined && id!=='bode-coherence') readout.textContent+=' · γ² '+number(hit.coherence,2);
    };
    canvas.onpointerleave=e=>{if (e.pointerType!=='touch') legend(canvas,lines);};
  }
  function bode(trace) {
    const result=trace.bode;
    const reason=!trace.performanceData.source?'Немає записаної команди.':
      trace.performanceData.source==='P'?'Команду оцінено через P. Для незалежної оцінки запиши setpoint.':
      !trace.filteredPrefix?'Потрібен gyro після фільтрів.':
      trace.sampleRate<50?'Частота запису нижча за 50 Hz.':
      trace.diagnosis.loss>10?'Забагато пропусків запису.':
      !result || result.count<5?'Потрібно хоча б п’ять неперервних вікон по 1 с із перекриттям до 50%.':
      !result.usable?'Замало частот із достатнім збудженням і когерентністю.':'';
    const points=(result?.points||[]).map(p=>({...p,goodGain:p.coherence>=0.7?p.db:NaN,goodPhase:p.coherence>=0.7?p.phase:NaN}));
    facts('bode-stats',[
      ['Вікна Hann',result?.count||0],['Опора 1–5 Hz',number(result?.reference)+' dB'],
      ['Смуга −3 dB',number(result?.bandwidth)+' Hz'],
      ['Пік підсилення',result?.peak?number(result.peak.frequency)+' Hz · '+number(result.peak.db)+' dB':'—']
    ]);
    el('bode-note').textContent=reason||'Оцінка H1 за методом Велча. Смуга визначається за спадом на 3 dB від медіани низьких частот. Прочерк означає, що надійний перетин або пік не знайдено. Це відгук замкненого контуру, за ним не визначається запас стійкості.';
    const gray='#849089';
    frequencyChart('bode-gain',points,[['db','Усі, dB',gray],['goodGain','γ² ≥ 0,7',colors[0]]],
      {hlines:Number.isFinite(result?.reference)?[result.reference-3]:[0]});
    frequencyChart('bode-phase',points,[['phase','Усі, °',gray],['goodPhase','γ² ≥ 0,7',colors[1]]]);
    frequencyChart('bode-coherence',points,[['coherence','γ²',colors[2]]],{yDomain:[0,1],hlines:[0.7]});
  }

  let modelSession, modelRate;
  function simulate(session,tr,reset=false) {
    const knownScale=tr.rawPrefix==='gyroUnfilt' || (tr.inav && tr.rawPrefix==='gyroRaw') || (tr.ardu && tr.rawPrefix);
    const raw=knownScale && tr.noiseRaw?.histSum ? tr.noiseRaw : null;
    const rate=raw?2*raw.frequencies.at(-1):tr.sampleRate;
    const max=Math.max(1,Math.floor(rate*0.49));
    const meta=session.metadata;
    if (session!==modelSession || rate!==modelRate || reset) {
      modelSession=session; modelRate=rate;
      const first=tr.noiseRaw?.analysis?.peaks?.[0]||tr.noiseGyro.analysis?.peaks?.[0];
      const setting=(id,value)=>{
        el(id).max=max;
        el(id).value=Math.max(1,Math.min(max,Math.round(value)));
      };
      for (const [id,hz] of [['sim-gyro',Number(meta.gyro_lowpass_hz)||meta.p?.INS_GYRO_FILTER||100],
        ['sim-d',Number(meta.dterm_lpf_hz)||60]]) {
        setting(id+'-hz',hz);setting(id+'-slider',hz);el(id+'-type').value='1';
      }
      setting('sim-center',first?.frequency||200);
      setting('sim-probe',30);
      el('sim-notch').checked=false;el('sim-q').value=5;
      el('sim-width').value=number(el('sim-center').value/5,2);
    }
    const value=id=>el(id).valueAsNumber;
    const options={gyroType:el('sim-gyro-type').value,gyro:value('sim-gyro-hz'),
      dType:el('sim-d-type').value,d:value('sim-d-hz'),notch:el('sim-notch').checked,center:value('sim-center'),q:value('sim-q')};
    const probe=value('sim-probe');
    const required=['sim-probe'];
    if (options.gyroType!=='off') required.push('sim-gyro-hz');
    if (options.dType!=='off') required.push('sim-d-hz');
    if (options.notch) required.push('sim-center','sim-q','sim-width');
    const valid=required.every(id=>el(id).value && el(id).validity.valid);
    el('sim-source').textContent='Модель · '+number(rate,0)+' Hz · верхня межа введення '+max+' Hz';
    el('sim-note').textContent=!valid?'Перевір додатні значення полів та межі частоти.':
      (raw?'Джерело · '+tr.rawPrefix+'. ':'Немає придатного сирого gyro. Доступна теоретична характеристика фільтрів. ')+
      'Початкові значення — приклад із доступними зрізами з логу. Модель не відтворює всі фільтри прошивки.';
    const model=valid?filterModel.simulate(raw,options,rate):null;
    const r=model?.probe(probe), pts=model?.points||[];
    const loss=x=>Number.isFinite(x)?number(x)+' dB':'—';
    facts('sim-stats',valid?[
      ['Ослаблення gyro ≥100 Hz',loss(model.gyroLoss)],['Ослаблення похідної ≥100 Hz',loss(model.dLoss)],
      ['Фаза gyro / D на пробі',number(r.gyroPhase)+'° / '+number(r.phase)+'°'],
      ['Затримка gyro / D',number(r.gyroDelay,2)+' / '+number(r.delay,2)+' мс']
    ]:[]);
    const data=raw?pts:[];
    const pair=(a,b)=>[[a,'Gyro',colors[0]],[b,'Gyro + D LPF',colors[2]]];
    frequencyChart('sim-noise',data,[['before','До',colors[0]],['after','Модель gyro',colors[1]]],{empty:'Потрібен сирий gyro'});
    frequencyChart('sim-derivative',data,[['dBefore','До',colors[0]],['dAfter','Модель D',colors[2]]],{empty:'Потрібен сирий gyro'});
    frequencyChart('sim-gain',pts,pair('gyro','combined'),{hlines:[-3]});
    frequencyChart('sim-phase',pts,pair('gyroPhase','phase'));
    frequencyChart('sim-delay',pts,pair('gyroDelay','delay'));
  }
  el('sim-view').oninput=e=>{
    const input=e.target;
    if (input.id.endsWith('-hz')) el(input.id.replace('-hz','-slider')).value=input.value;
    if (input.id.endsWith('-slider')) el(input.id.replace('-slider','-hz')).value=input.value;
    const center=el('sim-center').valueAsNumber;
    if (input.id==='sim-width' && input.valueAsNumber>0 && center>0) el('sim-q').value=number(center/input.valueAsNumber,4);
    if ((input.id==='sim-center'||input.id==='sim-q') && center>0 && el('sim-q').valueAsNumber>0) el('sim-width').value=number(center/el('sim-q').valueAsNumber,4);
    const session=sessions[sessionIndex];
    simulate(session,session.traces[axisIndex]);
  };
  el('sim-reset').onclick=()=>{
    const s=sessions[sessionIndex];
    simulate(s,s.traces[axisIndex],true);
  };
  return {overview,simulate,bode,timeline,paintRange,frequencyChart,legend,facts};
})();
