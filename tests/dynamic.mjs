// Run with node tests/dynamic.mjs (no bundler or package.json required).
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const source=await readFile(new URL('../dynamic.js',import.meta.url));
const {cutoff,replayAxis}=await import('data:text/javascript;base64,'+source.toString('base64'));

const rate=2000;
const index={'time (us)':0,'setpoint[3]':1,'gyroUnfilt[0]':2,'gyroADC[0]':3,'eRPM[0]':4};
const rows=Array.from({length:rate*3},(_,i)=>{
  const t=i/rate, signal=Math.sin(2*Math.PI*(150*t+25*t*t));
  return [500*i,1000*t/3,signal,signal/2,4.2*(150+50*t)];
});
function replay(config,data=rows) {
  const signals=[];
  const capture=(time,throttle,x,windows)=>{
    signals.push(x);
    return {powerBins:[0,1],rows:2,frequencies:[0,150]};
  };
  const result=replayAxis(data,index,0,{}, {channels:['eRPM[0]'],gas:'setpoint[3]',...config},rate,capture,()=>{});
  const energy=x=>x.slice(rate).reduce((s,v)=>s+v*v,0);
  return {...result,relative:energy(signals[2])/energy(signals[0])};
}
const gyro={type:'1',min:100,max:300,expo:5};
assert.equal(cutoff(gyro,0),100);
assert.equal(cutoff(gyro,1),300);
assert.equal(cutoff(gyro,.5),225);
assert.equal(cutoff({...gyro,expo:0},.5),206.25);
assert.equal(replay({}).relative,1);
const tracked=replay({notch:{min:100,max:450,count:1,q:500}});
assert.ok(tracked.relative<.1);
for(const [time,,,center] of tracked.tracks) {
  if(time>.3) assert.ok(Math.abs(center-(150+50*time))<6);
}
const rpm={min:100,harmonics:1,poles:14,weights:[100],lpf:150,fade:0,q:500};
assert.ok(replay({rpm}).relative<.01);
assert.equal(replay({rpm:{...rpm,weights:[0]}}).relative,1);
const gap=rows.map(([us,...rest],i)=>[us+(i>=rate?1000000:0),...rest]);
assert.equal(replay({gyro},gap).gaps,1);
assert.throws(()=>replay({},rows.slice(0,100)),/0,4/);
console.log('Dynamic replay checks passed');
