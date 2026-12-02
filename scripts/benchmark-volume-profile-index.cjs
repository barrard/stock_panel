#!/usr/bin/env node
// Offline Phase 2 benchmark. No network, database writes, server, or browser is needed.
// node --expose-gc scripts/benchmark-volume-profile-index.cjs > docs/volume-profile/index-benchmark.json
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const babel = require('@babel/core');
const directory = path.resolve(__dirname, '../src/components/charts/volumeProfile');
// Transpile only these pure repo modules; do not load the application or CRA preset.
const originalLoader = require.extensions['.js'];
require.extensions['.js'] = (module, filename) => {
    if (!filename.startsWith(directory + path.sep)) return originalLoader(module, filename);
    const code = babel.transformSync(fs.readFileSync(filename, 'utf8'), { filename, babelrc: false, configFile: false,
        plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')] }).code;
    module._compile(code, filename);
};
const Store = require(path.join(directory, 'VolumeProfileStore')).default;
const { decodeVolume } = require(path.join(directory, 'normalizeMinuteProfile'));
const M = 60000, DAY = 86400000;
const fixtures = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.resolve(__dirname, '../docs/volume-profile/source-fixtures.json.gz'))));
const grids = { ES: { numerator: 1, denominator: 4 }, CL: { numerator: 1, denominator: 100 }, ZN: { numerator: 1, denominator: 64 } };
const ms = n => Math.round(n * 1000) / 1000;
const stats = a => { const v=[...a].sort((a,b)=>a-b);return {samples:v.length,p50Ms:ms(v[Math.ceil(v.length*.5)-1]),p95Ms:ms(v[Math.ceil(v.length*.95)-1]),maxMs:ms(v[v.length-1])}; };
function batch(d, offset=0, suffix='') {
    return { cacheKey:d.cacheKey+suffix,startMs:d.startIndex+offset,endMs:d.finishIndex+offset,
        minutes:d.data.filter(m=>m.datetime*1000-M>=d.startIndex && m.datetime*1000<=d.finishIndex)
            .map(m=>({...m,datetime:m.datetime*1000+offset,minuteStartMs:m.datetime*1000-M+offset,minuteEndMs:m.datetime*1000+offset})) };
}
function reference(minutes, options, grid) {
    return options.ranges.map(([low,high])=>{
        let bid=0,ask=0,unclassified=0;
        for(const m of minutes) if(m.minuteStartMs>=options.startMs && m.minuteStartMs<options.endMs) {
            for(let i=0;i<m.profilePrice.length;i++) {
                const tick=Math.round(m.profilePrice[i]*grid.denominator/grid.numerator);
                if(tick>=low && tick<high) {bid+=m.profileBidVolume[i];ask+=m.profileAskVolume[i];unclassified+=m.profileNoAggressorVolume[i];}
            }
        }
        return {bid,ask,unclassified,total:bid+ask+unclassified,delta:ask-bid};
    });
}
const cases = Object.keys(grids).map(symbol=>{
    const docs=fixtures.profiles.filter(d=>d.symbol===symbol);
    return { label:`captured-${symbol}`,symbol,exchange:docs[0].exchange,batches:docs.map(d=>batch(d)),synthetic:false };
});
const es=fixtures.profiles.filter(d=>d.symbol==='ES');
const rth=es.filter(d=>d.session==='RTH').sort((a,b)=>b.startIndex-a.startIndex)[0];
const ovn=es.find(d=>d.finishIndex===rth.startIndex);
assert(ovn,'Need neighboring ES OVN/RTH fixtures for synthetic capacity replay.');
const replay=[];
for(let offset=0;offset<14;offset++) {
    const weekday=new Date(rth.startIndex-offset*DAY).getUTCDay();
    if(weekday===0||weekday===6) continue;
    for(const d of [ovn,rth]) replay.push(batch(d,-offset*DAY,`-synthetic-${offset}`));
}
cases.push({label:'synthetic-ES-14-calendar-days',symbol:'ES',exchange:'CME',batches:replay,synthetic:true});
const results=[];
for(const c of cases) for(const blockMinutes of [16,32,64]) {
    const series={kind:'root',symbol:c.symbol,exchange:c.exchange,contract:null},tickSize=grids[c.symbol];
    // Keep the same raw source objects alive before/after so their cost is not attributed to the index.
    if(global.gc) global.gc();
    const before=process.memoryUsage();
    const t=performance.now(),store=new Store({series,tickSize,blockMinutes});
    store.setBatches(c.batches);
    const buildMs=performance.now()-t;
    if(global.gc) global.gc();
    const after=process.memoryUsage();
    const all=c.batches.flatMap(b=>b.minutes),last=Math.max(...c.batches.map(b=>b.endMs));
    const first=Math.max(Math.min(...c.batches.map(b=>b.startMs)),last-14*DAY);
    let low=Infinity,high=-Infinity;
    for(const p of store.index.minutes.values()) for(const tick of p.tickIndexes) {low=Math.min(low,tick);high=Math.max(high,tick);}
    const count=Math.min(100,high-low+1),ranges=Array.from({length:count},(_,i)=>[
        low+Math.floor((high-low+1)*i/count),low+Math.floor((high-low+1)*(i+1)/count)]);
    const base={startMs:first,endMs:last,ranges};
    // Deduplicate raw reference just as source ownership requires, independently of the index.
    const unique=[...new Map(all.map(m=>[m.minuteStartMs,m])).values()];
    assert.deepEqual(store.query(base).values,reference(unique,base,tickSize));
    const panTimes=[],priceTimes=[],cachedTimes=[],rawTimes=[];
    // Vary time bounds on every query so result-cache hits cannot disguise aggregation cost.
    const duration=Math.min(last-first,7*DAY);
    for(let i=0;i<200;i++) {
        const endMs=last-(i+1)*M,startMs=Math.max(first,endMs-duration);
        const options={startMs,endMs,ranges};
        const t=performance.now();const answer=store.query(options);panTimes.push(performance.now()-t);
        if(i<5) {
            const rt=performance.now(),expected=reference(unique,options,tickSize);
            rawTimes.push(performance.now()-rt);assert.deepEqual(answer.values,expected);
        }
    }
    // Fixed time interval, changing price boundaries: reuse the selected block/edge-minute plan.
    for(let i=0;i<200;i++) {
        const options={...base,ranges:ranges.map(([a,b])=>[a+i+1,b+i+1])};
        const t=performance.now();store.query(options);priceTimes.push(performance.now()-t);
    }
    store.query(base);
    for(let i=0;i<1000;i++) {const t=performance.now();store.query(base);cachedTimes.push(performance.now()-t);}
    const window=store.createWindow(),windowPanTimes=[],windowPriceTimes=[];
    const initialWindow={startMs:Math.max(first,last-7*DAY),endMs:last};
    const windowStart=performance.now();window.setRange(initialWindow.startMs,initialWindow.endMs);
    const windowBuildMs=performance.now()-windowStart;
    for(let i=0;i<200;i++) {
        const endMs=last-(i+1)*M,startMs=Math.max(first,endMs-Math.min(last-first,7*DAY));
        const t=performance.now();window.setRange(startMs,endMs);const answer=window.query({ranges});windowPanTimes.push(performance.now()-t);
        if(i<5) assert.deepEqual(answer.values,reference(unique,{startMs,endMs,ranges},tickSize));
    }
    const windowStats=window.stats();
    for(let i=0;i<200;i++) {
        const nextRanges=ranges.map(([a,b])=>[a+i+1,b+i+1]);
        const t=performance.now();window.query({ranges:nextRanges});windowPriceTimes.push(performance.now()-t);
    }
    assert.deepEqual(window.stats(),windowStats,'Price-only queries must never rebuild the window.');
    const inside=m=>m.minuteStartMs>=window.range[0] && m.minuteEndMs<=window.range[1];
    const target=c.batches.find(b=>b.minutes.some(inside)),original=target.minutes.find(inside);
    const corrected={...original,profileBidVolume:[...original.profileBidVolume],volume:decodeVolume(original.volume)+1,
        bidVolume:decodeVolume(original.bidVolume)+1};corrected.profileBidVolume[0]++;
    const correctionUpdates=window.stats().correctionUpdates;
    const blockBuilds=store.stats().blockBuilds,t2=performance.now();
    store.replaceMinute(target.cacheKey,corrected);
    const correctionMs=performance.now()-t2;
    assert.equal(store.stats().blockBuilds-blockBuilds,1,'A correction must rebuild one block.');
    assert.equal(window.stats().correctionUpdates,correctionUpdates+1,'Visible correction must update its accumulator.');
    assert.deepEqual(window.query({ranges}).values,reference(unique.map(m=>m.minuteStartMs===original.minuteStartMs?corrected:m),
        {startMs:window.range[0],endMs:window.range[1],ranges},tickSize));
    const result={label:c.label,synthetic:c.synthetic,symbol:c.symbol,blockMinutes,batches:c.batches.length,
        buildMs:ms(buildMs),memory:{heapDeltaBytes:after.heapUsed-before.heapUsed,observedProcessArrayBuffersDeltaBytes:after.arrayBuffers-before.arrayBuffers,
            ...store.stats()},panQueries:stats(panTimes),priceOnlyQueries:stats(priceTimes),cachedQueries:stats(cachedTimes),
        rawReferenceQueries:stats(rawTimes),correctionMs:ms(correctionMs),correctionBlocksRebuilt:store.stats().blockBuilds-blockBuilds,
        visibleWindow:{initialBuildMs:ms(windowBuildMs),smallPanAndQuery:stats(windowPanTimes),priceOnlyQuery:stats(windowPriceTimes),...window.stats()},
        queriedRanges:count,queryWindow:{startMs:first,endMs:last}};
    results.push(result);
    console.error(`${c.label} / ${blockMinutes}: build ${result.buildMs} ms, pan p95 ${result.panQueries.p95Ms} ms, buffers ${(result.memory.typedArrayBytes/1048576).toFixed(2)} MiB, window pan p95 ${result.visibleWindow.smallPanAndQuery.p95Ms} ms`);
    store.dispose();
}
console.log(JSON.stringify({schemaVersion:1,capturedAt:new Date().toISOString(),node:process.version,platform:process.platform,
    gcExposed:!!global.gc,fixtureCapturedAt:fixtures.capturedAt,
    scope:'Offline Node/V8 benchmark of actual client modules. Captured cases are sparse across dates, not continuous history. Synthetic ES replays captured OVN/RTH distributions over ten weekdays in fourteen calendar days; it is a capacity experiment, not new market history. No browser/render/network timings. Build is one sample per configuration; query distributions have warm-up/JIT effects. Process heap/array-buffer deltas are noisy and can include GC of earlier configurations (even a negative array-buffer delta); exact retained typed-array byte counts exclude raw transport arrays, JS objects/Maps, query outputs and cache bookkeeping.',results},null,2));
