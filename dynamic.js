// Betaflight 4.5 inspired replay at the logged cadence. Each invocation
// starts a fresh filter chain, including after missing Blackbox frames.
const tau = 2 * Math.PI;
const clamp = (v,min,max) => Math.max(min,Math.min(max,v));

export function cutoff({min,max,expo},gas) {
  return expo ? min+(max-min)*(gas+gas*(1-gas)*expo/10)
    : Math.max(min,1.5*gas*(1-gas*gas/3)*max);
}

// Direct form I keeps input and output history valid across retuning.
function biquad(rate,initial) {
  let x1=initial,x2=initial,y1=initial,y2=initial;
  return (x,hz,q,notch=true,weight=1)=>{
    if(!weight) { x2=y2=x1; x1=y1=x; return x; }
    const angle=tau*hz/rate, c=Math.cos(angle), a=Math.sin(angle)/(2*q);
    const numerator=notch ? x-2*c*x1+x2 : (1-c)*0.5*(x+2*x1+x2);
    const y=(numerator+2*c*y1-(1-a)*y2)/(1+a);
    x2=x1; x1=x; y2=y1; y1=y;
    return x+weight*(y-x);
  };
}

function lowpass(rate,initial,type) {
  if (type==='biquad') {
    const apply=biquad(rate,initial);
    return (x,hz)=>apply(x,hz,Math.SQRT1_2,false);
  }
  const stages=new Float64Array(Number(type)).fill(initial);
  const correction=1/Math.sqrt(2**(1/stages.length)-1);
  return (x,hz)=>{
    const k=tau*hz*correction/rate, gain=k/(1+k);
    for(let i=0;i<stages.length;i++) x=stages[i]+=gain*(x-stages[i]);
    return x;
  };
}

// A causal Hann DFT every ~6 ms replaces the FC's scheduled sliding DFT.
// Average before decimation, rank isolated peaks and refine their centers.
function tracker(rate,cfg,initial) {
  const size=72, div=Math.max(1,Math.floor(rate/(2*cfg.max)));
  const step=rate/(div*size), hop=Math.max(1,Math.round(rate/div*.006));
  const ring=new Float64Array(size), power=new Float64Array(size/2+1);
  const kernels=Array.from(power,(_,k)=>Array.from({length:size},(_,i)=>{
    const w=0.5-0.5*Math.cos(tau*i/size), angle=tau*i*k/size;
    return [w*Math.cos(angle),w*Math.sin(angle)];
  }));
  const filters=Array.from({length:cfg.count},()=>biquad(rate,initial));
  const centers=filters.map(()=>NaN),misses=filters.map(()=>0);
  let sum=0,n=0,frames=0;
  function update() {
    let mean=0;
    for(const x of ring) mean+=x/size;
    for(let k=0;k<power.length;k++) {
      let re=0,im=0;
      for(let j=0;j<size;j++) {
        const x=ring[(frames+j)%size]-mean;
        re+=x*kernels[k][j][0]; im+=x*kernels[k][j][1];
      }
      power[k]=re*re+im*im;
    }
    const peaks=[],band=[];
    for(let k=Math.max(1,Math.round(cfg.min/step));k<=Math.min(size/2-1,Math.round(cfg.max/step));k++) {
      const p=power[k],l=power[k-1],r=power[k+1];
      band.push(p);
      if(p>l && p>=r) peaks.push({p,hz:clamp(step*(k+.5*(l-r)/(l+r-2*p)),cfg.min,cfg.max)});
    }
    const floor=band.sort((a,b)=>a-b)[Math.floor(band.length/2)]||0;
    const found=peaks.filter(v=>v.p>Math.max(1e-9,band.length>=5?2*floor:0))
      .sort((a,b)=>b.p-a.p).slice(0,cfg.count).sort((a,b)=>a.hz-b.hz);
    // Keep nearby tracks paired even if the relative peak strengths swap.
    const free=new Set(centers.keys());
    for(const {p,hz} of found) {
      const distance=i=>Number.isFinite(centers[i])?Math.abs(centers[i]-hz):3*step;
      const i=[...free].reduce((a,b)=>distance(a)<=distance(b)?a:b);
      free.delete(i);
      misses[i]=0;
      const k=tau*4*clamp(p/(floor+1e-9),1,10)*hop*div/rate;
      centers[i]=Number.isFinite(centers[i]) ? centers[i]+(hz-centers[i])*k/(1+k) : hz;
    }
    for(const i of free) if(++misses[i]*hop*div>rate*.1) centers[i]=NaN;
  }
  return {centers,apply(x) {
    sum+=x;
    if(++n===div) {
      ring[frames++%size]=sum/div; sum=n=0;
      if(frames>=size && (frames-size)%hop===0) update();
    }
    for(let i=0;i<centers.length;i++) {
      if(Number.isFinite(centers[i])) x=filters[i](x,centers[i],cfg.q/100);
      else filters[i](x,0,1,false,0);
    }
    return x;
  }};
}

function motorBank(rate,cfg,initial,channels) {
  const filters=channels.map(()=>Array.from({length:cfg.harmonics},()=>biquad(rate,initial)));
  const hz=channels.map(()=>NaN), k=tau*cfg.lpf/rate;
  return {hz,apply(x,row) {
    for(let m=0;m<channels.length;m++) {
      // Blackbox stores electrical RPM in hundreds. One pole pair per two poles.
      const target=row[channels[m]]*100/(30*cfg.poles);
      if(!(target>0) || !Number.isFinite(target)) {
        hz[m]=NaN;
        for(const filter of filters[m]) filter(x,0,1,true,0);
        continue;
      }
      hz[m]=Number.isFinite(hz[m]) ? hz[m]+k/(1+k)*(target-hz[m]) : target;
      for(let h=0;h<cfg.harmonics;h++) {
        const center=hz[m]*(h+1);
        if(center<cfg.min || center>rate*.48) {
          filters[m][h](x,0,1,true,0);
          continue;
        }
        const weight=cfg.weights[h]/100*(cfg.fade?Math.min(1,(center-cfg.min)/cfg.fade):1);
        x=filters[m][h](x,center,cfg.q/100, true,weight);
      }
    }
    return x;
  }};
}

export function replayAxis(rows,index,axis,meta,config,rate,spectrum,progress) {
  const {gyro,d,notch,rpm}=config, size=rows.length;
  const raw=index['gyroUnfilt['+axis+']'], recorded=index['gyroADC['+axis+']'];
  const mixer=config.gas==='setpoint[3]'?index['setpoint[3]']:undefined, rc=index['rcCommand[3]'], time=index['time (us)'];
  const scale=meta.highResolution==='1'?10:1;
  const channels=config.channels.map(name=>index[name]);
  const signals=Array.from({length:4},()=>new Float64Array(size));
  const gas=new Float64Array(size), tracks=[],windows=[];
  const length=Math.round(rate*.3), stride=Math.ceil(size/1500);
  let chain, next, gaps=0, rpmActive=false;
  for(let i=0;i<size;i++) {
    const row=rows[i], input=row[raw]/scale;
    const t=mixer!==undefined?row[mixer]/1000:(row[rc]/scale-1000)/1000;
    gas[i]=config.gas?clamp(t,0,1)*100:0;
    if(!Number.isFinite(input+row[recorded]+row[time]) || (config.gas && !Number.isFinite(t))) {
      chain=null;
      continue;
    }
    const delta=i?(row[time]-rows[i-1][time])*rate/1e6:0;
    if(!chain || delta>1.6 || delta<=0) {
      if(i) { gaps++; tracks.push([(row[time]-rows[0][time])/1e6]); }
      chain={gyro:gyro && lowpass(rate,input,gyro.type), d:d && lowpass(rate,input,d.type),
        notch:notch && tracker(rate,notch,input), rpm:rpm && motorBank(rate,rpm,input,channels)};
      next=i+Math.ceil(.1*rate);
    }
    const gHz=gyro?cutoff(gyro,gas[i]/100):NaN, dHz=d?cutoff(d,gas[i]/100):NaN;
    let x=input;
    if(rpm) {
      x=chain.rpm.apply(x,row);
      if(!rpmActive) rpmActive=chain.rpm.hz.some(v=>Number.isFinite(v));
    }
    if(gyro) x=chain.gyro(x,gHz);
    if(notch) x=chain.notch.apply(x);
    signals[0][i]=input; signals[1][i]=row[recorded]/scale; signals[2][i]=x;
    signals[3][i]=d?chain.d(x,dHz):x;
    if(!Number.isFinite(signals[3][i])) throw new Error('Модель нестійка. Перевір частоти та Q.');
    if(i%stride===0) {
      tracks.push([(row[time]-rows[0][time])/1e6,gHz,dHz,...(chain.notch?.centers||[]),...(chain.rpm?.hz||[])]);
      progress(.25*i/size);
    }
    if(i+1===next+length) { windows.push({start:next}); next+=Math.floor(length/2); }
  }
  if(!windows.length) throw new Error('Потрібно хоча б 0,4 с неперервних даних gyro.');
  const plots=signals.map((data,i)=>spectrum([0,1/rate],gas,data,windows,length,
    f=>progress(.25+.75*(i+f)/signals.length),0));
  const [before,current,model,branch]=plots;
  const peak=before.powerBins.reduce((a,b)=>Math.max(a,b),0);
  if(!peak) return {empty:true};
  const db=x=>10*Math.log10(Math.max(x,1e-14));
  const sums=[0,0,0,0,0],points=[];
  for(let j=1;j<before.rows;j++) {
    const frequency=before.frequencies[j], diff=(2*Math.sin(Math.PI*frequency/rate))**2;
    const a=before.powerBins[j], b=current.powerBins[j], c=model.powerBins[j], e=branch.powerBins[j];
    if(frequency>=100 && frequency<=1000) {
      sums[0]+=a; sums[1]+=b; sums[2]+=c; sums[3]+=c*diff; sums[4]+=e*diff;
    }
    points.push({frequency,raw:db(a/peak),current:db(b/peak),model:db(c/peak),
      preD:db(c*diff/peak),postD:db(e*diff/peak)});
  }
  const loss=(a,b)=>rate>200 && a>0 && b>0?db(a/b):null;
  const maps=plots.slice(0,3).map(({rows,columns,frequencies,step,smooth,histSum,max})=>
    ({rows,columns,frequencies,step,smooth,histSum,max}));
  return {tracks,points,maps,gaps,rpmActive,count:windows.length,
    losses:[loss(sums[0],sums[1]),loss(sums[0],sums[2]),loss(sums[1],sums[2]),loss(sums[3],sums[4])]};
}
