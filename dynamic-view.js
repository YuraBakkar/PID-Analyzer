const dynamicView=(()=>{
  const el=id=>document.getElementById('dyn-'+id);
  const run=el('run'),controls=el('controls'),status=el('status');
  const titles={gyro:'Gyro LPF1',d:'D-term LPF1',notch:'Dynamic Notch',rpm:'RPM Filter'};
  const palette=['#86b3ff','#efbb6b','#82d69d','#ee959b','#cb98ec','#65d3de','#d2df7d'];
  let session,worker,result,settings,available;
  function invalidate(message='') {
    worker?.terminate(); worker=null; result=null;
    run.textContent='Моделювати';
    status.textContent=message;
    el('stats').replaceChildren();
    el('charts').classList.add('hidden');
    if(currentView==='dyn-view') document.getElementById('export-report').disabled=true;
  }
  function clear() { invalidate(); session=null; }
  function group(key,active,enabled,fields) {
    const box=document.createElement('fieldset');
    box.innerHTML='<legend><label><input type="checkbox"> '+titles[key]+'</label></legend>';
    const toggle=box.querySelector('input');
    toggle.id='dyn-'+key; toggle.checked=enabled && active; toggle.disabled=!enabled;
    for(const [name,label,value,min,max,step=1] of fields) {
      const line=document.createElement('label');
      line.textContent=label;
      const input=document.createElement(name==='type'?'select':'input');
      if(name==='type') {
        for(const [key,text] of [['1','PT1'],['biquad','Biquad'],['2','PT2'],['3','PT3']]) input.add(new Option(text,key));
      } else Object.assign(input,{type:'number',min,max,step,required:true});
      input.name=name; input.value=value;
      line.append(input); box.append(line);
    }
    toggle.onchange=()=>box.querySelectorAll('[name]').forEach(input=>input.disabled=!toggle.checked);
    toggle.onchange();
    controls.append(box);
  }
  function sync(s,reset=false) {
    if(s===session && !reset) return;
    clear(); session=s;
    const m=s.metadata, src=m.replay;
    if(!src) return;
    const {rate,gas,channels}=src, limit=Math.floor(rate*.48);
    const missing=s.traces.some(tr=>tr.rawPrefix!=='gyroUnfilt'||tr.filteredPrefix!=='gyroADC');
    available=!missing && Number.isFinite(rate) && rate>=50;
    run.disabled=!available; el('reset').disabled=!available;
    controls.replaceChildren();
    el('source').textContent=missing?'Потрібні gyroUnfilt і gyroADC для всіх трьох осей. Увімкни запис обох каналів у Blackbox.':
      !available?'Замала частота запису.':
      'Запис '+rate.toFixed(0)+' Hz · межа '+limit+' Hz · '+(gas?'газ із '+gas:'без газу, LPF недоступні')+
      ' · '+(channels.length?'eRPM × '+channels.length+(m.motor_poles?'':' · перевір кількість полюсів'):'без eRPM, RPM недоступний')+
      '. Початкові значення з заголовка, відсутні параметри замінено прикладами. Частоти обмежено частотою запису.';
    if(!available) return;
    const hz=v=>Math.min(limit,Math.max(1,Math.round(v)));
    for(const [key,prefix,lo,hi] of [['gyro','gyro_lpf1',150,450],['d','dterm_lpf1',75,150]]) {
      const [min,max]=(m[prefix+'_dyn_hz']||'').split(',').map(Number);
      group(key,!m[prefix+'_dyn_hz']||min>0,!!gas,[
        ['type','Тип',['1','biquad','2','3'][m[prefix+'_type']]||'1'],
        ['min','Мін., Hz',hz(min||lo),1,limit],['max','Макс., Hz',hz(max||hi),1,limit],
        ['expo','Expo',Number(m[prefix+'_dyn_expo']??5),0,10]]);
    }
    group('notch',m.dyn_notch_count!=='0',true,[
      ['min','Мін., Hz',hz(Math.min(+m.dyn_notch_min_hz||100,limit-1)),1,limit],
      ['max','Макс., Hz',hz(+m.dyn_notch_max_hz||600),1,limit],
      ['count','Кількість',+m.dyn_notch_count||1,1,5],['q','Q × 100',+m.dyn_notch_q||500,1,10000]]);
    const weights=(m.rpm_filter_weights||'100,100,100').split(',').map(Number);
    group('rpm',m.rpm_filter_harmonics!=='0',channels.length>0,[
      ['poles','Полюси',+m.motor_poles||14,2,100,2],['harmonics','Гармоніки',+m.rpm_filter_harmonics||3,1,3],
      ['min','Мін., Hz',hz(+m.rpm_filter_min_hz||100),1,limit],['q','Q × 100',+m.rpm_filter_q||500,1,10000],
      ['fade','Fade, Hz',Number(m.rpm_filter_fade_range_hz??50),0,1000],
      ['lpf','RPM LPF, Hz',+m.rpm_filter_lpf_hz||150,1,2000],
      ...[0,1,2].map(i=>['w'+i,'Вага '+(i+1)+', %',weights[i]??100,0,100])]);
  }
  controls.oninput=()=>invalidate('Параметри змінено. Запусти моделювання.');
  el('reset').onclick=()=>sync(session,true);
  run.onclick=()=>{
    if(worker) return invalidate('Моделювання зупинено.');
    if(!available) return;
    const {rate,gas,channels}=session.metadata.replay;
    const config={gas,channels};
    for(const key of Object.keys(titles)) {
      if(!el(key).checked) continue;
      const fields=config[key]={};
      for(const input of el(key).closest('fieldset').querySelectorAll('[name]')) {
        if(!input.reportValidity()) return;
        fields[input.name]=input.name==='type'?input.value:input.valueAsNumber;
      }
      if(fields.min>fields.max || (key==='notch' && fields.min===fields.max)) {
        status.textContent=titles[key]+' · перевір межі частот.'; return;
      }
      if(key==='rpm') fields.weights=[fields.w0,fields.w1,fields.w2];
    }
    invalidate('Читання Blackbox…');
    settings=config;
    run.textContent='Зупинити';
    worker=new Worker('/decoder-worker.js?v='+APP_VERSION,{type:'module'});
    worker.onerror=e=>invalidate(e.message||'Не вдалося завантажити модуль моделювання.');
    worker.onmessage=({data})=>{
      if(data.type==='progress') status.textContent=Math.round(data.fraction*100)+'% · '+data.text;
      if(data.type==='error') invalidate(data.message);
      if(data.type==='done') {
        worker.terminate(); worker=null; result=data.axes;
        if(result.every(v=>v.empty)) return invalidate('Немає потужності сирого сигналу.');
        run.textContent='Моделювати';
        if(currentView==='dyn-view') renderCharts();
      }
    };
    worker.postMessage({file:(session.original||session).file,range:session.range,replay:{config,rate,entry:session.entry}});
  };
  function draw(axis) {
    if(!result) return;
    if(result[axis].empty) {
      status.textContent='На цій осі немає потужності сирого сигналу.';
      el('stats').replaceChildren();
      el('charts').classList.add('hidden');
      return;
    }
    const {maps,points,tracks,count,gaps,losses,rpmActive}=result[axis];
    const rate=session.metadata.replay.rate;
    status.textContent=count+' вікон · '+gaps+' пропусків · '+(rate>200?'100–'+Math.min(1000,rate/2).toFixed(0)+' Hz':'смуга ≥100 Hz недоступна')+
      (settings.rpm&&!rpmActive?' · немає дійсних обертів':'');
    el('charts').classList.remove('hidden');
    flightAnalysis.facts('dyn-stats',['Ослаблення в логу','Ослаблення моделі','Додатково до логу','Внесок D LPF'].map((label,i)=>
      [label,Number.isFinite(losses[i])?losses[i].toFixed(2)+' dB':'—']));
    flightAnalysis.frequencyChart('dyn-spectrum',points,[['raw','До',palette[0]],['current','Лог',palette[1]],['model','Модель',palette[2]]]);
    flightAnalysis.frequencyChart('dyn-derivative',points,[['preD','До D LPF',palette[0]],['postD','Після D LPF',palette[2]]]);
    const names=['Gyro LPF','D LPF',...Array.from({length:settings.notch?.count||0},(_,i)=>'Notch '+(i+1)),
      ...(settings.rpm?settings.channels:[])];
    const lines=names.map((label,i)=>({label,color:palette[i%palette.length],points:tracks.map(t=>[t[0],t[i+1]])}))
      .filter(line=>line.points.some(p=>Number.isFinite(p[1])));
    const canvas=el('tracks');
    drawChart(canvas,lines,{empty:'Немає активних частот',formatX:v=>v.toFixed(1)+'s',rightMargin:24});
    flightAnalysis.legend(canvas,lines);
    canvas.onpointermove=canvas.onpointerdown=e=>{
      const rect=canvas.getBoundingClientRect();
      const t=tracks[0][0]+(tracks.at(-1)[0]-tracks[0][0])*(e.clientX-rect.left-48)/(rect.width-72);
      const hit=tracks.reduce((a,b)=>Math.abs(b[0]-t)<Math.abs(a[0]-t)?b:a);
      canvas.parentElement.querySelector('.legend').textContent=[hit[0].toFixed(2)+' с',...names.map((name,i)=>
        Number.isFinite(hit[i+1])?name+' '+hit[i+1].toFixed(1)+' Hz':'').filter(Boolean)].join(' · ');
    };
    canvas.onpointerleave=()=>flightAnalysis.legend(canvas,lines);
    const bounds=[1,1+(Math.max(...maps.map(plot=>plot.max))||10)];
    ['raw','current','model'].forEach((key,i)=>{
      const canvas=el(key);
      canvas.parentElement.classList.toggle('hidden',!settings.gas);
      if(settings.gas) drawNoiseHeatmap(canvas,maps[i],bounds,'Немає сигналу');
    });
  }
  function notes() {
    const lines=[status.textContent,...Array.from(el('stats').children,node=>node.innerText.replace(/\n/g,' '))];
    for(const [key,title] of Object.entries(titles)) {
      const v=settings[key];
      if(v) lines.push(title+' · '+Object.entries(v).filter(([k])=>k!=='weights').map(([k,x])=>k+' '+x).join(' / '));
    }
    return lines;
  }
  return {clear,sync,draw,notes,ready:()=>!!result};
})();
