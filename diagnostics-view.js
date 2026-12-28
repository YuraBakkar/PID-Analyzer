// All controls operate on already analysed traces, without a new decode.
const diagnostics = (() => {
  const el = id => document.getElementById(id);
  const colors = ['#9eacbd','#6bd49a','#78b7ff','#d69afa','#efbf62','#ff8f82'];
  const num = (n, digits=1) => Number.isFinite(n) ? n.toFixed(digits) : '—';
  const confidence = {low:'Низька', medium:'Середня', high:'Вища'};
  const definitions = [
    ['delay','Затримка, мс',10],['rise','Наростання, мс',35],['overshoot','Переліт, %',15],
    ['undershoot','Провал, %',10],['settling','Стабілізація, мс',150]
  ];
  const limits = Object.fromEntries(definitions.map(([key,,v])=>[key,v]));
  el('diag-limits').innerHTML = definitions.map(([key,label,v])=>
    `<label>${label}<input type="number" data-limit="${key}" min="0.1" step="any" value="${v}"></label>`).join('') +
    '<button type="button">Скинути пороги</button>';
  el('diag-limits').onchange = e => {
    const input = e.target, key = input.dataset.limit;
    if (input.valueAsNumber >= 0.1) limits[key] = input.valueAsNumber;
    input.value = limits[key];
    renderCharts();
  };
  el('diag-limits').querySelector('button').onclick = () => {
    for (const [key,,v] of definitions) {
      limits[key] = v;
      el('diag-limits').querySelector('[data-limit="'+key+'"]').value = v;
    }
    renderCharts();
  };
  for (const id of ['mark-group','band-group']) el(id).onchange=()=>renderCharts();

  function quality(session,trace) {
    const d=trace.diagnosis, low=d.low;
    const target=trace.performanceData.source, ap=trace.ardu;
    const maxHz=Math.floor(trace.noiseGyro.frequencies.at(-1));
    const covered=d.bands.filter(b=>b.samples>0).length;
    const issues=[];
    const note=(title,text)=>issues.push(insightItem('caution',title,text));
    if (low.confidence==='low' && low.disagreement>0.35) note('Великий розкид','Окремі криві помітно відрізняються від узагальненої. Звір різні ділянки польоту.');
    if (!target) note('Немає команди',ap?'Запиши RATE або PIDR/PIDP/PIDY з Tar та Act.':
      trace.inav?'Увімкни запис axisRate.':'Увімкни запис setpoint у Blackbox.');
    if (target==='P') note('Оцінена команда','Для точнішого відгуку запиши setpoint. Динамічне підсилення змінює оцінку через P.');
    if (!trace.filteredPrefix) note('Немає gyro після фільтрів',ap?'Перевір запис RATE.':'Запиши gyroADC разом із командою.');
    if (d.irregular || d.gaps) note('Часові розриви',d.irregular?'Є повторні або зворотні часові мітки. Оцінку відгуку пропущено.':
      'Пропуски або паузи запису можуть спотворити частоту та відгук. Перевір швидкість носія і частоту запису.');
    if (trace.sampleRate<50) note('Низька частота','Для оцінки перехідної характеристики потрібен запис від 50 Hz.');
    else if (low.count<10 || low.independent<2) note('Мало незалежних даних','Повтори рухи по цій осі з паузами. Потрібно хоча б 10 вікон категорії 20–500°/с.');
    if (!trace.rawPrefix) note('Немає сирого gyro',ap?'Для оцінки фільтрації перевір GYR або ISBH/ISBD.':
      'Для оцінки фільтрації запиши '+(trace.inav?'gyroRaw':'gyroUnfilt')+' разом із gyroADC.');
    if (!trace.hasDTrace) note('Немає D-term',ap?'Перевір запис відповідного PID у LOG_BITMASK.':'Перевір запис axisD. Для осі з D = 0 канал може бути відсутній.');
    if (!d.hasThrottle) note('Немає газу',ap?'Запиши RATE.AOut або CTUN.ThO.':'Запиши rcCommand[3] або setpoint[3].');
    else if (covered<3) note('Вузьке покриття газу','Для порівняння потрібні маневри на кількох рівнях газу.');
    const facts=[
      ['Частота PID',num(trace.sampleRate,0)+' Hz'],['Крок часу',num(1000/trace.sampleRate,2)+' мс'],
      ['Межа gyro за частотою запису',maxHz+' Hz'],['Пропуски ≈',d.missing+' · '+num(d.loss,2)+'%'],
      ['Розриви / хибний час',d.gaps+' / '+d.irregular],['Джерело команди',target||'—'],
      ['Сирий gyro',trace.rawPrefix||'—'],['Газ · діапазони',d.hasThrottle?covered+' / 6':'—'],
      ['≤500 · без перекриття',low.count+' · '+low.independent],['>500 · без перекриття',d.high.count+' · '+d.high.independent],
      ['Розкид ≤500',Number.isFinite(low.disagreement)?num(100*low.disagreement)+'%':'—'],
      ['Довіра >500',confidence[d.high.confidence]||'—']
    ];
    el('quality-title').textContent='Якість логу · '+AXIS_LABELS[axisIndex]+' · довіра до відгуку ≤500 — '+
      (confidence[low.confidence]||'недостатньо даних')+' · '+(issues.length?'зауважень '+issues.length:'без зауважень');
    el('quality-facts').innerHTML=facts.map(([name,value])=>'<div>'+name+'<strong>'+escapeHtml(String(value))+'</strong></div>').join('');
    el('quality-advice').innerHTML=issues.join('');
  }

  function rating(info,key) {
    const n=info.metrics?.[key];
    if (!Number.isFinite(n) || info.confidence==='low') return 'dim';
    return n > limits[key]*1.5 ? 'bad' : n > limits[key] ? 'warn' : 'ok';
  }
  function diagnosis(session) {
    const traces=session.traces;
    function row(name,read) {
      return '<tr><th scope="row">'+name+'</th>'+traces.map((t,i)=>{
        const [text,style='']=read(t.diagnosis.low,t);
        return '<td class="'+style+(axisIndex===i?' chosen':'')+'">'+text+'</td>';
      }).join('')+'</tr>';
    }
    const header='<thead><tr><th>Метрика</th>'+AXIS_LABELS.map(label=>'<th>'+label+'</th>').join('')+'</tr></thead>';
    el('axis-diagnosis').innerHTML='<table>'+header+'<tbody>'+
      row('Довіра',info=>[confidence[info.confidence]||'—'])+
      definitions.map(([key,label])=>row(label,info=>[num(info.metrics?.[key]),rating(info,key)])).join('')+
      row('Коливання, Hz',info=>[num(info.metrics?.ringHz),info.metrics?.ringHz && info.confidence!=='low'?'warn':'dim'])+
      row('Амплітуда, %',info=>[num(info.metrics?.amplitude)])+
      row('D ≥100 Hz, % енергії',(_,t)=>[num(t.noiseD.highShare)])+
      row('Пік D-term, Hz',(_,t)=>[num(t.noiseD.analysis?.peaks[0]?.frequency),t.noiseD.analysis?.peaks.length?'warn':'dim'])+
      '</tbody></table>';
    el('diag-advice').innerHTML=traces.map((t,i)=>{
      const info=t.diagnosis.low, m=info.metrics;
      const advice=[];
      if (!m) advice.push(t.diagnosis.loss>10?'Понад 10% розрахункових пропусків. Повтори запис.':'Недостатньо даних для оцінки. Перевір якість логу для цієї осі.');
      else if (info.confidence==='low') advice.push('Низька довіра. Звір джерело команди, розкид та кількість вікон без перекриття перед змінами.');
      else {
        if (m.overshoot>limits.overshoot || m.undershoot>limits.undershoot || m.ringHz)
          advice.push('Перевір демпфування P/D та імпульси '+(t.feedforwardLabel||'FF')+' після зупинок.');
        if (m.delay>limits.delay || m.rise>limits.rise)
          advice.push('Звір затримку фільтрів і відставання gyro від команди на початку руху.');
        if (m.settling==null || m.settling>limits.settling)
          advice.push('Перевір пізній відгук та коливання. Зістав із виходами керування.');
        if (Math.abs(m.level-1)>0.2) advice.push('Пізній рівень '+num(m.level,2)+' відрізняється від команди 1. Перевір масштаб та точність відстеження.');
        if (t.noiseD.analysis?.peaks.length) advice.push('Є повторюваний пік D. Зістав зі спектром gyro перед зміною D.');
        if (!advice.length) advice.push('Виміряні значення в межах вибраних порогів. Звір відгук на різних рівнях газу.');
      }
      return insightItem(!m || info.confidence==='low'?'hint':definitions.some(([k])=>m[k]>limits[k])||m.ringHz?'caution':'info',
        AXIS_LABELS[i]+' · '+(confidence[info.confidence]||'—'),advice.join(' '));
    }).join('');
  }

  function markers(ctx,tr,X,Y,left,right,top,bottom) {
    const key=el('mark-group').value, legend=el('step-markers');
    legend.replaceChildren();
    if (key==='none') return;
    const info=tr.diagnosis[key], m=info.metrics;
    if (!m) {
      legend.textContent='Для цієї категорії бракує придатних даних · '+info.count+' вікон.';
      return;
    }
    const time=tr.responseTime, y=(key==='low'?tr.lowResponse:tr.highResponse).average;
    const label=(color,title,value)=>{
      const span=document.createElement('span'), b=document.createElement('b');
      b.style.color=color;
      b.textContent=title;
      span.append(b,value);
      legend.append(span);
    };
    ctx.save();
    ctx.beginPath(); ctx.rect(left,top,right-left,bottom-top); ctx.clip();
    const green='#88df9e';
    ctx.fillStyle='#6ada892a';
    ctx.fillRect(left,Y(m.level*1.05),right-left,Y(m.level*0.95)-Y(m.level*1.05));
    const line=(x1,y1,x2,y2,color)=>{
      ctx.strokeStyle=color; ctx.lineWidth=1;
      ctx.beginPath(); ctx.moveTo(x1,y1); ctx.lineTo(x2,y2); ctx.stroke();
    };
    ctx.setLineDash([4,4]);
    line(left,Y(1),right,Y(1),'#e0e9eab0');
    line(left,Y(m.level),right,Y(m.level),green);
    ctx.setLineDash([]);
    label(green,'±5% від',num(m.level,2)+' · '+confidence[info.confidence]+' довіра');
    const used=[];
    function point(index,color,name,value) {
      const x=X(time[index]), py=Y(y[index]);
      ctx.fillStyle=color;
      ctx.beginPath(); ctx.arc(x,py,3.5,0,2*Math.PI);ctx.fill();
      const tx=Math.min(right-11,Math.max(left+10,x+12));
      let ty=top+12;
      while (used.some(([a,b])=>Math.abs(a-tx)<21 && Math.abs(b-ty)<21)) ty+=22;
      if (ty>bottom-10) ty=bottom-10;
      used.push([tx,ty]);
      line(x,py,tx,ty,color+'99');
      ctx.beginPath();ctx.arc(tx,ty,9,0,2*Math.PI);ctx.fill();
      ctx.fillStyle='#101512';ctx.textAlign='center';ctx.font='bold 11px sans-serif';
      ctx.fillText(String(used.length),tx,ty+4);
      label(color,used.length+' · '+name,value);
    }
    if (m.delay!=null) point(m.first,'#78b7ff','10%',num(m.delay)+' мс');
    if (m.rise!=null) point(m.last,'#bba1ff','10–90%',num(m.rise)+' мс');
    point(m.peak,'#efbf62','Переліт',num(m.overshoot)+'%');
    if (m.undershoot>0) point(m.dip,'#ff9187','Провал',num(m.undershoot)+'%');
    if (m.settling!=null) point(Math.round(m.settling/1000/time[1]),green,'Стабілізація',num(m.settling)+' мс');
    else label(green,'Стабілізація','не підтверджено');
    if (m.cycles) {
      const [a,b,c]=m.cycles;
      const row=bottom-10;
      line(X(time[a]),row,X(time[c]),row,'#ffe19c');
      for (const k of [a,b,c]) line(X(time[k]),row-4,X(time[k]),row+4,'#ffe19c');
      label('#ffe19c','2 цикли',num(m.ringHz)+' Hz · ±'+num(m.amplitude)+'%');
    }
    ctx.restore();
  }

  function throttle(session,tr) {
    const key=el('band-group').value, d=tr.diagnosis;
    el('throttle-heading').textContent=AXIS_LABELS[axisIndex]+' · відгук за рівнем газу';
    const series=[], legend=[], reliable=[], notes=[];
    let peakLimit=0;
    const header=['Газ','Покриття','Вікна / без перекриття','Довіра','10%, мс','10–90%, мс','Переліт, %','Провал, %','Стаб., мс','Колив., Hz','Мотори ≥99%, %'];
    const rows=d.bands.map((band,i)=>{
      const item=band[key], m=item.metrics, name=band.from+'–'+band.to+'%';
      if (item.average) {
        series.push({color:colors[i],points:Array.from(item.average,(v,k)=>[tr.responseTime[k]*1000,v])});
        legend.push('<span><i class="line" style="background:'+colors[i]+'"></i>'+name+'</span>');
        if (item.confidence!=='low') reliable.push({...band,name,m});
      }
      peakLimit=Math.max(peakLimit,band.motorLimit||0);
      return '<tr><th scope="row" style="color:'+colors[i]+'">'+name+'</th><td>'+num(100*band.samples/session.rows)+'%</td><td>'+
        item.count+' / '+item.independent+'</td><td>'+(confidence[item.confidence]||'—')+'</td>'+
        definitions.map(([k])=>'<td class="'+rating(item,k)+'">'+num(m?.[k])+'</td>').join('')+
        '<td>'+num(m?.ringHz)+'</td><td>'+num(band.motorLimit)+'</td></tr>';
    });
    el('band-table').innerHTML=d.hasThrottle?'<table><thead><tr>'+header.map(label=>'<th>'+label+'</th>').join('')+
      '</tr></thead><tbody>'+rows.join('')+'</tbody></table>':'';
    if (!d.hasThrottle) notes.push(insightItem('caution','Газ не записано','Відкрий «Якість логу», щоб перевірити потрібні канали.'));
    else if (reliable.length<2) notes.push(insightItem('hint','Порівняння обмежене','Потрібні два діапазони щонайменше із середньою довірою. Повтори схожі маневри на різних рівнях газу.'));
    else {
      const first=reliable[0], last=reliable.at(-1);
      const diff=last.m.overshoot-first.m.overshoot;
      const tpa=tr.ardu?'Перевір запас керування та роботу регулятора на високому газі.':
        'Звір із TPA'+(tr.tpaPercent>0?' біля '+num(tr.tpaPercent,0)+'%':'')+' та запасом керування.';
      notes.push(insightItem(diff>5?'caution':'info',first.name+' → '+last.name,
        'Зміна перельоту '+(diff>0?'+':'')+num(diff)+' в. п. '+(diff>5?tpa:'Порівнюй за однакових маневрів та навантаження.')));
      const ringing=reliable.filter(b=>b.m.ringHz);
      if (ringing.length) notes.push(insightItem('caution','Коливання відгуку',ringing.map(b=>b.name+' · '+num(b.m.ringHz)+' Hz').join(', ')+'. Звір внески P, D та команди моторів.'));
    }
    if (peakLimit>0) notes.push(insightItem('info','Запас керування','Найбільша частка команд біля межі — '+num(peakLimit)+'% у діапазоні газу '+d.bands.filter(b=>b.motorLimit===peakLimit).map(b=>b.from+'–'+b.to+'%').join(', ')+'. Це індикатор можливого обмеження.'));
    el('band-advice').innerHTML=notes.join('');
    el('band-key').innerHTML=legend.join('');
    drawChart(el('band-chart'),series,{xDomain:[0,500],hlines:[1],formatX:x=>Math.round(x)+' мс',formatY:y=>num(y,2),
      rightMargin:25,empty:d.hasThrottle?'Недостатньо вікон для кривих':'Немає каналу газу'});
  }
  return {quality,diagnosis,markers,throttle,limits};
})();
