// Static digital sections. Each coefficient vector represents b0,b1,b2,a0,a1,a2.
const filterModel = (() => {
  const tau=2*Math.PI;
  function lowpass(type,hz,rate) {
    if (type==='off') return [];
    const w=tau*hz/rate;
    if (type==='biquad') {
      const c=Math.cos(w), a=Math.sin(w)/Math.SQRT2;
      return [[(1-c)/2,1-c,(1-c)/2,1+a,-2*c,1-a]];
    }
    const n=Number(type);
    // Prewarp the -3 dB frequency of a cascade of identical one-pole filters.
    const k=Math.tan(w/2)/Math.sqrt(2**(1/n)-1);
    return Array(n).fill([k,k,0,1+k,k-1,0]);
  }
  function chain(options,rate) {
    const sections=lowpass(options.gyroType,options.gyro,rate);
    if (options.notch) {
      const w=tau*options.center/rate, c=Math.cos(w);
      const alpha=Math.sin(w)/(2*options.q);
      sections.push([1,-2*c,1,1+alpha,-2*c,1-alpha]);
    }
    const split=sections.length;
    sections.push(...lowpass(options.dType,options.d,rate));
    return {sections,split};
  }
  function response(model,hz,rate) {
    const w=tau*hz/rate;
    const c=Math.cos(w),s=Math.sin(w),cc=Math.cos(2*w),ss=Math.sin(2*w);
    let gain=1, phase=0, delay=0, gyro=1, gyroPhase=0, gyroDelay=0;
    for (const [i,stage] of model.sections.entries()) {
      for (const offset of [0,3]) {
        const [a,b,d]=stage.slice(offset,offset+3);
        const x=a+b*c+d*cc, y=-b*s-d*ss;
        const power=x*x+y*y;
        const sign=offset===0?1:-1;
        gain*=power**sign;
        phase+=sign*Math.atan2(y,x)*180/Math.PI;
        // Group delay = -d arg(H) / d omega. Phase at a notch zero is undefined.
        delay-=sign*(x*(-b*c-2*d*cc)-y*(-b*s-2*d*ss))/power*1000/rate;
      }
      if (i+1===model.split) {
        gyro=gain; gyroPhase=phase; gyroDelay=delay;
      }
    }
    return {gyro,combined:gain,gyroPhase:gyro<1e-14?NaN:gyroPhase,
      phase:gain<1e-14?NaN:phase,gyroDelay:gyro<1e-14?NaN:gyroDelay,delay:gain<1e-14?NaN:delay};
  }
  function simulate(raw,options,rate) {
    const model=chain(options,rate);
    const points=[];
    let input=0,out=0,derivative=0,filteredD=0;
    const db=p=>10*Math.log10(Math.max(p,1e-12));
    const power=raw?.powerBins;
    const peak=power?Math.max(...power):0;
    const frequencies=raw?.frequencies || Array.from({length:1025},(_,i)=>i*rate/2048);
    for (let i=1;i<frequencies.length-1;i++) {
      const f=frequencies[i], r=response(model,f,rate);
      const point={frequency:f,gyro:db(r.gyro),combined:db(r.combined),phase:r.phase,gyroPhase:r.gyroPhase,delay:r.delay,gyroDelay:r.gyroDelay};
      if (peak>0) {
        point.before=db(power[i]/peak);
        point.after=db(power[i]/peak*r.gyro);
        const diff=4*Math.sin(Math.PI*f/rate)**2;
        point.dBefore=db(power[i]/peak*diff);
        point.dAfter=db(power[i]/peak*diff*r.combined);
        if (f>=100 && f<=1000) {
          input+=power[i]; out+=power[i]*r.gyro;
          derivative+=power[i]*diff; filteredD+=power[i]*diff*r.combined;
        }
      }
      points.push(point);
    }
    return {points,gyroLoss:input>0?-db(out/input):null,dLoss:derivative>0?-db(filteredD/derivative):null,
      probe:f=>response(model,f,rate)};
  }
  return {chain,response,simulate};
})();
