// Welch H1 estimate for the closed loop (rate command -> measured rate).
// Reuse the FFTs of the response windows, subtracting the transform of
// the windowed mean to remove constant offsets without changing the step fit.
export function frequencyEstimator(length, frameLength, dt, win, fft) {
  const step = 1/(dt*length);
  const size = length/2;
  const xx = new Float64Array(size), yy = new Float64Array(size);
  const re = new Float64Array(size), im = new Float64Array(size);
  const window = new Float64Array(length);
  window.set(win);
  const [wr,wi] = fft(window,new Float64Array(length));
  let next = 0, count = 0;
  function collect(start,xr,xi,yr,yi) {
    if (start < next || !wr[0]) return;
    const mx = xr[0]/wr[0], my = yr[0]/wr[0];
    if (!Number.isFinite(mx+my)) return;
    next = start + Math.floor(frameLength/2);
    count++;
    for (let i=1; i<size; i++) {
      const a=xr[i]-mx*wr[i], b=xi[i]-mx*wi[i];
      const c=yr[i]-my*wr[i], d=yi[i]-my*wi[i];
      xx[i]+=a*a+b*b;
      yy[i]+=c*c+d*d;
      re[i]+=a*c+b*d;
      im[i]+=a*d-b*c;
    }
  }
  function finish() {
    const points=[];
    if (count<5) return {count,points};
    const max=Math.max(...xx);
    if (!(max>0)) return {count,points};
    // Padded FFT bins are not independent. Keep ~1 Hz spacing.
    const hop=Math.max(1,Math.round(length/frameLength));
    let previous;
    for (let i=hop; i<size; i+=hop) {
      const frequency=i*step;
      const cross=Math.hypot(re[i],im[i]);
      if (xx[i] < max*1e-5 || !yy[i] || !cross) {
        points.push({frequency});
        previous=undefined;
        continue;
      }
      const coherence=Math.min(1,cross*cross/(xx[i]*yy[i]));
      const db=20*Math.log10(cross/xx[i]);
      let phase=Math.atan2(im[i],re[i])*180/Math.PI;
      if (previous!==undefined) phase+=360*Math.round((previous-phase)/360);
      previous=coherence>=0.7?phase:undefined;
      points.push({frequency,coherence,db,phase});
    }
    const pass=points.filter(p=>p.coherence>=0.7);
    const base=pass.filter(p=>p.frequency<=5).map(p=>p.db).sort((a,b)=>a-b);
    const reference=base.length>=3?base[Math.floor(base.length/2)]:null;
    let bandwidth=null, peak=null;
    if (reference!==null) {
      const last=points.findLastIndex ? points.findLastIndex(p=>p.frequency<=5 && p.coherence>=0.7)
        : points.indexOf(pass.filter(p=>p.frequency<=5).at(-1));
      for (let i=last+1;i<points.length-1;i++) {
        const a=points[i-1], b=points[i], c=points[i+1];
        if (!(b.coherence>=0.7)) break;
        const threshold=reference-3;
        if (a.db>threshold && b.db<=threshold && c.coherence>=0.7 && c.db<=threshold) {
          bandwidth=a.frequency+(b.frequency-a.frequency)*(a.db-threshold)/(a.db-b.db);
          break;
        }
      }
      for (let i=1;i<points.length-1;i++) {
        const a=points[i-1], b=points[i], c=points[i+1];
        if ([a,b,c].every(p=>p.coherence>=0.7) && b.db>reference+1 && b.db>a.db && b.db>=c.db &&
            (!peak || b.db>peak.db)) peak=b;
      }
    }
    return {count,points,reference,bandwidth,peak,usable:pass.length};
  }
  return {collect,finish};
}

// Crop on the decoded clock, before interpolation, spectra or PID statistics.
export function selectInterval(rows, index, range) {
  if (!range) return rows;
  const col=index['time (us)'], origin=rows[0]?.[col];
  const start=origin+range.start*1e6, end=origin+range.end*1e6;
  const subset=rows.filter(r=>r[col]>=start && r[col]<=end);
  if (subset.length<4) throw new Error('У вибраному проміжку замало даних. Розшир межі.');
  return subset;
}

export function cropDataFlash(decoded,range) {
  if (!range) return;
  const origin=decoded.rows[0][0];
  const rows=selectInterval(decoded.rows,decoded.index,range);
  const first=rows[0][0],last=rows.at(-1)[0];
  decoded.rows=rows;
  decoded.motorRows=decoded.motorRows.filter(r=>origin+r[0]>=first && origin+r[0]<=last);
  for (const row of decoded.motorRows) row[0]-=first-origin;
  for (const key of ['pre','after','signal']) {
    const stream=decoded.streams[key];
    if (!stream) continue;
    const a=stream[0].findIndex(t=>t>=first), b=stream[0].findIndex(t=>t>last);
    decoded.streams[key]=a<0 ? null : stream.map(v=>v.slice(a,b<0?undefined:b));
  }
}
