const CACHE='moa-booking-v22-resilience';
const SHELL=['./','./index.html','./config.js','./manifest.json','./assets/moa-staycation-logo-192.png','./assets/moa-staycation-logo-512.png','./assets/moa-staycation-maskable-192.png','./assets/moa-staycation-maskable-512.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>(k.startsWith('harborlight-booking-')||k.startsWith('moa-booking-'))&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(u.hostname==='hotel.mdmsportal.uk'||u.pathname.startsWith('/api/'))return;
  if(e.request.method!=='GET'||u.origin!==location.origin)return;
  const networkFirst=e.request.mode==='navigate'||/\.(?:html|js)$/i.test(u.pathname);
  if(networkFirst){e.respondWith(fetch(e.request,{cache:'no-store'}).then(r=>{const cp=r.clone();caches.open(CACHE).then(c=>c.put(e.request,cp));return r}).catch(()=>caches.match(e.request).then(x=>x||caches.match('./index.html'))));return;}
  e.respondWith(caches.match(e.request).then(c=>c||fetch(e.request).then(r=>{const cp=r.clone();caches.open(CACHE).then(x=>x.put(e.request,cp));return r})));
});

/* Resilience: Background Sync replay of the offline booking queue.
   Same idempotency_key as the page attempt; the backend returns the
   original reservation on replay, so page + SW racing cannot duplicate.
   Outcomes are written to the 'results' store for the page to surface. */
const HOTEL_API_BASE='https://hotel.mdmsportal.uk';
function swIdbOpen(){return new Promise(resolve=>{try{const req=indexedDB.open('moa-booking-resilience',1);req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains('queue'))db.createObjectStore('queue',{keyPath:'idempotency_key'});if(!db.objectStoreNames.contains('results'))db.createObjectStore('results',{keyPath:'idempotency_key'})};req.onsuccess=()=>resolve(req.result);req.onerror=()=>resolve(null)}catch(e){resolve(null)}})}
function swIdbTx(store,mode,fn){return swIdbOpen().then(db=>{if(!db)return null;return new Promise(resolve=>{try{const tx=db.transaction(store,mode),req=fn(tx.objectStore(store));tx.oncomplete=()=>resolve(req?req.result:null);tx.onerror=()=>resolve(null);tx.onabort=()=>resolve(null)}catch(e){resolve(null)}})})}
async function swReplayBookingQueue(){
  const entries=await swIdbTx('queue','readonly',os=>os.getAll());
  if(!Array.isArray(entries))return;
  for(const entry of entries){
    const body=entry.body||{};
    let result=null;
    try{
      const qr=await fetch(HOTEL_API_BASE+'/api/public/quote',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({room_type_id:body.room_type_id,checkin:body.checkin,checkout:body.checkout,rooms:body.rooms,occupancy:body.occupancy})});
      const qj=await qr.json().catch(()=>({}));
      if(!qr.ok){
        if(qr.status===429||qr.status>=500)continue;
        result={outcome:'failed',json:qj,message:qj.message||qj.error||'Unable to verify the current rate.'};
      }else if(entry.expected_total!=null&&Math.abs(Number(qj.total)-Number(entry.expected_total))>.01){
        result={outcome:'price_changed',quote:qj};
      }else if(entry.expected_fee!=null&&Math.abs(Number(qj.reservation_fee_required||0)-Number(entry.expected_fee))>.01){
        result={outcome:'price_changed',quote:qj};
      }
    }catch(e){continue}
    if(!result){
      try{
        const rr=await fetch(HOTEL_API_BASE+'/api/public/book',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':entry.idempotency_key},body:JSON.stringify(body)});
        const j=await rr.json().catch(()=>({}));
        if(rr.ok)result={outcome:'success',json:j};
        else if(rr.status===429||rr.status>=500)continue;
        else result={outcome:'failed',json:j};
      }catch(e){continue}
    }
    await swIdbTx('results','readwrite',os=>os.put({idempotency_key:entry.idempotency_key,body:body,attempts:entry.attempts||0,...result,at:Date.now()}));
    await swIdbTx('queue','readwrite',os=>os.delete(entry.idempotency_key));
  }
}
self.addEventListener('sync',e=>{
  if(e.tag==='hotel-booking-replay')e.waitUntil(swReplayBookingQueue());
});
