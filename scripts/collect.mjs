import {initializeApp,cert} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';
import {gzipSync,gunzipSync} from 'node:zlib';
import {active,rank} from '../src/collections.mjs';
import {listSerials,firstReceiver,delay} from '../src/objekt-api.mjs';

const at = t => Date.parse('2026-12-18T'+t+':00+09:00');
const closes = new Map(['서연','채연','유연','연지','하연','지연'].map(
  (m,i)=>[m,at(['10:00','10:15','10:30','10:45','11:00','11:15'][i])]));
const warm=at('08:15'), peak=at('09:00'), finish=at('11:45');
const start=Date.now(), deadline=start+310*60000;
const fast=t=>t>=peak && t<finish;
if(start>=at('12:15') && process.env.GITHUB_EVENT_NAME==='schedule'){
  console.log('DD automatic collection ended. Manual sync is still available.');
  process.exit(0);
}
initializeApp({credential:cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON))});
const db=getFirestore(), ref=db.collection('dd311_313_v1'), status=db.doc('public/status');
const scheduled=process.env.GITHUB_EVENT_NAME==='schedule';
const old=(await status.get()).data()?.dd311;
if(start<warm && scheduled && old && !old.running && start-old.updated<12*60000){
  console.log('Recent external sync. Skipping duplicate scheduled scan.');
  process.exit(0);
}
const slots=active(start).map(c=>({...c,seen:new Set(),todo:[],head:0,issue:'목록 대기',due:0,busy:false}));
const bySlug=new Map(slots.map(s=>[s.slug,s]));
const records=new Map(), key=(s,n)=>s.slug+'#'+n;
for(const doc of (await ref.get()).docs){
  for(const r of JSON.parse(gunzipSync(doc.data().data).toString())){
    const s=bySlug.get(r.slug);
    if(s){records.set(key(s,r.serial),r); s.seen.add(r.serial);}
  }
}

// Keep appending to a private block for this run, up to 400 receipts.
// A single atomic commit always covers both receipts and their public ranking.
let block=ref.doc(), saved=[], fresh=[], lastWrite=0, signature='';
let catalogStart=start;
async function publish(running,force=false){
  const collections=slots.map(s=>({
    member:s.member,number:s.number,total:s.seen.size,issue:s.issue,
    left:s.seen.size-s.done
  }));
  const sig=JSON.stringify(collections);
  if(!force && !fresh.length && sig===signature)return;
  const batch=db.batch(), count=fresh.length;
  if(count){
    saved=saved.concat(fresh.splice(0,count));
    while(saved.length>=400){
      batch.set(block,{data:gzipSync(JSON.stringify(saved.splice(0,400)))});
      block=ref.doc();
    }
    if(saved.length)batch.set(block,{data:gzipSync(JSON.stringify(saved))});
  }
  const dd311={...rank(records.values()),collections,count:records.size,
    running,start:catalogStart,updated:Date.now()};
  batch.set(status,{dd311},{mergeFields:['dd311']});
  await batch.commit();
  signature=sig;lastWrite=Date.now();
  console.log(new Date(Date.now()).toISOString(),'saved',dd311.count,'new',count,'left',collections.reduce((n,c)=>n+c.left,0));
}
for(const s of slots)s.done=s.seen.size;
let gap=125, pause=0, next=0, cursor=0, successes=0;
const inflight=new Set(), retries=[];
function launch(fn){
  next=Date.now()+Math.max(fast(Date.now())?125:200,gap);
  const p=fn().catch(e=>console.warn(e.message)).finally(()=>inflight.delete(p));
  inflight.add(p);
}
function failure(e){
  if(e.status===429 || e.status>=500){
    gap=Math.min(3000,gap*2); successes=0;
    pause=Math.max(pause,Date.now()+15000);
  }
  console.warn(String(e.message).slice(0,160));
}
function success(){
  if(++successes>=60){gap=Math.max(125,Math.ceil(gap*.8));successes=0;}
}
async function scan(s){
  s.busy=true;
  try{
    const nums=await listSerials(s.slug);
    s.issue=nums.length?'':'목록 대기';
    for(const n of nums){
      if(s.seen.has(n))continue;
      s.seen.add(n); s.todo.push(n);
    }
    success();
  }catch(e){s.issue='목록 조회 실패';failure(e);}
  finally{s.busy=false;}
}
async function receive(s,n,attempt=0){
  try{
    const owner=await firstReceiver(s.slug,n);
    if(!owner?.wallet)throw Error(s.slug+' #'+n+' transfer pending');
    if(records.has(key(s,n)))return;
    const r={slug:s.slug,serial:n,wallet:owner.wallet.toLowerCase(),nickname:owner.nickname||''};
    records.set(key(s,n),r);fresh.push(r);s.done++;success();
  }catch(e){
    failure(e);
    if(attempt<2)retries.push({s,n,attempt:attempt+1,due:Date.now()+10000*(attempt+1)});
  }
}
let nextRound=0, finalRound=false, lastCheck=0;
while(Date.now()<deadline){
  const now=Date.now(), live=fast(now), hold=now>=warm&&now<finish;
  if(now>=nextRound && !slots.some(s=>s.busy||s.queued)){
    catalogStart=now;
    for(const s of slots){
      // Continue checking closed members for late indexing.
      if(!live || now>=s.due || now<closes.get(s.member)+15*60000){
        s.queued=true;
        s.due=now+120000;
      }
    }
    nextRound=live?Math.min(now+30000,finish):
      hold?Math.min(now+900000,peak):now+900000;
    if(now>=finish)finalRound=true;
    lastCheck=now;
    console.log('Catalog',new Date(now).toISOString(),live?'FAST':'NORMAL');
  }
  const catalog=slots.find(s=>s.queued);
  const work=slots.some(s=>s.head<s.todo.length);
  const idle=!catalog&&!work&&!inflight.size&&!retries.length;
  if(idle&&!hold){
    if(start<finish&&now>=finish&&!finalRound){nextRound=0;continue;}
    if(now-lastCheck>60000&&!finalRound&&now<finish){nextRound=0;finalRound=true;continue;}
    break;
  }
  if(now-lastWrite>=(live?10000:15000) && (fresh.length||(!catalog&&!slots.some(s=>s.busy)))){
    await publish(true,now-lastWrite>=300000);
  }
  if(now>=Math.max(pause,next)&&inflight.size<15){
    if(catalog){
      catalog.queued=false;launch(()=>scan(catalog));continue;
    }
    const i=retries.findIndex(r=>r.due<=now);
    if(i>=0){
      const {s,n,attempt}=retries.splice(i,1)[0];
      launch(()=>receive(s,n,attempt));continue;
    }
    if(work){
      let s;
      do{s=slots[cursor++%slots.length];}while(s.head>=s.todo.length);
      const n=s.todo[s.head++];
      launch(()=>receive(s,n));continue;
    }
  }
  const wait=Math.max(next,pause)-Date.now();
  await delay(idle?Math.max(1,Math.min(1000,nextRound-Date.now())):wait>0?Math.min(50,wait):25);
}
await Promise.all(inflight);
await publish(false,true);
if(slots.some(s=>s.issue||s.done<s.seen.size))process.exitCode=1;
