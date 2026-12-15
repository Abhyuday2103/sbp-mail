/* SBP Mail Toolkit
   Tabs: Lists (contacts by company), Compose (write + generate AppleScript), Admin (GG).
   Data lives in Supabase. ?demo=1 runs on fake local data for testing. */
'use strict';

const SB_URL = 'https://nglfnbzfpvapoeuqayrz.supabase.co';
const SB_KEY = 'sb_publishable_FD8MNOxsYDUhZKLXzE182A_GIJ0b_3x';
const SITE = 'https://abhyuday2103.github.io/sbp-mail/';
const LOGO_URL = SITE + 'img/sbp-logo-color.png';
const LOGO_W = 185;                  // logo width in the signature
let HUBSPOT_SYNC_LIVE = false;     // turns on once a HubSpot sync has worked at least once
const SEND_GAP_SECONDS = 3;
const HUBSPOT_BCC = '23600078@bcc.hubspot.com'; // logs every sent email on the contact in HubSpot
const FILE_DAYS = 3;               // attachments and their download links last this many days        // pause between sends, about 20 emails a minute
const DEMO = new URLSearchParams(location.search).has('demo');

/* ───────── helpers ───────── */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lc = s => String(s || '').trim().toLowerCase();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'x' + Date.now() + Math.random().toString(16).slice(2));
function normName(s){
  return lc(s).replace(/&/g,' and ').replace(/[^a-z0-9 ]+/g,' ')
    .replace(/\b(llc|inc|incorporated|corp|corporation|co|company|ltd|limited|the)\b/g,' ')
    .replace(/\s+/g,' ').trim();
}
function toast(msg, ms=2600){
  const t=document.createElement('div'); t.className='toast'; t.textContent=msg; document.body.appendChild(t);
  setTimeout(()=>t.remove(), ms);
}
function fullName(k){ return [k.first_name,k.last_name].filter(Boolean).join(' ').trim(); }
function today(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }

/* ───────── data layer ───────── */
const sb = (!DEMO && window.supabase) ? window.supabase.createClient(SB_URL, SB_KEY, {auth:{persistSession:true, detectSessionInUrl:true}}) : null;

async function callHubspot(body){
  const {data,error}=await sb.functions.invoke('hubspot',{body});
  if(error){ let msg=error.message; try{ const j=await error.context.json(); msg=j.error||msg; }catch(e){} throw new Error(msg); }
  return data;
}
function hubspotToast(r){ // plain words for what HubSpot did
  if(!r) return 'Saved';
  if(r.pushed==='created') return 'Saved here and added to HubSpot';
  if(r.pushed==='linked') return 'Saved. HubSpot already had this email, so they are now linked';
  if(r.pushed) return 'Saved here and in HubSpot';
  if(r.skipped && r.skipped!=='demo') return 'Saved here. '+r.skipped;
  return 'Saved';
}
async function waitLive(url, tries=40){ // GitHub Pages takes about a minute to publish a new file
  for(let i=0;i<tries;i++){
    const ok=await new Promise(r=>{ const im=new Image(); im.onload=()=>r(true); im.onerror=()=>r(false); im.src=url+'?t='+Date.now(); });
    if(ok) return; await new Promise(r=>setTimeout(r,4000));
  }
  throw new Error('GitHub is slow to publish the picture. Try again in a minute.');
}
async function fetchAll(q){ // page through Supabase's 1000-row cap
  let out=[], from=0, size=1000;
  for(;;){
    const {data,error}=await q().range(from, from+size-1);
    if(error) throw error;
    out=out.concat(data); if(data.length<size) break; from+=size;
  }
  return out;
}

const live = {
  async session(){ const {data}=await sb.auth.getSession(); return data.session; },
  async signIn(email,password){ const {error}=await sb.auth.signInWithPassword({email,password}); if(error) throw error; },
  async setPassword(password){ const {error}=await sb.auth.updateUser({password}); if(error) throw error; },
  async signOut(){ await sb.auth.signOut(); },
  async profile(id){ const {data,error}=await sb.from('profiles').select('*').eq('id',id).single(); if(error) throw error; return data; },
  async saveProfile(id, p){ const {error}=await sb.from('profiles').update(p).eq('id',id); if(error) throw error; },
  async companies(ownerId){
    const cos=await fetchAll(()=>sb.from('companies').select('*').eq('owner_id',ownerId).order('name'));
    if(!cos.length) return [];
    const ids=cos.map(c=>c.id), ks=[];
    for(let i=0;i<ids.length;i+=200){
      const part=await fetchAll(()=>sb.from('contacts').select('*').in('company_id',ids.slice(i,i+200)));
      ks.push(...part);
    }
    const by={}; cos.forEach(c=>{c.contacts=[]; by[c.id]=c;});
    ks.forEach(k=>by[k.company_id]&&by[k.company_id].contacts.push(k));
    return cos;
  },
  async saveCompany(c){
    const row={name:c.name, norm_name:normName(c.name), domain:c.domain||null, state:c.state||null, city:c.city||null, updated_at:new Date().toISOString()};
    if(c.id){ const {error}=await sb.from('companies').update(row).eq('id',c.id); if(error) throw error; return c.id; }
    row.owner_id=c.owner_id; row.created_by=c.owner_id;
    const {data,error}=await sb.from('companies').insert(row).select('id').single(); if(error) throw error; return data.id;
  },
  async deleteCompany(id){ const {error}=await sb.from('companies').delete().eq('id',id); if(error) throw error; },
  async saveContact(k){
    const row={company_id:k.company_id, first_name:k.first_name||null, last_name:k.last_name||null, email:k.email?lc(k.email):null,
      phone:k.phone||null, title:k.title||null, city:k.city||null, region:k.region||null, tier:k.tier||null,
      status:k.status||'Active', notes:k.notes||null, updated_at:new Date().toISOString()};
    if(k.id){ const {error}=await sb.from('contacts').update(row).eq('id',k.id); if(error) throw error; return k.id; }
    row.created_by=k.created_by;
    const {data,error}=await sb.from('contacts').insert(row).select('id').single(); if(error) throw error; return data.id;
  },
  async insertContacts(rows){ for(let i=0;i<rows.length;i+=200){ const {error}=await sb.from('contacts').insert(rows.slice(i,i+200)); if(error) throw error; } },
  async deleteContact(id){ const {error}=await sb.from('contacts').delete().eq('id',id); if(error) throw error; },
  async setRegion(ids, region){ for(let i=0;i<ids.length;i+=200){ const {error}=await sb.from('contacts').update({region:region||null, updated_at:new Date().toISOString()}).in('id',ids.slice(i,i+200)); if(error) throw error; } },
  async cleanOldFiles(repId, days){
    const {data,error}=await sb.storage.from('mail-files').list(repId,{limit:1000}); if(error||!data) return 0;
    const cut=Date.now()-days*864e5; const old=data.filter(f=>f.created_at && Date.parse(f.created_at)<cut).map(f=>repId+'/'+f.name);
    if(old.length) await sb.storage.from('mail-files').remove(old); return old.length; },
  async logCampaign(c){ const {error}=await sb.from('campaigns').insert(c); if(error) throw error; },
  async picks(repId){ const {data,error}=await sb.from('inbox_picks').select('*').eq('rep_id',repId); if(error) throw error; return data; },
  async savePicks(rows){ if(!rows.length) return; const {error}=await sb.from('inbox_picks').upsert(rows); if(error) throw error; },
  async uploadImage(repId, blob, ext){ // pictures live in the public GitHub repo sbp-mail-images, not Supabase
    const data=await new Promise((res,rej)=>{ const fr=new FileReader(); fr.onload=()=>res(fr.result); fr.onerror=rej; fr.readAsDataURL(blob); });
    const {data:out,error}=await sb.functions.invoke('upload-image',{body:{data,ext}});
    if(error){ let msg=error.message; try{ const j=await error.context.json(); msg=j.error||msg; }catch(e){} throw new Error(msg); }
    await waitLive(out.url);
    return out.url;
  },
  async uploadFile(repId, file){
    const safe=file.name.replace(/[^\w.\- ]+/g,'_');
    const path=`${repId}/${Date.now()}-${safe}`;
    const {error}=await sb.storage.from('mail-files').upload(path, file, {contentType:file.type||'application/octet-stream', upsert:false});
    if(error) throw error; return path;
  },
  async signedUrl(path, secs){ const {data,error}=await sb.storage.from('mail-files').createSignedUrl(path, secs); if(error) throw error; return data.signedUrl; },
  async lastSyncs(n){ const {data,error}=await sb.from('sync_runs').select('*').order('ran_at',{ascending:false}).limit(n||1); if(error) return []; return data; },
  async anySyncOk(){ const {data}=await sb.from('sync_runs').select('id').eq('ok',true).limit(1); return !!(data&&data.length); },
  async requestSync(){ const {error}=await sb.rpc('request_sync'); if(error) throw error; },
  async pushContact(id){ return await callHubspot({action:'push',contact_id:id}); },
  async pushCompany(id){ return await callHubspot({action:'push_company',company_id:id}); },
  async unassigned(){ const {data,error}=await sb.from('companies').select('id,name,hubspot_owner_email').is('owner_id',null).not('hubspot_id','is',null).limit(2000); if(error) return []; return data; },
  async savedLists(repId){ const {data,error}=await sb.from('saved_lists').select('*').eq('rep_id',repId).order('name'); if(error) return []; return data; },
  async saveList(name,rules){ const {data,error}=await sb.from('saved_lists').insert({name,rules}).select('*').single(); if(error) throw error; return data; },
  async deleteList(id){ const {error}=await sb.from('saved_lists').delete().eq('id',id); if(error) throw error; },
  async renameList(id,name){ const {error}=await sb.from('saved_lists').update({name}).eq('id',id); if(error) throw error; },
  async stampSent(ids,at){ for(let i=0;i<ids.length;i+=200){ await sb.from('contacts').update({last_emailed_at:at}).in('id',ids.slice(i,i+200)); } },
  async looseContacts(repId){ const {data,error}=await sb.from('hs_loose').select('*').eq('rep_id',repId).order('name'); if(error) return []; return data; },
  async unmarkCampaign(id){ const {data,error}=await sb.rpc('unmark_campaign',{p_id:id}); if(error) throw error; return data; },
  async allProfiles(){ const {data,error}=await sb.from('profiles').select('*').order('full_name'); if(error) throw error; return data; },
  async allCompanyCounts(){
    const cos=await fetchAll(()=>sb.from('companies').select('id,owner_id'));
    const ks=await fetchAll(()=>sb.from('contacts').select('id,company_id,in_hubspot'));
    return {cos, ks};
  },
  async campaigns(){ const {data,error}=await sb.from('campaigns').select('*').order('created_at',{ascending:false}).limit(200); if(error) throw error; return data; },
  async ownerMap(){ const {data,error}=await sb.from('owner_map').select('*').order('hubspot_owner_email'); if(error) throw error; return data; },
  async setOwnerMap(email, pid){ const {error}=await sb.from('owner_map').upsert({hubspot_owner_email:lc(email), profile_id:pid||null}); if(error) throw error; },
  async delOwnerMap(email){ const {error}=await sb.from('owner_map').delete().eq('hubspot_owner_email',email); if(error) throw error; },
};

/* demo layer: same calls, kept in this browser only */
const demo = (()=>{
  const K='sbpmail_demo_v1';
  const load=()=>JSON.parse(localStorage.getItem(K)||'null')||seed();
  const save=d=>localStorage.setItem(K,JSON.stringify(d));
  function seed(){
    const me='demo-rep', gg='demo-admin';
    const d={me, profiles:[
      {id:me,email:'rep@example.com',full_name:'',title:'Account Manager',mobile:'',office:'',sig_extra:'',role:'admin',active:true},
      {id:gg,email:'manager@example.com',full_name:'Demo Manager',title:'Sales Manager',role:'admin',active:true},
      {id:'demo-rep2',email:'rep2@example.com',full_name:'Second Rep',title:'Account Manager',role:'rep',active:true}],
      companies:[], contacts:[], campaigns:[], picks:[], owner_map:[]};
    const add=(name,people,meta)=>{ const id=uid(); d.companies.push({id,name,norm_name:normName(name),owner_id:me,in_hubspot:false,addresses:[],...(meta||{})});
      people.forEach(p=>d.contacts.push({id:uid(),company_id:id,first_name:p[0],last_name:p[1],email:p[2],region:p[3],status:'Active',in_hubspot:false,hs_last_contacted:p[4]||null})); };
    const ago=n=>new Date(Date.now()-n*864e5).toISOString();
    add('Lakeview Stone Works',[['Maria','Lopez','maria@lakeviewstone.example','Milwaukee',ago(12)],['Tom','Reed','tom@lakeviewstone.example','Milwaukee',ago(200)]],{state:'WI',city:'Milwaukee',company_type:'PARTNER',num_deals:22});
    add('Prairie Counters, LLC',[['Deb','','office@prairiecounters.example','Madison'],['DJ','','office@prairiecounters.example','Madison'],['Rita','Kane','office@prairiecounters.example','Madison']],{state:'WI',city:'Madison',company_type:'PARTNER',num_deals:3});
    add('North Shore Granite',[['','','info@northshoregranite.example','Illinois',ago(40)],['Sam','Patel','sam@northshoregranite.example','Illinois',ago(95)]],{state:'IL',city:'Rockford',company_type:'Kitchen & Bath',num_deals:0});
    d.loose=[{hubspot_id:'L1',rep_id:me,name:'Jimmy',email:'jimmy@prairiepride.example'},{hubspot_id:'L2',rep_id:me,name:null,email:'morrisgranite@example.net'}];
    d.contacts.find(k=>k.first_name==='Tom').status='Bounced in HubSpot'; d.contacts.find(k=>k.first_name==='Tom').hs_dne='Bounced in HubSpot';
    if(new URLSearchParams(location.search).get('demo')==='big'){ // a fuller book for testing like a real rep
      const towns=[['WI','Milwaukee'],['WI','Madison'],['WI','Appleton'],['WI','Green Bay'],['WI','Kenosha'],['Wisconsin','Oak Creek'],['IL','Rockford'],['IL','Elk Grove Village'],['IL','Springfield'],['Illinois','Schiller Park'],['MN','Minnetonka'],['MN','Saint Cloud'],['IN','Fort Wayne']];
      const types=['PARTNER','PARTNER','PARTNER','PARTNER','Kitchen & Bath','Home Improvement Store','Builder','Designer'];
      const first=['Alex','Brooke','Casey','Dana','Eli','Frankie','Gabe','Hana','Ivan','Jess','Kyle','Lena','Mo','Nina','Omar','Pat','Quinn','Rosa'];
      for(let i=0;i<36;i++){ const [st,ct]=towns[i%towns.length]; const n=i%5===0?0:1+(i%4); const ppl=[];
        for(let j=0;j<n;j++){ const f=first[(i*3+j)%first.length]; ppl.push([f,'Test'+i, (i%11===0&&j===1)?'':`${f.toLowerCase()}${i}@shop${i}.example`, '', i%3===0?null:ago((i*17+j*29)%260)]); }
        if(i%9===4){ ppl.push(['Front','Desk',`info@shop${i}.example`,'',ago(300)]); ppl.push(['Owner','',`info@shop${i}.example`,'',ago(300)]); }
        add(`Test Shop ${i+1} ${['Granite','Stone','Countertops','Surfaces'][i%4]}`,ppl,{state:st,city:ct,company_type:types[i%types.length],num_deals:(i*7)%60}); } }
    save(d); return d;
  }
  return {
    async session(){ const d=load(); return {user:{id:d.me,email:'rep@example.com'}}; },
    async signIn(){}, async setPassword(){}, async signOut(){ localStorage.removeItem(K); location.reload(); },
    async profile(id){ return load().profiles.find(p=>p.id===id); },
    async saveProfile(id,p){ const d=load(); Object.assign(d.profiles.find(x=>x.id===id),p); save(d); },
    async companies(owner){ const d=load(); return d.companies.filter(c=>c.owner_id===owner).sort((a,b)=>a.name.localeCompare(b.name)).map(c=>({...c,contacts:d.contacts.filter(k=>k.company_id===c.id)})); },
    async saveCompany(c){ const d=load(); if(c.id){ Object.assign(d.companies.find(x=>x.id===c.id),{name:c.name,norm_name:normName(c.name),domain:c.domain,state:c.state||null,city:c.city||null}); save(d); return c.id; }
      const id=uid(); d.companies.push({id,name:c.name,norm_name:normName(c.name),domain:c.domain||null,state:c.state||null,city:c.city||null,owner_id:c.owner_id,in_hubspot:false,addresses:[]}); save(d); return id; },
    async deleteCompany(id){ const d=load(); d.companies=d.companies.filter(c=>c.id!==id); d.contacts=d.contacts.filter(k=>k.company_id!==id); save(d); },
    async saveContact(k){ const d=load(); const row={...k,email:k.email?lc(k.email):null}; if(k.id){ Object.assign(d.contacts.find(x=>x.id===k.id),row); save(d); return k.id; }
      row.id=uid(); row.in_hubspot=false; d.contacts.push(row); save(d); return row.id; },
    async insertContacts(rows){ const d=load(); rows.forEach(r=>d.contacts.push({...r,id:uid(),in_hubspot:false})); save(d); },
    async deleteContact(id){ const d=load(); d.contacts=d.contacts.filter(k=>k.id!==id); save(d); },
    async setRegion(ids,region){ const d=load(); d.contacts.forEach(k=>{ if(ids.includes(k.id)) k.region=region||null; }); save(d); },
    async cleanOldFiles(){ return 0; },
    async logCampaign(c){ const d=load(); d.campaigns.unshift({...c,id:uid(),created_at:new Date().toISOString()}); save(d); },
    async picks(rep){ return load().picks.filter(p=>p.rep_id===rep); },
    async savePicks(rows){ const d=load(); rows.forEach(r=>{ d.picks=d.picks.filter(p=>!(p.rep_id===r.rep_id&&p.email===r.email)); d.picks.push(r); }); save(d); },
    async uploadImage(rep, blob){ return await new Promise(res=>{ const fr=new FileReader(); fr.onload=()=>res(fr.result); fr.readAsDataURL(blob); }); },
    async uploadFile(rep,file){ return 'demo/'+file.name; },
    async signedUrl(path){ return 'https://example.com/'+encodeURIComponent(path); },
    async lastSyncs(){ return []; }, async anySyncOk(){ return false; }, async requestSync(){ throw new Error('Not in demo'); },
    async pushContact(){ return {skipped:'demo'}; }, async pushCompany(){ return {skipped:'demo'}; }, async unassigned(){ return []; },
    async savedLists(rep){ return (load().lists||[]).filter(l=>l.rep_id===rep); },
    async saveList(name,rules){ const d=load(); const l={id:uid(),rep_id:d.me,name,rules}; d.lists=(d.lists||[]).concat(l); save(d); return l; },
    async deleteList(id){ const d=load(); d.lists=(d.lists||[]).filter(l=>l.id!==id); save(d); },
    async renameList(id,name){ const d=load(); (d.lists||[]).forEach(l=>{ if(l.id===id) l.name=name; }); save(d); },
    async stampSent(ids,at){ const d=load(); d.contacts.forEach(k=>{ if(ids.includes(k.id)) k.last_emailed_at=at; }); save(d); },
    async looseContacts(rep){ return (load().loose||[]).filter(l=>l.rep_id===rep); },
    async unmarkCampaign(id){ const d=load(); const c=d.campaigns.find(x=>x.id===id); if(!c||c.unmarked_at) return 0; let n=0;
      d.contacts.forEach(k=>{ if((c.recipient_ids||[]).includes(k.id) && k.last_emailed_at===c.stamped_at){ k.last_emailed_at=null; n++; } }); c.unmarked_at=new Date().toISOString(); save(d); return n; },
    async allProfiles(){ return load().profiles; },
    async allCompanyCounts(){ const d=load(); return {cos:d.companies, ks:d.contacts}; },
    async campaigns(){ return load().campaigns; },
    async ownerMap(){ return load().owner_map; },
    async setOwnerMap(email,pid){ const d=load(); d.owner_map=d.owner_map.filter(o=>o.hubspot_owner_email!==lc(email)); d.owner_map.push({hubspot_owner_email:lc(email),profile_id:pid}); save(d); },
    async delOwnerMap(email){ const d=load(); d.owner_map=d.owner_map.filter(o=>o.hubspot_owner_email!==email); save(d); },
  };
})();
const db = DEMO ? demo : live;

/* ───────── state ───────── */
const S = { user:null, me:null, tab:'lists', viewOwner:null, cos:[], open:{}, q:'', region:'', profiles:[], lists:[], loose:[], f:{}, sort:'name',
  compose:{ regions:new Set(), off:new Set(), extra:new Set(), showList:false, q:'', subject:'', html:'', files:[], fallback:'', inboxPick:{}, lastPicks:{} } };

/* ───────── boot ───────── */
async function boot(){
  if(booting) return; booting=true;
  try{ await boot2(); } finally { booting=false; }
}
async function boot2(){
  if(!DEMO && !sb){ $('app').innerHTML='<div class="banner err">Could not load the login tool. Check your connection and refresh.</div>'; return; }
  let session=null;
  try{ session=await db.session(); }catch(e){}
  if(!session){ renderLogin(); return; }
  S.user=session.user;
  try{ S.me=await db.profile(S.user.id); }catch(e){ $('app').innerHTML='<div class="banner err">Your profile could not load. Ask Abhi to check your invite.</div>'; return; }
  if(!S.me.active){ $('app').innerHTML='<div class="banner err">This login is turned off. Talk to GG.</div>'; return; }
  S.viewOwner=S.me.id;
  loadDraft();
  try{ HUBSPOT_SYNC_LIVE=await db.anySyncOk(); }catch(e){}
  db.cleanOldFiles(S.me.id, FILE_DAYS).catch(()=>{}); // attachments are only needed until the script runs
  if(!S.me.full_name || !S.me.mobile){ renderProfile(true); return; }
  await loadCompanies();
  render();
}
let booting=false;
if(sb) sb.auth.onAuthStateChange((ev)=>{ if(ev==='SIGNED_IN' && !S.user && !booting) setTimeout(boot,0); });

function renderLogin(){
  $('app').innerHTML=`<div class="login card">
    <img src="img/sbp-sig-logo.png" alt="Surfaces by Pacific">
    <h2 style="margin:4px 0;color:var(--blue-dk)">Mail Toolkit</h2>
    <p class="muted small">Log in with your work email. You stay logged in on this device.</p>
    <input type="email" id="lg-email" placeholder="you@pacsurfaces.com" autocomplete="username">
    <input type="password" id="lg-pw" placeholder="Password" autocomplete="current-password" style="margin-top:8px">
    <button class="btn pri" id="lg-go" style="width:100%;margin-top:10px">Log in</button>
    <p class="muted small" id="lg-msg">Forgot your password? Ask Abhi or GG to reset it.</p></div>`;
  const hp=new URLSearchParams(location.hash.slice(1)||location.search.slice(1));
  if(hp.get('error_description')){ $('lg-msg').textContent='That link did not work ('+hp.get('error_description').replace(/\+/g,' ')+'). Ask Abhi or GG for a password instead.'; history.replaceState(null,'',location.pathname); }
  const go=async()=>{
    const e=lc($('lg-email').value), pw=$('lg-pw').value; if(!e.includes('@')||!pw){ $('lg-msg').textContent='Enter your email and password.'; return; }
    $('lg-go').disabled=true; $('lg-msg').textContent='Logging in...';
    try{ await db.signIn(e,pw); location.reload(); }
    catch(err){ $('lg-msg').textContent= /invalid/i.test(err.message) ? 'Wrong email or password.' : 'Could not log in: '+err.message; $('lg-go').disabled=false; }
  };
  $('lg-go').onclick=go; $('lg-pw').onkeydown=e=>{ if(e.key==='Enter') go(); };
}

/* ───────── profile + signature ───────── */
function sigHTML(p){ // one fixed look for every rep, matched to GG's signature (colors sampled from it); only name and numbers change
  const F='font-family:Calibri,Carlito,Arial,Helvetica,sans-serif;';
  const row=(lab,val)=> val?`<div style="${F}font-size:19px;line-height:33px;color:#8b8f98">${lab}: <span style="color:#2c2f32">${val}</span></div>`:'';
  return `<table cellpadding="0" cellspacing="0" border="0" style="${F}border-collapse:collapse;margin-top:16px"><tr>`+
  `<td style="padding:0 44px 0 8px;vertical-align:middle;border-right:1px solid #e4e5e7"><img src="${LOGO_URL}" width="${LOGO_W}" alt="Surfaces by Pacific" style="display:block;border:0;width:${LOGO_W}px;height:auto"></td>`+
  `<td style="padding:4px 0 4px 46px;vertical-align:top;${F}">`+
  `<div style="${F}font-size:23px;font-weight:bold;color:#293e64;line-height:28px">${esc(p.full_name)}</div>`+
  `<div style="${F}font-size:19px;color:#5b616b;line-height:26px;margin-top:2px">Surfaces by Pacific &ndash; Chicago IL</div>`+
  `<div style="${F}font-size:14px;font-style:italic;color:#9ba0a7;line-height:20px;margin-bottom:10px">Elevating Spaces. Enriching Lives.</div>`+
  row('Mobile',esc(p.mobile))+row('Office',esc(p.office))+
  row('Email',`<a href="mailto:${esc(p.email)}" style="color:#2c2f32;text-decoration:none">${esc(p.email)}</a>`)+
  `<div style="${F}font-size:16px;font-weight:bold;letter-spacing:1px;margin-top:12px"><a href="https://surfacesbypacific.stoneprofitsweb.com" style="color:#b14334;text-decoration:none">LIVE INVENTORY</a><span style="color:#d5d7da;font-weight:normal">&nbsp;&nbsp;|&nbsp;&nbsp;</span><a href="https://visualizer.surfacesbypacific.com" style="color:#b14334;text-decoration:none">VISUALIZER</a></div>`+
  `</td></tr></table>`;
}

function renderProfile(first){
  const p=S.me;
  const body=`<h3>${first?'Welcome. Set up your profile once':'Edit profile and signature'}</h3>
    <p class="muted small">This builds the signature on every email you send. Every rep's signature looks the same; only your name and numbers change.</p>
    <div class="grid2">
      <div><label class="f">Full name</label><input type="text" id="pf-name" value="${esc(p.full_name||'')}"></div>
      <div class="hidden"><input type="text" id="pf-title" value="${esc(p.title||'')}"></div>
      <div><label class="f">Mobile</label><input type="tel" id="pf-mobile" value="${esc(p.mobile||'')}"></div>
      <div><label class="f">Office</label><input type="tel" id="pf-office" value="${esc(p.office||'630-475-8861')}"></div>
    </div>
    <label class="f">Email</label><input type="email" value="${esc(p.email)}" disabled>
    <label class="f">${first?'Set your own password (8+ characters)':'New password (leave blank to keep yours)'}</label>
    <input type="password" id="pf-pw" autocomplete="new-password" placeholder="${first?'Your password':'Leave blank to keep it'}">
    <textarea id="pf-extra" class="hidden">${esc(p.sig_extra||'')}</textarea>
    <label class="f">Preview</label><div class="sigprev" id="pf-prev"></div>
    <div class="row" style="margin-top:14px"><button class="btn pri" id="pf-save">Save</button>${first?'':'<button class="btn" id="pf-cancel">Cancel</button>'}</div>`;
  const draw=()=>{ $('pf-prev').innerHTML=sigHTML({...p,full_name:$('pf-name').value,title:$('pf-title').value,mobile:$('pf-mobile').value,office:$('pf-office').value,sig_extra:$('pf-extra').value}); };
  if(first){ $('app').innerHTML=`<div class="card" style="max-width:600px;margin:4vh auto">${body}</div>`; }
  else openModal(body);
  ['pf-name','pf-title','pf-mobile','pf-office','pf-extra'].forEach(id=>$(id).addEventListener('input',draw)); draw();
  if(!first) $('pf-cancel').onclick=closeModal;
  $('pf-save').onclick=async()=>{
    const patch={full_name:$('pf-name').value.trim(), title:$('pf-title').value.trim(), mobile:$('pf-mobile').value.trim(), office:$('pf-office').value.trim(), sig_extra:$('pf-extra').value.trim()};
    if(!patch.full_name||!patch.mobile){ toast('Name and mobile are needed'); return; }
    const pw=$('pf-pw').value;
    if((first||pw) && pw.length<8){ toast('Password needs 8+ characters'); return; }
    try{ if(pw) await db.setPassword(pw); await db.saveProfile(S.me.id,patch); Object.assign(S.me,patch); toast('Saved'); }catch(e){ toast('Could not save: '+e.message); return; }
    if(first){ await loadCompanies(); render(); } else { closeModal(); render(); }
  };
}

/* ───────── modal ───────── */
function openModal(html){ $('modal-root').innerHTML=`<div class="modal-bg" id="mbg"><div class="modal">${html}</div></div>`; $('mbg').addEventListener('mousedown',e=>{ if(e.target.id==='mbg') closeModal(); }); }
function closeModal(){ $('modal-root').innerHTML=''; }

/* ───────── main render ───────── */
async function loadCompanies(){ S.cos=await db.companies(S.viewOwner); try{ S.lists=await db.savedLists(S.viewOwner); }catch(e){ S.lists=[]; }
  try{ S.loose=await db.looseContacts(S.viewOwner); }catch(e){ S.loose=[]; } }
const readOnly=()=> S.viewOwner!==S.me.id;
const isAdmin=()=> S.me.role==='admin';

function render(){
  const tabs=[['lists','Lists'],['compose','Compose'],...(isAdmin()?[['admin','Admin']]:[])];
  $('app').innerHTML=`<header class="top"><img src="img/sbp-sig-logo.png" alt="">
      <div><div class="t1">Surfaces by Pacific</div><div class="t2">Mail Toolkit${DEMO?' · demo data':''}</div></div>
      <div class="who">${esc(S.me.full_name)}<br><a id="hd-prof">Edit signature</a><a id="hd-out">Log out</a></div></header>
    <div class="tabs">${tabs.map(([k,l])=>`<button data-tab="${k}" class="${S.tab===k?'on':''}">${l}</button>`).join('')}</div>
    <div id="panel"></div>`;
  document.querySelectorAll('.tabs button').forEach(b=>b.onclick=()=>{ S.tab=b.dataset.tab; render(); });
  $('hd-prof').onclick=()=>renderProfile(false);
  $('hd-out').onclick=async()=>{ await db.signOut(); location.href=location.pathname; };
  if(S.tab==='lists') renderLists();
  else if(S.tab==='compose') renderCompose();
  else renderAdmin();
}

/* ───────── shared-inbox + duplicate logic ───────── */
function allContacts(){ const out=[]; S.cos.forEach(c=>c.contacts.forEach(k=>out.push({...k,_co:c}))); return out; }
function inboxGroups(list){ // email -> contacts sharing it
  const g={}; list.forEach(k=>{ if(!k.email) return; (g[k.email]=g[k.email]||[]).push(k); });
  return g;
}
function regionsOf(list){ return [...new Set(list.map(k=>k.region).filter(Boolean))].sort(); }

/* ───────── FILTERS ───────── */
const STATES={alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',colorado:'CO',connecticut:'CT',delaware:'DE',florida:'FL',georgia:'GA',hawaii:'HI',idaho:'ID',illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',kentucky:'KY',louisiana:'LA',maine:'ME',maryland:'MD',massachusetts:'MA',michigan:'MI',minnesota:'MN',mississippi:'MS',missouri:'MO',montana:'MT',nebraska:'NE',nevada:'NV','new hampshire':'NH','new jersey':'NJ','new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',ohio:'OH',oklahoma:'OK',oregon:'OR',pennsylvania:'PA','rhode island':'RI','south carolina':'SC','south dakota':'SD',tennessee:'TN',texas:'TX',utah:'UT',vermont:'VT',virginia:'VA',washington:'WA','west virginia':'WV',wisconsin:'WI',wyoming:'WY'};
const normState=s=>{ const t=lc(s); return !t?'':(STATES[t]||t.toUpperCase().slice(0,2)); };
const normCity=s=>String(s||'').trim().replace(/\s+/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
const TYPE_LABEL={PARTNER:'Fabricator',RESELLER:'Reseller',VENDOR:'Vendor','Vendor - Others':'Other'};
const typeLabel=t=>TYPE_LABEL[t]||t||'';
const coState=c=>normState(c.state||c.addresses?.[0]?.state);
const coCity=c=>normCity(c.city||c.addresses?.[0]?.city);
function lastTouch(k){ const a=k.hs_last_contacted?Date.parse(k.hs_last_contacted):0, b=k.last_emailed_at?Date.parse(k.last_emailed_at):0; return Math.max(a,b)||0; }
const CONTACTED={not30:['Not contacted in 30 days',30],not60:['Not contacted in 60 days',60],not90:['Not contacted in 90 days',90],not180:['Not contacted in 6 months',180],within30:['Contacted in the last 30 days',-30]};
const MISSING={noemail:'Contacts with no email',nocontacts:'Companies with no contacts',noaddress:'Companies with no city or state'};
const DEALS=[1,5,10,20,50];
function ruleCount(r){ return ['state','city','type','deals','contacted','missing'].filter(k=>r&&r[k]).length; }
function matchCompany(c,r){
  if(r.state && coState(c)!==r.state) return false;
  if(r.city && coCity(c)!==r.city) return false;
  if(r.type && c.company_type!==r.type) return false;
  if(r.deals && (c.num_deals||0)<+r.deals) return false;
  if(r.missing==='nocontacts' && c.contacts.length) return false;
  if(r.missing==='noaddress' && coState(c) && coCity(c)) return false;
  return true;
}
function matchContact(k,r){
  if(r.missing==='noemail' && k.email) return false;
  if(r.contacted){ const days=CONTACTED[r.contacted][1], t=lastTouch(k), cut=Date.now()-Math.abs(days)*864e5;
    if(days>0 && t && t>cut) return false;     // touched recently, so not "not contacted"
    if(days<0 && (!t || t<cut)) return false; }
  return true;
}
function ruleText(r){ const p=[];
  if(r.state) p.push(r.state); if(r.city) p.push(r.city); if(r.type) p.push(typeLabel(r.type));
  if(r.deals) p.push(r.deals+'+ deals'); if(r.contacted) p.push(CONTACTED[r.contacted][0].toLowerCase()); if(r.missing) p.push(MISSING[r.missing].toLowerCase());
  return p.join(' · '); }
function sortCos(list){
  const by={name:(a,b)=>a.c.name.localeCompare(b.c.name),
    deals:(a,b)=>(b.c.num_deals||0)-(a.c.num_deals||0)||a.c.name.localeCompare(b.c.name),
    stale:(a,b)=>Math.max(0,...a.c.contacts.map(lastTouch))-Math.max(0,...b.c.contacts.map(lastTouch)),
    city:(a,b)=>(coState(a.c)+coCity(a.c)).localeCompare(coState(b.c)+coCity(b.c))||a.c.name.localeCompare(b.c.name)};
  return list.sort(by[S.sort]||by.name); }

/* ───────── LISTS ───────── */
function renderLists(){
  const ro=readOnly(), ks=allContacts();
  const shared=Object.values(inboxGroups(ks)).filter(a=>a.length>1).length;
  const noEmail=ks.filter(k=>!k.email).length;
  const hsEmails=new Set(ks.filter(k=>k.in_hubspot&&k.email).map(k=>lc(k.email)));
  const notHS=ks.filter(k=>!k.in_hubspot && !(k.email && hsEmails.has(lc(k.email))) && k.status!=='Removed in HubSpot').length;
  const regions=regionsOf(ks);
  const q=lc(S.q);
  const f=S.f, fOn=ruleCount(f)>0, contactRule=!!(f.contacted||f.missing==='noemail');
  const vis=sortCos(S.cos.filter(c=>matchCompany(c,f)).map(c=>({c, ks:c.contacts.filter(k=>(!S.region||k.region===S.region) && matchContact(k,f) &&
      (!q || lc(c.name).includes(q) || lc(fullName(k)).includes(q) || lc(k.email).includes(q)))}))
    .filter(x=>x.ks.length || (!S.region && !contactRule && (!q||lc(x.c.name).includes(q)))));
  const states=[...new Set(S.cos.map(coState).filter(Boolean))].sort();
  const cities=[...new Set(S.cos.filter(c=>!f.state||coState(c)===f.state).map(coCity).filter(Boolean))].sort();
  const types=[...new Set(S.cos.map(c=>c.company_type).filter(Boolean))].sort((a,b)=>typeLabel(a).localeCompare(typeLabel(b)));
  const nK=vis.reduce((a,x)=>a+x.ks.length,0);
  const sel=(id,label,opts,val)=>`<select id="${id}" class="fsel ${val?'on':''}"><option value="">${label}</option>${opts.map(([v,t])=>`<option value="${esc(v)}" ${String(v)===String(val)?'selected':''}>${esc(t)}</option>`).join('')}</select>`;
  const viewSel = isAdmin() ? `<select id="ls-view" style="max-width:240px">${S.profiles.length?'':''}</select>` : '';
  $('panel').innerHTML=`
    ${ro?`<div class="banner info">You're viewing another rep's lists. Read only.</div>`:''}
    ${HUBSPOT_SYNC_LIVE && !ro && notHS?`<div class="banner warn">${notHS} contact${notHS>1?'s are':' is'} not in HubSpot yet. Add them in HubSpot too.</div>`:''}
    <div class="stats">
      <div class="stat"><b>${S.cos.length}</b><span>Companies</span></div>
      <div class="stat"><b>${ks.length}</b><span>Contacts</span></div>
      <div class="stat"><b>${shared}</b><span>Shared inboxes</span></div>
      <div class="stat"><b>${noEmail}</b><span>No email</span></div>
    </div>
    <div class="row" style="margin-bottom:10px">
      ${viewSel}
      <input type="text" id="ls-q" class="grow" placeholder="Search company, name or email" value="${esc(S.q)}">
      <select id="ls-region" style="max-width:180px"><option value="">All lists</option>${regions.map(r=>`<option ${r===S.region?'selected':''}>${esc(r)}</option>`).join('')}</select>
      ${ro?'':`<button class="btn pri" id="ls-addco">+ Company</button>`}
      ${ro?'':`<button class="btn" id="ls-regions">Custom lists</button>`}
      <button class="btn" id="ls-more">Export</button>
    </div>
    ${S.loose.length?`<div class="banner warn" style="margin-bottom:10px"><b>${S.loose.length} of ${ro?'their':'your'} HubSpot contact${S.loose.length===1?' is':'s are'} not linked to a company</b>, so ${S.loose.length===1?'it is':'they are'} not in these lists and won't get emails. Link them to their company in HubSpot and they show up on the next sync. <a href="#" id="ls-loose">See who</a></div>`:''}
    <div class="filters">
      <span class="small muted" style="font-weight:700">Filter</span>
      ${sel('f-state','Any state',states.map(x=>[x,x]),f.state)}
      ${sel('f-city','Any city',cities.map(x=>[x,x]),f.city)}
      ${types.length>1?sel('f-type','Any type',types.map(t=>[t,typeLabel(t)]),f.type):''}
      ${sel('f-deals','Any deals',DEALS.map(n=>[n,n+'+ deals']),f.deals)}
      ${sel('f-contacted','Any last contact',Object.entries(CONTACTED).map(([k,v])=>[k,v[0]]),f.contacted)}
      ${sel('f-missing','Missing info',Object.entries(MISSING).map(([k,v])=>[k,v]),f.missing)}
      <span class="small muted" style="font-weight:700;margin-left:8px">Sort</span>
      <select id="f-sort" class="fsel">${[['name','Name A to Z'],['city','State, then city'],['deals','Most deals first'],['stale','Longest since contact']].map(([v,t])=>`<option value="${v}" ${S.sort===v?'selected':''}>${t}</option>`).join('')}</select>
      ${fOn?`<button class="btn sm" id="f-clear">Clear filters</button>${ro?'':'<button class="btn sm pri" id="f-save">Save as a list</button>'}`:''}
    </div>
    ${fOn?`<div class="small muted" style="margin:-4px 0 10px">${vis.length} compan${vis.length===1?'y':'ies'}, ${nK} contact${nK===1?'':'s'} match: ${esc(ruleText(f))}</div>`:''}
    <div id="ls-list">${vis.length?vis.map(({c,ks})=>coHTML(c,ks,ro)).join(''):`<div class="card muted">No companies yet. Your HubSpot companies show up after the next sync, or use + Company.</div>`}</div>`;
  if(isAdmin()) fillViewSelect();
  $('ls-q').oninput=e=>{ S.q=e.target.value; const pos=e.target.selectionStart; renderLists(); $('ls-q').focus(); $('ls-q').setSelectionRange(pos,pos); };
  $('ls-region').onchange=e=>{ S.region=e.target.value; renderLists(); };
  if(!ro) $('ls-addco').onclick=()=>editCompany(null);
  $('ls-more').onclick=importExportModal;
  if(!ro) $('ls-regions').onclick=regionsModal;
  $('ls-list').onclick=onListClick;
  if($('ls-loose')) $('ls-loose').onclick=e=>{ e.preventDefault(); openModal(`<h3>Not linked to a company in HubSpot</h3>
    <p class="small muted">Open each one in HubSpot and add their company (Associations, then Companies). They come into the toolkit on the next sync.</p>
    <table class="t">${S.loose.map(l=>`<tr><td><b>${esc(l.name||'(no name)')}</b><div class="small muted">${esc(l.email||'no email')}</div></td><td style="text-align:right"><a class="btn sm" target="_blank" rel="noopener" href="https://app.hubspot.com/contacts/23600078/record/0-1/${encodeURIComponent(l.hubspot_id)}">Open in HubSpot</a></td></tr>`).join('')}</table>
    <div class="row" style="margin-top:12px"><button class="btn" id="lo-x">Close</button></div>`); $('lo-x').onclick=closeModal; };
  const setF=(k,v)=>{ if(v) S.f[k]=v; else delete S.f[k]; if(k==='state') delete S.f.city; renderLists(); };
  ['state','city','type','deals','contacted','missing'].forEach(k=>{ const el=$('f-'+k); if(el) el.onchange=e=>setF(k,e.target.value); });
  $('f-sort').onchange=e=>{ S.sort=e.target.value; renderLists(); };
  if($('f-clear')) $('f-clear').onclick=()=>{ S.f={}; renderLists(); };
  if($('f-save')) $('f-save').onclick=async()=>{ const name=prompt('Name this list (it keeps itself up to date):', ruleText(S.f)); if(!name||!name.trim()) return;
    try{ await db.saveList(name.trim(), {...S.f}); S.lists=await db.savedLists(S.me.id); toast(`Saved "${name.trim()}". Pick it in Compose.`); }catch(e){ toast('Could not save: '+e.message); } };
}
async function fillViewSelect(){
  if(!S.profiles.length) S.profiles=await db.allProfiles();
  const sel=$('ls-view'); if(!sel) return;
  sel.innerHTML=S.profiles.map(p=>`<option value="${p.id}" ${p.id===S.viewOwner?'selected':''}>${p.id===S.me.id?'My lists':esc(p.full_name||p.email)}</option>`).join('');
  sel.onchange=async()=>{ S.viewOwner=sel.value; S.open={}; await loadCompanies(); renderLists(); };
}
function coHTML(c,ks,ro){
  const groups=inboxGroups(c.contacts);
  const open=S.open[c.id];
  return `<div class="co" data-co="${c.id}"><div class="co-h" data-act="toggle">
      <span class="nm">${esc(c.name)}</span><span class="small muted">${esc([coCity(c),coState(c)].filter(Boolean).join(', '))}${c.company_type?' · '+esc(typeLabel(c.company_type)):''}${c.num_deals?` · ${c.num_deals} deals`:''}</span>${HUBSPOT_SYNC_LIVE&&!c.in_hubspot?'<span class="pill warn">Not in HubSpot</span>':''}
      <span class="ct">${ks.length} contact${ks.length===1?'':'s'} ${open?'▾':'▸'}</span></div>
    ${open?`<div class="co-b">${ks.map(k=>{
      const sharedN=k.email&&groups[k.email]?groups[k.email].length:0;
      return `<div class="ct-row${k.status&&k.status!=='Active'?' gone':''}" data-k="${k.id}"><span class="n">${esc(fullName(k)||'(no name)')}</span>
        <span class="e">${k.email?esc(k.email):'<span class="pill red">No email</span>'}${sharedN>1?`<span class="pill">Shared inbox · ${sharedN}</span>`:''}${k.region?`<span class="pill">${esc(k.region)}</span>`:''}${k.status&&k.status!=='Active'?`<span class="pill warn">${esc(k.status)}</span>`:''}${HUBSPOT_SYNC_LIVE&&!k.in_hubspot&&k.status!=='Removed in HubSpot'?'<span class="pill warn">Not in HubSpot</span>':''}</span>
        ${ro?'':`<span class="acts"><button class="btn sm" data-act="editk">Edit</button></span>`}</div>`;}).join('')}
      ${ro?'':`<div class="row" style="margin-top:8px"><button class="btn sm" data-act="addk">+ Contact</button><button class="btn sm" data-act="editco">Edit company</button></div>`}</div>`:''}</div>`;
}
function onListClick(e){
  const el=e.target.closest('[data-act]'); if(!el) return;
  const coEl=e.target.closest('[data-co]'); const c=S.cos.find(x=>x.id===coEl.dataset.co);
  const act=el.dataset.act;
  if(act==='toggle'){ S.open[c.id]=!S.open[c.id]; renderLists(); }
  else if(act==='addk') editContact(c,null);
  else if(act==='editk') editContact(c,c.contacts.find(k=>k.id===e.target.closest('[data-k]').dataset.k));
  else if(act==='editco') editCompany(c);
}
/* Regions live only in the toolkit (never sent to HubSpot). Each rep shapes their own. */
function regionsModal(){
  const ks=allContacts(); const counts={}; ks.forEach(k=>{ const r=k.region||''; counts[r]=(counts[r]||0)+1; });
  const names=Object.keys(counts).filter(Boolean).sort();
  openModal(`<h3>Your custom lists</h3>
    <p class="muted small">Sort your contacts any way you like: by region, by account type, by show, anything. Lists are yours, only live in the toolkit and never change HubSpot.</p>
    <table class="t">${names.map(r=>`<tr><td><b>${esc(r)}</b> <span class="muted small">${counts[r]} contacts</span></td>
      <td style="text-align:right;white-space:nowrap"><button class="btn sm" data-ren="${esc(r)}">Rename</button> <button class="btn sm red" data-del="${esc(r)}">Delete</button></td></tr>`).join('')}
      ${counts['']?`<tr><td class="muted">Not in a list <span class="small">${counts['']} contacts</span></td><td></td></tr>`:''}</table>
    ${S.lists.length?`<h3 style="margin-top:16px;font-size:14px">Saved filters <span class="small muted" style="font-weight:400">(keep themselves up to date)</span></h3>
    <table class="t">${S.lists.map(l=>`<tr><td><b>${esc(l.name)}</b><div class="small muted">${esc(ruleText(l.rules))}</div></td><td style="text-align:right;white-space:nowrap"><button class="btn sm" data-slren="${l.id}">Rename</button> <button class="btn sm red" data-sldel="${l.id}">Delete</button></td></tr>`).join('')}</table>`:''}
    <p class="small muted" style="margin-top:12px">To make a list that updates itself, use the Filter row in Lists, then Save as a list.</p>
    <h3 style="margin-top:16px;font-size:14px">Add companies to a list</h3>
    <div class="row"><input type="text" id="rg-name" list="rg-list" placeholder="List name, new or existing" class="grow"><datalist id="rg-list">${names.map(r=>`<option value="${esc(r)}">`).join('')}</datalist></div>
    <input type="text" id="rg-q" placeholder="Search companies" style="margin-top:8px">
    <div class="pick" id="rg-pick" style="margin-top:8px;max-height:240px"></div>
    <div class="row" style="margin-top:12px"><button class="btn pri" id="rg-save">Add to list</button><button class="btn" id="rg-x">Close</button><span class="small muted" id="rg-n"></span></div>`);
  const picked=new Set();
  const draw=()=>{ const q=lc($('rg-q').value);
    $('rg-pick').innerHTML=S.cos.filter(c=>!q||lc(c.name).includes(q)).map(c=>{ const rs=[...new Set(c.contacts.map(k=>k.region).filter(Boolean))];
      return `<label class="pr"><input type="checkbox" data-co="${c.id}" ${picked.has(c.id)?'checked':''}><span><b>${esc(c.name)}</b></span><span class="e">${rs.length?esc(rs.join(', ')):'Not in a list'}</span></label>`; }).join('');
    $('rg-n').textContent=picked.size?`${picked.size} compan${picked.size>1?'ies':'y'} picked`:''; };
  draw(); $('rg-q').oninput=draw;
  $('rg-pick').onchange=e=>{ const id=e.target.dataset.co; if(!id) return; e.target.checked?picked.add(id):picked.delete(id); draw(); };
  $('rg-x').onclick=closeModal;
  const apply=async(ids,region,msg)=>{ try{ await db.setRegion(ids,region); await loadCompanies(); closeModal(); renderLists(); toast(msg); }catch(e){ toast('Could not save: '+e.message); } };
  $('rg-save').onclick=()=>{ const r=$('rg-name').value.trim(); if(!r){ toast('Type a list name'); return; } if(!picked.size){ toast('Pick at least one company'); return; }
    const ids=S.cos.filter(c=>picked.has(c.id)).flatMap(c=>c.contacts.map(k=>k.id)); apply(ids,r,`${picked.size} compan${picked.size>1?'ies':'y'} added to ${r}`); };
  document.querySelector('.modal').addEventListener('click',e=>{
    const ren=e.target.dataset.ren, del=e.target.dataset.del, slren=e.target.dataset.slren, sldel=e.target.dataset.sldel;
    if(slren){ const l=S.lists.find(x=>x.id===slren); const n=prompt('Rename list to:',l.name); if(!n||!n.trim()) return;
      db.renameList(slren,n.trim()).then(async()=>{ S.lists=await db.savedLists(S.me.id); closeModal(); regionsModal(); }).catch(err=>toast(err.message)); return; }
    if(sldel){ const l=S.lists.find(x=>x.id===sldel); if(!confirm(`Delete the saved filter "${l.name}"? No contacts are touched.`)) return;
      db.deleteList(sldel).then(async()=>{ S.lists=await db.savedLists(S.me.id); closeModal(); regionsModal(); }).catch(err=>toast(err.message)); return; }
    if(ren){ const n=prompt(`Rename "${ren}" to:`,ren); if(!n||!n.trim()||n.trim()===ren) return; apply(ks.filter(k=>k.region===ren).map(k=>k.id),n.trim(),'List renamed'); }
    if(del){ if(!confirm(`Delete the list "${del}"? Its ${counts[del]} contacts stay, just not in a list.`)) return; apply(ks.filter(k=>k.region===del).map(k=>k.id),null,'List deleted'); }
  });
}
function editCompany(c){
  openModal(`<h3>${c?'Edit company':'New company'}</h3>
    <label class="f">Company name</label><input type="text" id="co-name" value="${esc(c?.name||'')}">
    <label class="f">Website domain (optional)</label><input type="text" id="co-dom" placeholder="example.com" value="${esc(c?.domain||'')}">
    <div class="grid2"><div><label class="f">City</label><input type="text" id="co-city" value="${esc(c?coCity(c):'')}"></div><div><label class="f">State</label><input type="text" id="co-state" maxlength="20" placeholder="WI" value="${esc(c?coState(c):'')}"></div></div>
    <div class="row" style="margin-top:14px"><button class="btn pri" id="co-save">Save</button><button class="btn" id="co-x">Cancel</button>
    ${c && !c.in_hubspot?'<button class="btn red" id="co-del" style="margin-left:auto">Delete company</button>':''}</div>`);
  $('co-x').onclick=closeModal;
  $('co-save').onclick=async()=>{
    const name=$('co-name').value.trim(); if(!name){ toast('Enter a name'); return; }
    const dupe=S.cos.find(x=>x.norm_name===normName(name) && x.id!==c?.id);
    if(dupe){ toast(`"${dupe.name}" already exists`); return; }
    let id;
    try{ id=await db.saveCompany({id:c?.id,name,city:normCity($('co-city').value),state:normState($('co-state').value),domain:$('co-dom').value.trim().replace(/^https?:\/\/(www\.)?/,'').replace(/\/.*$/,''),owner_id:S.me.id});
      closeModal(); await loadCompanies(); S.open[id]=true; renderLists(); }catch(e){ toast('Could not save: '+e.message); return; }
    toast('Saved. Updating HubSpot...');
    try{ const r=await db.pushCompany(id); toast(hubspotToast(r),4000); await loadCompanies(); renderLists(); }
    catch(e){ toast('Saved here, but HubSpot did not take it: '+e.message, 6000); }
  };
  if(c && $('co-del')) $('co-del').onclick=async()=>{
    if(!confirm(`Delete ${c.name} and its ${c.contacts.length} contacts? This can't be undone.`)) return;
    try{ await db.deleteCompany(c.id); closeModal(); await loadCompanies(); renderLists(); toast('Deleted'); }catch(e){ toast('Could not delete: '+e.message); }
  };
}
function editContact(c,k){
  const regions=regionsOf(allContacts());
  openModal(`<h3>${k?'Edit contact':'New contact'} · ${esc(c.name)}</h3>
    <div class="grid2">
      <div><label class="f">First name</label><input type="text" id="k-first" value="${esc(k?.first_name||'')}"></div>
      <div><label class="f">Last name</label><input type="text" id="k-last" value="${esc(k?.last_name||'')}"></div>
      <div><label class="f">Email</label><input type="email" id="k-email" value="${esc(k?.email||'')}"></div>
      <div><label class="f">Phone</label><input type="tel" id="k-phone" value="${esc(k?.phone||'')}"></div>
      <div><label class="f">Title</label><input type="text" id="k-title" value="${esc(k?.title||'')}"></div>
      <div><label class="f">City</label><input type="text" id="k-city" value="${esc(k?.city||'')}"></div>
      <div><label class="f">Custom list</label><input type="text" id="k-region" list="k-regions" value="${esc(k?.region||'')}"><datalist id="k-regions">${regions.map(r=>`<option value="${esc(r)}">`).join('')}</datalist></div>
      <div><label class="f">Status</label><select id="k-status" ${k?.hs_dne==='Unsubscribed in HubSpot'?'disabled':''}>${['Active','Left company','Bounced','Do not email',...(/in HubSpot$/.test(k?.status||'')?[k.status]:[])].map(s=>`<option ${s===(k?.status||'Active')?'selected':''}>${s}</option>`).join('')}</select>
        ${k?.hs_dne==='Unsubscribed in HubSpot'?'<div class="small muted">They unsubscribed in HubSpot, so this is locked.</div>':k?.hs_dne==='Bounced in HubSpot'?'<div class="small muted">HubSpot says their email bounced. If you know it works now, set Active.</div>':''}</div>
    </div>
    <label class="f">Notes</label><textarea id="k-notes" rows="2">${esc(k?.notes||'')}</textarea>
    <div class="row" style="margin-top:14px"><button class="btn pri" id="k-save">Save</button><button class="btn" id="k-x">Cancel</button>
    ${k?'<button class="btn red" id="k-del" style="margin-left:auto">Delete</button>':''}</div>`);
  $('k-x').onclick=closeModal;
  $('k-save').onclick=async()=>{
    const row={id:k?.id, company_id:c.id, created_by:S.me.id, first_name:$('k-first').value.trim(), last_name:$('k-last').value.trim(),
      email:$('k-email').value.trim(), phone:$('k-phone').value.trim(), title:$('k-title').value.trim(), city:$('k-city').value.trim(),
      region:$('k-region').value.trim(), status:$('k-status').value, notes:$('k-notes').value.trim()};
    if(!row.first_name && !row.email){ toast('Add at least a name or an email'); return; }
    if(row.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email)){ toast("That email doesn't look right"); return; }
    const same=allContacts().find(x=>x.id!==k?.id && x.email && lc(x.email)===lc(row.email) && lc(fullName(x))===lc([row.first_name,row.last_name].filter(Boolean).join(' ')));
    if(same){ toast(`${fullName(same)||same.email} is already in ${same._co.name}`); return; }
    let id;
    try{ id=await db.saveContact(row); closeModal(); await loadCompanies(); S.open[c.id]=true; renderLists(); }catch(e){ toast('Could not save: '+e.message); return; }
    toast('Saved. Updating HubSpot...');  // new contacts are added to HubSpot, edits update it; blanks and deletes never go
    try{ const r=await db.pushContact(id); toast(hubspotToast(r),4000); await loadCompanies(); renderLists(); }
    catch(e){ toast('Saved here, but HubSpot did not take it: '+e.message, 6000); }
  };
  if(k) $('k-del').onclick=async()=>{ if(!confirm('Delete this contact?')) return;
    try{ await db.deleteContact(k.id); closeModal(); await loadCompanies(); renderLists(); }catch(e){ toast('Could not delete: '+e.message); } };
}

/* ───────── import / export ───────── */
function parseCSV(text){
  const rows=[]; let row=[], cur='', q=false;
  for(let i=0;i<text.length;i++){ const ch=text[i];
    if(q){ if(ch==='"'){ if(text[i+1]==='"'){cur+='"';i++;} else q=false; } else cur+=ch; }
    else if(ch==='"') q=true; else if(ch===','){ row.push(cur); cur=''; }
    else if(ch==='\n'||ch==='\r'){ if(ch==='\r'&&text[i+1]==='\n') i++; row.push(cur); rows.push(row); row=[]; cur=''; }
    else cur+=ch; }
  if(cur||row.length){ row.push(cur); rows.push(row); }
  return rows.filter(r=>r.some(x=>x.trim()));
}
const HEADERS={first_name:['first name','firstname','first'],last_name:['last name','lastname','last'],email:['email','email address','e-mail'],
  company:['company','company name','account','account name'],phone:['phone','phone number','mobile'],title:['title','job title'],
  city:['city'],region:['list','custom list','region','territory','area'],tier:['tier'],status:['status'],notes:['notes','note']};
function rowsFromCSV(text){
  const r=parseCSV(text); if(r.length<2) return [];
  const h=r[0].map(x=>lc(x)); const idx={};
  for(const [k,names] of Object.entries(HEADERS)) idx[k]=h.findIndex(x=>names.includes(x));
  return r.slice(1).map(cols=>{ const o={}; for(const k in idx) o[k]=idx[k]>=0?(cols[idx[k]]||'').trim():''; return o; });
}
function rowsFromOldBuilder(){
  try{ const d=JSON.parse(localStorage.getItem('mailmerge_contacts_v1')||'null'); if(!d||!d.contacts) return [];
    return d.contacts.map(c=>({first_name:c.firstName||'',last_name:c.lastName||'',email:c.email||'',company:c.company||'',phone:c.phone||'',
      title:c.title||'',city:c.city||'',region:c.region||'',tier:c.tier||'',status:c.status||'Active',notes:c.notes||''})); }catch(e){ return []; }
}
async function importRows(rows){
  // merge: same email + same name = same person (skip). Different name on same email = shared inbox (keep).
  const have=new Set(allContacts().map(k=>lc(k.email)+'|'+lc(fullName(k))));
  const coByNorm={}; S.cos.forEach(c=>coByNorm[c.norm_name]=c);
  let added=0, skipped=0, noCo=0; const toInsert=[];
  for(const r of rows){
    const name=(r.company||'').trim(); if(!name){ noCo++; continue; }
    const key=lc(r.email)+'|'+lc([r.first_name,r.last_name].filter(Boolean).join(' '));
    if(!r.email && !r.first_name){ skipped++; continue; }
    if(have.has(key)){ skipped++; continue; }
    have.add(key);
    const n=normName(name);
    if(!coByNorm[n]){ const id=await db.saveCompany({name,owner_id:S.me.id}); coByNorm[n]={id,name,norm_name:n}; }
    toInsert.push({company_id:coByNorm[n].id, created_by:S.me.id, first_name:r.first_name||null, last_name:r.last_name||null,
      email:r.email?lc(r.email):null, phone:r.phone||null, title:r.title||null, city:r.city||null, region:r.region||null,
      tier:r.tier||null, status:r.status||'Active', notes:r.notes||null});
    added++;
  }
  await db.insertContacts(toInsert);
  await loadCompanies();
  return {added,skipped,noCo};
}
function exportCSV(){
  const cols=['First Name','Last Name','Email','Company','Phone','Title','City','List','Tier','Status','Notes'];
  const q=v=>{ v=String(v??''); return /[",\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v; };
  const lines=[cols.join(',')].concat(allContacts().map(k=>[k.first_name,k.last_name,k.email,k._co.name,k.phone,k.title,k.city,k.region,k.tier,k.status,k.notes].map(q).join(',')));
  const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([lines.join('\n')],{type:'text/csv'}));
  a.download=`SBP contacts ${today()}.csv`; a.click();
}
function importExportModal(){
  const old=rowsFromOldBuilder(); const ro=readOnly();
  openModal(`<h3>Export</h3>
    <p class="muted small">Contacts come in from HubSpot. Anyone you add with + Contact in Lists goes into HubSpot too.</p>
    <div class="card" style="margin:10px 0"><b>Export</b><div class="muted small">Download ${ro?'these':'your'} contacts as a CSV.</div><button class="btn sm" id="ie-exp" style="margin-top:8px">Download CSV</button></div>
    <p class="small" id="ie-msg"></p>
    <div class="row"><button class="btn" id="ie-x">Close</button></div>`);
  $('ie-x').onclick=closeModal; $('ie-exp').onclick=exportCSV;
}


/* ───────── COMPOSE ───────── */
const MERGE=[['First','{{First}}'],['Last','{{Last}}'],['Company','{{Company}}']];
async function renderCompose(){
  if(readOnly()){ S.viewOwner=S.me.id; await loadCompanies(); }
  const C=S.compose;
  const inboxes=sendableInboxes(), regions=[...new Set(inboxes.flatMap(b=>b.regions))].sort();
  const hasNoRegion=inboxes.some(b=>!b.regions.length);
  const chosen=inboxes.filter(b=>inboxOn(b)), nShared=chosen.filter(b=>b.people.length>1).length;
  const q=lc(C.q);
  const listed=inboxes.filter(b=> q ? (lc(b.co).includes(q)||lc(b.email).includes(q)||b.people.some(k=>lc(fullName(k)).includes(q))) : (inRegion(b)||C.extra.has(b.email)));
  const chip=(key,label)=>`<button class="btn sm ${C.regions.has(key)?'pri':''}" data-region="${esc(key)}">${esc(label)}</button>`;
  $('panel').innerHTML=`
    <div class="card"><h3>1. Who gets it</h3>
      <div class="small muted" style="margin-bottom:6px">Pick one or more custom lists. Everyone in them is included.</div>
      <div class="row" id="cp-regions">${chip('__all','All my contacts')}${regions.map(r=>chip(r,r)).join('')}${hasNoRegion?chip('__none','Not in a list'):''}</div>
      ${S.lists.length?`<div class="small muted" style="margin:10px 0 6px">Saved filters (always current):</div><div class="row" id="cp-saved">${S.lists.map(l=>chip('sl:'+l.id,l.name)).join('')}</div>`:''}
      ${(()=>{ const sk=allContacts().filter(k=>k.email && /in HubSpot$/.test(k.status||'') && k.status!=='Removed in HubSpot' && inRegion({regions:k.region?[k.region]:[],people:[k]})).length;
        return sk?`<div class="small muted" style="margin-top:10px">${sk} contact${sk===1?' is':'s are'} left out because HubSpot marks them unsubscribed or bounced.</div>`:''; })()}
      <div class="banner info" style="margin:12px 0 0"><b id="cp-count">${chosen.length}</b> email address${chosen.length===1?'':'es'} selected${nShared?`, including ${nShared} shared inbox${nShared>1?'es':''}. You'll pick names for those in step 3`:''}.
        <a href="#" id="cp-toggle" style="margin-left:6px">${C.showList?'Hide list':'Review list or remove someone'}</a></div>
      ${C.showList?`<div class="row" style="margin:10px 0 8px"><input type="text" id="cp-q" class="grow" placeholder="Search to find or add anyone, even outside these lists" value="${esc(C.q)}">
        <button class="btn sm" id="cp-selall">Select all</button><button class="btn sm" id="cp-deselall">Deselect all</button></div>
      <div class="pick" id="cp-pick">${listed.map(b=>`<label class="pr"><input type="checkbox" data-email="${esc(b.email)}" ${inboxOn(b)?'checked':''}>
        <span><b>${esc(b.co)}</b> · ${b.people.length>1?`<span class="pill">Shared · ${b.people.length}</span> ${esc(b.people.map(k=>fullName(k)||'(no name)').join(', '))}`:esc(fullName(b.people[0])||'(no name)')}</span>
        <span class="e">${esc(b.email)}${b.regions.length?` · ${esc(b.regions.join(', '))}`:''}</span></label>`).join('')||'<div class="pr muted">Nobody here yet. Pick a list above, or search.</div>'}</div>`:''}
      <div class="small muted" style="margin-top:6px">Contacts with no email or not Active are left out.</div>
    </div>
    <div class="card"><h3 class="row">2. Write the email <span class="small muted" style="font-weight:400">Saved on this device as you type</span><button class="btn sm" id="cp-new" style="margin-left:auto">New email</button></h3>
      <label class="f">Subject</label>
      <div class="row" style="flex-wrap:nowrap"><input type="text" id="cp-subj" class="grow" value="${esc(C.subject)}" placeholder="e.g. December pricing for {{Company}}">
        <span class="row" id="subj-mf" style="flex-wrap:nowrap;gap:4px">${MERGE.map(([l,t])=>`<button class="btn sm" data-merge="${t}" style="color:var(--blue)">+ ${l}</button>`).join('')}</span></div>
      <label class="f">Body</label>
      <div class="toolbar" id="tb">
        <select id="tb-font" title="Font">${FONTS.map(f=>`<option value="${f}">${f.split(',')[0]}</option>`).join('')}</select>
        <select id="tb-size" title="Size">${SIZES.map(z=>`<option value="${z}" ${z===15?'selected':''}>${z}</option>`).join('')}</select>
        <span class="colors">${COLORS.map(c=>`<button data-color="${c}" title="${c}" style="background:${c}"></button>`).join('')}<label class="cpick" title="Any color"><input type="color" id="tb-color" value="#185FA5">+</label></span>
        <span class="sep"></span>
        <button data-cmd="bold" title="Bold"><b>B</b></button><button data-cmd="italic" title="Italic"><i>I</i></button><button data-cmd="underline" title="Underline"><u>U</u></button>
        <span class="sep"></span>
        <button data-cmd="justifyLeft" title="Align left">${ICON.left}</button><button data-cmd="justifyCenter" title="Center">${ICON.center}</button><button data-cmd="justifyRight" title="Align right">${ICON.right}</button>
        <button data-cmd="insertUnorderedList" title="Bullets">${ICON.bullets}</button><button data-cmd="insertOrderedList" title="Numbered list">${ICON.numbers}</button>
        <button data-cmd="outdent" title="Move left">${ICON.outdent}</button><button data-cmd="indent" title="Move right">${ICON.indent}</button>
        <span class="sep"></span>
        <button data-cmd="link" title="Link">${ICON.link}</button>
        <button data-cmd="picture" class="wide" title="Put a picture in the body">${ICON.polaroid} Picture in body</button>
        <button data-cmd="attach" class="wide" title="Attach a file">${ICON.clip} Attach file</button>
        <span class="sep"></span>${MERGE.map(([l,t])=>`<button class="mf" data-merge="${t}">+ ${l}</button>`).join('')}
      </div>
      <div class="edwrap" id="edwrap"><div id="editor" contenteditable="true">${C.html||'<p>Hello {{First}},</p><p><br></p>'}</div><div id="imgbox" class="hidden"><div class="imgbar"><button data-w="200">Small</button><button data-w="400">Medium</button><button data-w="600">Best fit</button><button data-w="orig">Original</button><button data-w="del" class="del">Remove</button></div><div class="handle" id="imghandle"></div></div></div>
      <input type="file" id="cp-img" accept="image/*" class="hidden"><input type="file" id="cp-file" multiple class="hidden">
      <div class="small muted" style="margin-top:6px">Click a picture to resize it. Drag the corner, or pick a size. Your signature is added at the bottom automatically.</div>
      <div id="cp-files"></div>
      <div class="sigprev">${sigHTML(S.me)}</div>
    </div>
    <div class="card"><h3>3. Check names</h3><div id="cp-checks"></div></div>
    <div class="sizebar" id="cp-size"></div>
    <div class="card"><h3>4. Generate</h3>
      <div id="cp-ready" class="small"></div>
      <button class="btn pri" id="cp-gen" style="margin-top:8px">Generate script</button>
      <div class="small muted" style="margin-top:12px">
        <div class="step"><b>1</b><span>Double-click the downloaded file. It opens in Script Editor. Press the Run button (▶).</span></div>
        <div class="step"><b>2</b><span>It makes 2 test drafts in Outlook: the first contact, and one from a different company. Check both.</span></div>
        <div class="step"><b>3</b><span>Click Send all, or Cancel. The test drafts are deleted either way.</span></div>
        <div class="step"><b>!</b><span>First time only: if your Mac asks to let Script Editor control Microsoft Outlook, click Allow. Needs Legacy Outlook.</span></div>
      </div>
    </div>
    <div class="card"><h3>My recent sends</h3><div id="cp-log" class="small muted">Loading...</div></div>`;
  drawMyLog();
  if($('cp-saved')) $('cp-saved').onclick=e=>$('cp-regions').onclick(e);
  $('cp-regions').onclick=e=>{ const b=e.target.closest('[data-region]'); if(!b) return; saveDraft(); const k=b.dataset.region;
    if(k==='__all'){ C.regions=C.regions.has('__all')?new Set():new Set(['__all']); }
    else { C.regions.delete('__all'); C.regions.has(k)?C.regions.delete(k):C.regions.add(k); }
    C.off.clear(); storeDraft(); renderCompose(); };
  $('cp-toggle').onclick=e=>{ e.preventDefault(); saveDraft(); C.showList=!C.showList; renderCompose(); };
  if($('cp-q')) $('cp-q').oninput=e=>{ C.q=e.target.value; saveDraft(); const p=e.target.selectionStart; renderCompose().then(()=>{ $('cp-q').focus(); $('cp-q').setSelectionRange(p,p); }); };
  const setShown=on=>{ saveDraft(); listed.forEach(b=>{ if(on){ C.off.delete(b.email); if(!inRegion(b)) C.extra.add(b.email); } else { C.off.add(b.email); C.extra.delete(b.email); } }); storeDraft(); renderCompose(); };
  if($('cp-selall')) $('cp-selall').onclick=()=>setShown(true);
  if($('cp-deselall')) $('cp-deselall').onclick=()=>setShown(false);
  if($('cp-pick')) $('cp-pick').onchange=e=>{ const em=e.target.dataset.email; if(!em) return; const b=inboxes.find(x=>x.email===em);
    if(e.target.checked){ C.off.delete(em); if(!inRegion(b)) C.extra.add(em); } else { C.off.add(em); C.extra.delete(em); }
    const n=inboxes.filter(inboxOn).length; $('cp-count').textContent=n; drawChecks(); storeDraft(); };
  $('cp-subj').oninput=e=>{ C.subject=e.target.value; drawChecks(); storeDraft(); };
  $('subj-mf').addEventListener('mousedown',e=>e.preventDefault());
  $('subj-mf').onclick=e=>{ const b=e.target.closest('[data-merge]'); if(!b) return; const inp=$('cp-subj');
    const st=inp.selectionStart??inp.value.length, en=inp.selectionEnd??st, t=b.dataset.merge;
    inp.value=inp.value.slice(0,st)+t+inp.value.slice(en); inp.focus(); inp.setSelectionRange(st+t.length,st+t.length);
    C.subject=inp.value; drawChecks(); storeDraft(); };
  $('cp-new').onclick=()=>{ if(confirm('Clear this email and start a new one?')) clearDraft(); };
  setupEditor();
  $('cp-gen').onclick=generate;
  if(!Object.keys(C.lastPicks).length){ try{ (await db.picks(S.me.id)).forEach(p=>C.lastPicks[p.email]=p.contact_ids||[]); }catch(e){} }
  drawChecks();
}
const FONTS=['Arial, Helvetica, sans-serif','Calibri, Arial, sans-serif','Verdana, Geneva, sans-serif','Tahoma, Geneva, sans-serif','Trebuchet MS, Arial, sans-serif','Georgia, serif','Times New Roman, Times, serif','Courier New, monospace'];
const SIZES=[10,11,12,13,14,15,16,18,20,24,28,32];
const COLORS=['#1F2933','#185FA5','#0C447C','#C33A3A','#0F6B4F','#D4691F','#8A8A8A'];
const sv=d=>`<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON={
  left:sv('<path d="M2 3h12M2 6.5h8M2 10h12M2 13.5h8"/>'),
  center:sv('<path d="M2 3h12M4 6.5h8M2 10h12M4 13.5h8"/>'),
  right:sv('<path d="M2 3h12M6 6.5h8M2 10h12M6 13.5h8"/>'),
  bullets:sv('<circle cx="2.5" cy="4" r=".9" fill="currentColor"/><circle cx="2.5" cy="8" r=".9" fill="currentColor"/><circle cx="2.5" cy="12" r=".9" fill="currentColor"/><path d="M6 4h8M6 8h8M6 12h8"/>'),
  numbers:sv('<path d="M6 4h8M6 8h8M6 12h8"/><text x="0.5" y="5.5" font-size="5" fill="currentColor" stroke="none">1</text><text x="0.5" y="9.5" font-size="5" fill="currentColor" stroke="none">2</text><text x="0.5" y="13.5" font-size="5" fill="currentColor" stroke="none">3</text>'),
  indent:sv('<path d="M7 3h7M7 6.5h7M7 10h7M2 13.5h12M2 5l3 2.5L2 10"/>'),
  outdent:sv('<path d="M7 3h7M7 6.5h7M7 10h7M2 13.5h12M5 5L2 7.5 5 10"/>'),
  link:sv('<path d="M6.5 9.5l3-3M7 4.5l1.3-1.3a2.5 2.5 0 013.5 3.5L10.5 8M9 11.5l-1.3 1.3a2.5 2.5 0 01-3.5-3.5L5.5 8"/>'),
  polaroid:sv('<rect x="2" y="1.5" width="12" height="13" rx="1.2"/><rect x="4" y="3.5" width="8" height="7" rx=".5"/><path d="M4.5 10l2.3-2.6 1.7 1.8 1.2-1.2 1.8 2"/>'),
  clip:sv('<path d="M10.5 4.5L5.8 9.2a1.3 1.3 0 001.8 1.8l5-5a2.6 2.6 0 00-3.7-3.7l-5 5a3.9 3.9 0 005.5 5.5l4.3-4.3"/>'),
};
let savedRange=null;
function setupEditor(){
  const C=S.compose, ed=$('editor');
  document.execCommand('styleWithCSS',false,true);
  savedRange=null;
  if(!window._selHooked){ window._selHooked=true; document.addEventListener('selectionchange',()=>{ const e2=$('editor'); const sel=getSelection(); if(e2 && sel.rangeCount && e2.contains(sel.anchorNode)) savedRange=sel.getRangeAt(0).cloneRange(); }); }
  const grab=()=>{ const sel=getSelection(); if(sel.rangeCount && ed.contains(sel.anchorNode)) savedRange=sel.getRangeAt(0).cloneRange(); };
  ed.addEventListener('keyup',grab); ed.addEventListener('mouseup',grab);
  const restore=()=>{ const sel=getSelection();
    if(sel.rangeCount && ed.contains(sel.anchorNode)){ ed.focus({preventScroll:true}); return; } // selection still in the editor, use it
    ed.focus({preventScroll:true}); if(savedRange){ sel.removeAllRanges(); sel.addRange(savedRange); } };
  const changed=()=>{ C.html=ed.innerHTML; drawChecks(); drawSize(); storeDraft(); };
  ed.addEventListener('input',changed);
  ed.addEventListener('paste',e=>{ e.preventDefault(); const t=(e.clipboardData||window.clipboardData).getData('text/plain');
    document.execCommand('insertHTML',false,esc(t).replace(/\r?\n/g,'<br>')); });
  const tb=$('tb');
  tb.addEventListener('mousedown',e=>{ if(e.target.closest('button')) e.preventDefault(); }); // keep the text selection
  tb.onclick=e=>{
    const b=e.target.closest('button'); if(!b) return; e.preventDefault();
    if(b.dataset.color){ restore(); document.execCommand('foreColor',false,b.dataset.color); return changed(); }
    const cmd=b.dataset.cmd;
    if(b.dataset.merge){ restore(); document.execCommand('insertText',false,b.dataset.merge); }
    else if(cmd==='link'){ const u=prompt('Link address (https://...)'); restore(); if(u) document.execCommand('createLink',false,/^https?:|^mailto:/.test(u)?u:'https://'+u); }
    else if(cmd==='picture'){ $('cp-img').click(); return; }
    else if(cmd==='attach'){ $('cp-file').click(); return; }
    else if((cmd==='indent'||cmd==='outdent') && (restore(), listItemAtCaret(ed))){ nestListItem(ed, cmd==='indent'); }
    else if(cmd){ restore(); document.execCommand(cmd,false,null); }
    changed();
  };
  $('tb-font').onchange=e=>{ restore(); document.execCommand('fontName',false,e.target.value); changed(); };
  $('tb-size').onchange=e=>{ restore(); document.execCommand('fontSize',false,'7');
    ed.querySelectorAll('font[size="7"]').forEach(f=>{ const sp=document.createElement('span'); sp.style.fontSize=e.target.value+'px'; sp.innerHTML=f.innerHTML; f.replaceWith(sp); });
    ed.querySelectorAll('span').forEach(sp=>{ if(/xxx-large|-webkit-xxx-large/.test(sp.style.fontSize)) sp.style.fontSize=e.target.value+'px'; });
    changed(); };
  $('tb-color').oninput=e=>{ restore(); document.execCommand('foreColor',false,e.target.value); changed(); };
  $('cp-img').onchange=async e=>{ const f=e.target.files[0]; e.target.value=''; if(!f) return;
    toast('Uploading picture. It takes about a minute to go live.',6000);
    try{ const url=await uploadCompressed(f); restore(); const sl=getSelection(); if(sl.rangeCount && !sl.isCollapsed) sl.collapseToEnd();
      document.execCommand('insertHTML',false,`<img src="${url}" width="600" style="width:600px;max-width:100%;height:auto;border:0" alt="">`);
      changed(); toast('Picture added. Click it to resize.'); }
    catch(err){ toast('Upload failed: '+err.message); } };
  $('cp-file').onchange=async e=>{ const fs=[...e.target.files]; e.target.value='';
    for(const f of fs){
      if(f.size>25*1024*1024){ toast(f.name+' is over 25 MB. Too big to email.',4000); continue; }
      const item={name:f.name,size:f.size,path:null,busy:true}; C.files.push(item); drawFiles();
      try{ item.path=await db.uploadFile(S.me.id,f); item.busy=false; item.at=Date.now(); storeDraft(); }
      catch(err){ C.files=C.files.filter(x=>x!==item); toast('Could not attach '+f.name+': '+err.message,4000); }
      drawFiles();
    } };
  setupImageResize(ed, changed);
  drawFiles();
}
function listItemAtCaret(ed){ const sel=getSelection(); if(!sel.rangeCount) return null; let n=sel.anchorNode;
  while(n && n!==ed){ if(n.nodeName==='LI') return n; n=n.parentNode; } return null; }
function nestListItem(ed, deeper){
  const li=listItemAtCaret(ed); if(!li) return;
  const sel=getSelection(); const sc=sel.rangeCount?sel.getRangeAt(0).startContainer:null, so=sel.rangeCount?sel.getRangeAt(0).startOffset:0;
  const list=li.parentNode;
  if(deeper){
    const prev=li.previousElementSibling; if(!prev||prev.nodeName!=='LI') return; // first bullet can't go under anything
    let sub=[...prev.children].reverse().find(c=>c.nodeName==='UL'||c.nodeName==='OL');
    if(!sub){ sub=document.createElement(list.nodeName); prev.appendChild(sub); }
    sub.appendChild(li);
  } else {
    const parentLi=list.parentNode; if(!parentLi||parentLi.nodeName!=='LI') return; // already at the top level
    const after=[...list.children].slice([...list.children].indexOf(li)+1);
    if(after.length){ let sub=[...li.children].find(c=>c.nodeName===list.nodeName); if(!sub){ sub=document.createElement(list.nodeName); li.appendChild(sub); } after.forEach(x=>sub.appendChild(x)); }
    parentLi.parentNode.insertBefore(li, parentLi.nextSibling);
    if(!list.children.length) list.remove();
  }
  const nr=document.createRange(); // moving the bullet drops the cursor, so put it back where it was
  try{ if(sc && li.contains(sc)) nr.setStart(sc, so); else nr.setStart(li,0); }catch(e){ nr.setStart(li,0); }
  nr.collapse(true); sel.removeAllRanges(); sel.addRange(nr);
}
function fmtMB(b){ return b>=1048576?(b/1048576).toFixed(1)+' MB':Math.max(1,Math.round(b/1024))+' KB'; }
function drawFiles(){
  const C=S.compose, box=$('cp-files'); if(!box) return;
  box.innerHTML=C.files.length?`<div class="files">${C.files.map((f,i)=>`<span class="fchip">${ICON.clip} ${esc(f.name)} <span class="muted">${fmtMB(f.size)}${f.busy?' · uploading':''}</span><button data-rm="${i}" title="Remove">×</button></span>`).join('')}</div>`:'';
  box.onclick=e=>{ const b=e.target.closest('[data-rm]'); if(!b) return; C.files.splice(+b.dataset.rm,1); drawFiles(); storeDraft(); };
  drawSize(); drawReady();
}
function emailBytes(){
  const C=S.compose; const html=(C.html||'')+sigHTML(S.me);
  const body=new Blob([html]).size*1.1;
  const att=C.files.reduce((a,f)=>a+f.size,0)*1.37; // files grow about a third when packed into an email
  return {total:body+att, att, body};
}
function drawSize(){
  const box=$('cp-size'); if(!box) return; const {total}=emailBytes(); const mb=total/1048576;
  const cls=mb>25?'err':mb>10?'warn':'ok';
  box.className='sizebar '+cls;
  box.innerHTML=`<b>Email size: ${fmtMB(total)}</b> <span>${mb>25?'Too big. Microsoft blocks emails over about 25 MB of files. Remove an attachment.':mb>10?'Heavy. Over 10 MB is slow to send to a whole list. A link is better for big files.':'Good.'} Pictures in the body are linked, so they barely add to the size.</span>`;
}
function setupImageResize(ed, changed){
  const box=$('imgbox'), wrap=$('edwrap'); let img=null;
  const place=()=>{ if(!img||!ed.contains(img)){ box.classList.add('hidden'); img=null; return; }
    const w=wrap.getBoundingClientRect(), r=img.getBoundingClientRect();
    Object.assign(box.style,{left:(r.left-w.left)+'px',top:(r.top-w.top)+'px',width:r.width+'px',height:r.height+'px'}); box.classList.remove('hidden'); };
  const setW=n=>{ n=Math.round(Math.max(60,Math.min(n,1200))); img.setAttribute('width',n); img.style.width=n+'px'; img.style.maxWidth='100%'; img.style.height='auto'; img.removeAttribute('height'); place(); changed(); };
  ed.addEventListener('click',e=>{ if(e.target.tagName==='IMG'){ img=e.target; place(); } else { img=null; box.classList.add('hidden'); } });
  ed.addEventListener('input',place); ed.addEventListener('scroll',place); window.addEventListener('resize',place);
  box.querySelector('.imgbar').onclick=e=>{ const b=e.target.closest('button'); if(!b||!img) return; e.preventDefault();
    const v=b.dataset.w;
    if(v==='del'){ img.remove(); img=null; box.classList.add('hidden'); changed(); return; }
    if(v==='orig'){ setW(img.naturalWidth||600); return; }
    setW(+v); };
  const h=$('imghandle');
  h.addEventListener('pointerdown',e=>{ if(!img) return; e.preventDefault(); h.setPointerCapture(e.pointerId);
    const x0=e.clientX, w0=img.getBoundingClientRect().width, max=ed.clientWidth-24;
    const mv=ev=>{ const n=Math.min(w0+(ev.clientX-x0), max); setW(n); };
    const up=()=>{ h.removeEventListener('pointermove',mv); h.removeEventListener('pointerup',up); };
    h.addEventListener('pointermove',mv); h.addEventListener('pointerup',up); });
}
function saveDraft(){ const ed=$('editor'); if(ed) S.compose.html=ed.innerHTML; const s=$('cp-subj'); if(s) S.compose.subject=s.value; storeDraft(); }
const draftKey=()=>'sbpmail_draft_'+(S.me?S.me.id:'x');
let draftTimer=null;
function storeDraft(){ clearTimeout(draftTimer); draftTimer=setTimeout(()=>{ try{
  const C=S.compose;
  localStorage.setItem(draftKey(), JSON.stringify({subject:C.subject, html:C.html, fallback:C.fallback, regions:[...C.regions], off:[...C.off], extra:[...C.extra],
    files:C.files.filter(f=>!f.busy && f.path).map(f=>({name:f.name,size:f.size,path:f.path,at:f.at||Date.now()})), savedAt:Date.now()}));
}catch(e){} }, 400); }
function loadDraft(){ try{
  const d=JSON.parse(localStorage.getItem(draftKey())||'null'); if(!d) return; const C=S.compose;
  C.subject=d.subject||''; C.html=d.html||''; C.fallback=d.fallback||'';
  C.regions=new Set(d.regions||[]); C.off=new Set(d.off||[]); C.extra=new Set(d.extra||[]);
  C.files=(d.files||[]).filter(f=>Date.now()-(f.at||0) < (FILE_DAYS*864e5 - 36e5)); // drop files about to be cleaned up
}catch(e){} }
function clearDraft(){ try{ localStorage.removeItem(draftKey()); }catch(e){}
  Object.assign(S.compose,{subject:'',html:'',fallback:'',files:[],regions:new Set(),off:new Set(),extra:new Set(),inboxPick:{},q:'',showList:false}); renderCompose(); toast('Started a new email'); }

async function uploadCompressed(file){
  const img=await new Promise((res,rej)=>{ const i=new Image(); i.onload=()=>res(i); i.onerror=()=>rej(new Error('not an image')); i.src=URL.createObjectURL(file); });
  const max=1200, sc=Math.min(1,max/img.naturalWidth);
  const c=document.createElement('canvas'); c.width=Math.round(img.naturalWidth*sc); c.height=Math.round(img.naturalHeight*sc);
  const x=c.getContext('2d'); const png=/png$/i.test(file.type) && file.size<400000;
  if(!png){ x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height); }
  x.drawImage(img,0,0,c.width,c.height);
  const blob=await new Promise(r=>c.toBlob(r, png?'image/png':'image/jpeg', 0.75));
  return await db.uploadImage(S.me.id, blob, png?'png':'jpg');
}

async function drawMyLog(){
  const box=$('cp-log'); if(!box) return; let camps=[];
  try{ camps=(await db.campaigns()).filter(c=>c.rep_id===S.me.id).slice(0,8); }catch(e){ box.textContent='Could not load.'; return; }
  if(!$('cp-log')) return;
  box.innerHTML=camps.length?`<table class="t">${camps.map(c=>`<tr><td>${new Date(c.created_at).toLocaleString()}</td><td>${esc(c.subject)}</td><td>${c.recipient_count} emails</td>
    <td style="text-align:right">${c.unmarked_at?'Unmarked':c.recipient_ids?.length?`<button class="btn sm" data-unmark="${c.id}">Cancelled? Unmark</button>`:''}</td></tr>`).join('')}</table>
    <div style="margin-top:6px">If you cancelled a script, Unmark puts those people back in "not contacted".</div>`:'No sends yet.';
  box.onclick=async e=>{ const id=e.target.dataset.unmark; if(!id) return;
    if(!confirm('Did you cancel this send? This puts those people back in "not contacted". Only do this if the emails did not go out.')) return;
    try{ const n=await db.unmarkCampaign(id); await loadCompanies(); toast(`${n} contact${n===1?'':'s'} unmarked`); drawMyLog(); }catch(err){ toast('Could not unmark: '+err.message); } };
}

/* recipients are chosen per email address (inbox). Regions pull everyone in; the rep can switch single inboxes off or add extras. */
function sendableInboxes(){
  const by={};
  allContacts().filter(k=>k.email && (!k.status||k.status==='Active')).forEach(k=>{
    const b=by[k.email]||(by[k.email]={email:k.email, co:k._co.name, people:[], regions:[]});
    b.people.push(k); if(k.region && !b.regions.includes(k.region)) b.regions.push(k.region);
  });
  return Object.values(by).sort((a,b)=>a.co.localeCompare(b.co)||a.email.localeCompare(b.email));
}
function inRegion(b){ const R=S.compose.regions; if(R.has('__all')) return true;
  for(const key of R){ if(key.startsWith('sl:')){ const l=S.lists.find(x=>'sl:'+x.id===key); if(l && b.people.some(k=>matchCompany(k._co,l.rules)&&matchContact(k,l.rules))) return true; } }
  if(!b.regions.length) return R.has('__none'); return b.regions.some(r=>R.has(r)); }
function inboxOn(b){ const C=S.compose; return !C.off.has(b.email) && (inRegion(b) || C.extra.has(b.email)); }
function activeAt(e){ return allContacts().filter(k=>k.email===e && (!k.status||k.status==='Active')); }
function selectedContacts(){ const on=new Set(sendableInboxes().filter(inboxOn).map(b=>b.email)); return allContacts().filter(k=>k.email && on.has(k.email) && (!k.status||k.status==='Active')); }

/* Build the send list: one entry per (email, person). For shared inboxes only the ticked people. */
function buildRecipients(){
  const C=S.compose, sel=selectedContacts(), groups=inboxGroups(sel), out=[], problems=[];
  const sharedEmails=Object.keys(groups).filter(e=>groups[e].length>1 || activeAt(e).length>1);
  Object.keys(groups).forEach(e=>{
    const all=activeAt(e);
    if(all.length>1){
      const ids=C.inboxPick[e]; const picked=all.filter(k=>ids && ids.includes(k.id));
      if(!picked.length) problems.push(`Pick who ${e} is addressed to.`);
      picked.forEach(k=>out.push(k));
    } else out.push(groups[e][0]);
  });
  return {out, sharedEmails, problems};
}

function drawChecks(){
  const C=S.compose; const box=$('cp-checks'); if(!box) return;
  const sel=selectedContacts(); const groups=inboxGroups(sel);
  const shared=Object.keys(groups).filter(e=>activeAt(e).length>1);
  const usesFirst=/\{\{First\}\}/.test((C.html||'')+(C.subject||''));
  let html='';
  if(shared.length){
    html+=`<p class="small muted" style="margin-top:0">These inboxes are shared by more than one person. Tick who gets an email. Each ticked name gets its own email.</p>`;
    shared.forEach(e=>{
      const all=activeAt(e); const ids=C.inboxPick[e]||[];
      const last=(C.lastPicks[e]||[]).map(id=>all.find(k=>k.id===id)).filter(Boolean).map(k=>fullName(k)||'(no name)');
      html+=`<div class="inbox" data-email="${esc(e)}"><div class="hd">${esc(e)} <span class="muted small">· ${esc(all[0]._co.name)}</span></div>
        ${all.map(k=>`<label><input type="checkbox" data-k="${k.id}" ${ids.includes(k.id)?'checked':''}> ${esc(fullName(k)||'(no name)')}</label>`).join('')}
        ${last.length?`<div class="small muted" style="margin-top:4px">Last time: ${esc(last.join(', '))}</div>`:''}</div>`;
    });
  }
  const {out}=buildRecipients();
  const missing=out.filter(k=>!lc(k.first_name)).length;
  if(usesFirst && missing){
    html+=`<div class="banner warn" style="margin-top:8px">${missing} recipient${missing>1?'s have':' has'} no first name. Type what to use instead, or fix them in Lists.
      <input type="text" id="cp-fb" value="${esc(C.fallback)}" placeholder="e.g. there" style="margin-top:6px;max-width:240px"></div>`;
  }
  if(!html) html='<p class="small muted" style="margin:0">Nothing to check. No shared inboxes or missing names in this send.</p>';
  box.innerHTML=html;
  box.querySelectorAll('.inbox input').forEach(cb=>cb.onchange=()=>{
    const e=cb.closest('.inbox').dataset.email; const set=new Set(C.inboxPick[e]||[]);
    cb.checked?set.add(cb.dataset.k):set.delete(cb.dataset.k); C.inboxPick[e]=[...set]; drawReady(); });
  if($('cp-fb')) $('cp-fb').oninput=e=>{ C.fallback=e.target.value; drawReady(); storeDraft(); };
  drawReady();
}
function readiness(){
  const C=S.compose; const {out,problems}=buildRecipients(); const issues=[...problems];
  if(!out.length) issues.unshift('Pick at least one contact.');
  if(!C.subject.trim()) issues.push('Add a subject.');
  const text=($('editor')?.innerText||'').replace(/\{\{\w+\}\}/g,'').trim(); if(!text && !/<img/i.test(C.html||'')) issues.push('Write the email body.');
  const usesFirst=/\{\{First\}\}/.test((C.html||'')+C.subject);
  if(usesFirst && out.some(k=>!lc(k.first_name)) && !C.fallback.trim()) issues.push('Fill in the name to use when first name is blank.');
  if(C.files.some(f=>f.busy)) issues.push('Wait for attachments to finish uploading.');
  if(emailBytes().total>25*1048576) issues.push('The email is too big. Remove an attachment.');
  return {out,issues};
}
function drawReady(){
  const {out,issues}=readiness(); const r=$('cp-ready'); if(!r) return;
  const mins=Math.max(1,Math.round(out.length*SEND_GAP_SECONDS/60));
  r.innerHTML=issues.length?`<div class="banner warn" style="margin:0">${issues.map(esc).join('<br>')}</div>`
    :`<div class="banner info" style="margin:0"><b>${out.length} email${out.length>1?'s':''}</b> ready. Sending takes about ${mins} minute${mins>1?'s':''}. Keep the Mac awake.</div>`;
  $('cp-gen').disabled=!!issues.length;
}

/* ───────── AppleScript generator ───────── */
function asciiHTML(s){ // non-ASCII to HTML entities so the script file stays plain
  return s.replace(/[\u0080-￿]/g,c=>'&#'+c.charCodeAt(0)+';');
}
function asStr(s){ return '"'+String(s??'').replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\r?\n|\r/g,' ')+'"'; }
function plainSubject(s){ return s.replace(/[‘’]/g,"'").replace(/[“”]/g,'"').replace(/[–—]/g,'-'); }
function htmlName(s){ return asciiHTML(esc(s)); }

function orderRecipients(list){ // repeats of the same inbox go to the back so they land minutes apart
  const seen=new Set(), first=[], later=[];
  list.forEach(k=>{ (seen.has(k.email)?later:first).push(k); seen.add(k.email); });
  return first.concat(later);
}
function testIndexes(list){
  if(list.length<=1) return [1];
  const j=list.findIndex(k=>k._co.id!==list[0]._co.id);
  return [1, (j>0?j:1)+1];
}
function buildScript({recips, subject, bodyHTML, files, fallback, repName}){
  const body=asciiHTML(`<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px">${bodyHTML}</div>`);
  const data=recips.map(k=>'{'+[ asStr(htmlName(k.first_name||fallback||'')), asStr(htmlName(k.last_name||'')), asStr(htmlName(k._co.name)),
      asStr(k.email), asStr(fullName(k)||k.email), asStr(k.first_name||fallback||''), asStr(k.last_name||''), asStr(k._co.name)].join(', ')+'}');
  const tests=testIndexes(recips);
  return `-- SBP Mail Toolkit. Made ${new Date().toLocaleString()} for ${repName}.
-- ${recips.length} emails. Needs Legacy Outlook. Press Run (the play button).
-- This file has customer emails in it. Delete it after sending.

property theSubject : ${asStr(plainSubject(subject))}
property theBody : ${asStr(body)}
-- attachments: {file name, download link}. Links stop working ${FILE_DAYS} days after this file was made.
set fileList to {${files.map(f=>'{'+asStr(f.name)+', '+asStr(f.url)+'}').join(', ')}}
property gapSeconds : ${SEND_GAP_SECONDS}
property logBcc : ${asStr(HUBSPOT_BCC)}
property lockPath : "/tmp/sbp-mail-sending.lock"
property staleSeconds : 180

-- each: {first (html), last (html), company (html), email, display name, first, last, company}
set recips to {${data.join(', ')}}
set testIdx to {${tests.join(', ')}}

on replaceText(t, a, b)
	set AppleScript's text item delimiters to a
	set p to text items of t
	set AppleScript's text item delimiters to b
	set t to p as text
	set AppleScript's text item delimiters to ""
	return t
end replaceText

on fillIn(t, r, asHTML)
	if asHTML then
		set t to my replaceText(t, "{{First}}", item 1 of r)
		set t to my replaceText(t, "{{Last}}", item 2 of r)
		set t to my replaceText(t, "{{Company}}", item 3 of r)
	else
		set t to my replaceText(t, "{{First}}", item 6 of r)
		set t to my replaceText(t, "{{Last}}", item 7 of r)
		set t to my replaceText(t, "{{Company}}", item 8 of r)
	end if
	return t
end fillIn

on makeMsg(r, theFiles)
	set b to my fillIn(theBody, r, true)
	set s to my fillIn(theSubject, r, false)
	tell application "Microsoft Outlook"
		set m to make new outgoing message with properties {subject:s, content:b}
		make new recipient at m with properties {email address:{address:(item 4 of r), name:(item 5 of r)}}
		if logBcc is not "" then make new bcc recipient at m with properties {email address:{address:logBcc}}
		repeat with f in theFiles
			make new attachment at m with properties {file:(contents of f)}
		end repeat
	end tell
	return m
end makeMsg

-- one send at a time per Mac, so Outlook never goes over about 20 emails a minute
on tryLock(label)
	try
		do shell script "mkdir " & quoted form of lockPath & " && printf %s " & quoted form of label & " > " & quoted form of (lockPath & "/label")
		return true
	on error
		return false
	end try
end tryLock

on lockAge()
	try
		return (do shell script "echo $(( $(date +%s) - $(stat -f %m " & quoted form of lockPath & ") ))") as integer
	on error
		return -1
	end try
end lockAge

on releaseLock()
	try
		do shell script "rm -rf " & quoted form of lockPath
	end try
end releaseLock

on removeMsgs(msgList)
	repeat with m in msgList
		try
			tell application "Microsoft Outlook" to delete (contents of m)
		end try
	end repeat
end removeMsgs

set total to count of recips
display dialog "Ready to send " & total & " emails." & return & return & "Subject: " & theSubject & return & return & "First I'll make " & (count of testIdx) & " test draft(s) for you to check. Nothing is sent yet." buttons {"Cancel", "Make test drafts"} default button "Make test drafts" with title "SBP Mail Toolkit"

set theFiles to {}
if (count of fileList) > 0 then
	set tmpDir to (POSIX path of (path to temporary items)) & "sbp-mail-" & (do shell script "date +%s") & "/"
	do shell script "mkdir -p " & quoted form of tmpDir
	set n to 0
	repeat with f in fileList
		set n to n + 1
		set fp to tmpDir & n & "/" & (item 1 of f)
		try
			do shell script "mkdir -p " & quoted form of (tmpDir & n) & " && curl -sfL --max-time 120 -o " & quoted form of fp & " " & quoted form of (item 2 of f)
			set end of theFiles to (POSIX file fp) as alias
		on error
			display dialog "Could not download the attachment " & (item 1 of f) & "." & return & return & "The links expire ${FILE_DAYS} days after the script is made. Make a new script in the toolkit." buttons {"OK"} default button "OK" with title "SBP Mail Toolkit"
			return
		end try
	end repeat
end if

-- test drafts
set testMsgs to {}
with timeout of 600 seconds
	repeat with n from 1 to count of testIdx
		set i to item n of testIdx
		set m to my makeMsg(item i of recips, theFiles)
		set end of testMsgs to m
		tell application "Microsoft Outlook" to open m
	end repeat
end timeout

set testNames to ""
repeat with n from 1 to count of testIdx
	set i to item n of testIdx
	set testNames to testNames & return & "  " & (item 5 of (item i of recips)) & " <" & (item 4 of (item i of recips)) & ">"
end repeat

try
	display dialog "Check the test draft(s) Outlook just opened:" & testNames & return & return & "Names, company, images and attachments all right?" & return & return & "Send all " & total & "?" buttons {"Cancel", "Send all " & total} default button "Cancel" cancel button "Cancel" with title "SBP Mail Toolkit"
on error number -128
	my removeMsgs(testMsgs)
	display dialog "Cancelled. Nothing was sent and the test drafts were deleted." buttons {"OK"} default button "OK" with title "SBP Mail Toolkit"
	return
end try
my removeMsgs(testMsgs)

-- wait for any other send on this Mac to finish
repeat
	if my tryLock(theSubject) then exit repeat
	set age to my lockAge()
	if age > staleSeconds then
		my releaseLock() -- the other send stopped without cleaning up
	else if age >= 0 then
		set other to do shell script "cat " & quoted form of (lockPath & "/label") & " 2>/dev/null || echo another send"
		try
			display dialog "Waiting for this send to finish first:" & return & "  " & other & return & return & "Yours (" & theSubject & ") starts on its own right after. You can leave this open." buttons {"Cancel my send", "Keep waiting"} default button "Keep waiting" cancel button "Cancel my send" giving up after 20 with title "SBP Mail Toolkit"
		on error number -128
			display dialog "Cancelled. Nothing was sent." buttons {"OK"} default button "OK" with title "SBP Mail Toolkit"
			return
		end try
	end if
end repeat

-- send
set sentCount to 0
set failed to {}
with timeout of 14400 seconds
	repeat with r in recips
		try
			do shell script "touch " & quoted form of lockPath
			set m to my makeMsg(contents of r, theFiles)
			tell application "Microsoft Outlook" to send m
			set sentCount to sentCount + 1
		on error errText
			set end of failed to (item 4 of r) & " (" & errText & ")"
		end try
		delay gapSeconds
	end repeat
end timeout
my releaseLock()

set msgText to (sentCount as text) & " of " & total & " emails sent."
if (count of failed) > 0 then
	set AppleScript's text item delimiters to return
	set msgText to msgText & return & return & "These did not send:" & return & (failed as text)
	set AppleScript's text item delimiters to ""
end if
set msgText to msgText & return & return & "You can delete this script file now."
display dialog msgText buttons {"OK"} default button "OK" with title "SBP Mail Toolkit"
`;
}

async function generate(){
  saveDraft();
  const {out,issues}=readiness(); if(issues.length){ drawReady(); return; }
  const C=S.compose;
  const recips=orderRecipients(out);
  const html=(C.html||'')+sigHTML(S.me);
  let files=[];
  try{ files=await Promise.all(C.files.map(async f=>({name:f.name, url:await db.signedUrl(f.path, FILE_DAYS*24*3600)}))); }
  catch(e){ toast('Could not get attachment links: '+e.message,4000); return; }
  const script=buildScript({recips, subject:C.subject.trim(), bodyHTML:html, files, fallback:C.fallback.trim(), repName:S.me.full_name});
  const blob=new Blob(['﻿'+script],{type:'text/plain;charset=utf-8'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob);
  const slug=C.subject.replace(/\{\{\w+\}\}/g,'').replace(/[^a-z0-9]+/gi,' ').trim().slice(0,40).replace(/ /g,'-')||'email';
  a.download=`SBP-${today()}-${slug}.applescript`; a.click();
  toast('Script downloaded. Double-click it to open in Script Editor.',4000);
  try{
    const regs=[...S.compose.regions].map(k=>k==='__all'?'All contacts':k==='__none'?'Not in a list':k.startsWith('sl:')?(S.lists.find(l=>'sl:'+l.id===k)?.name||'Saved filter'):k);
    const at=new Date().toISOString(), ids=[...new Set(recips.map(k=>k.id))];
    await db.stampSent(ids,at); await loadCompanies();
    await db.logCampaign({rep_id:S.me.id, subject:C.subject.trim(), list_label:regs.join(', ')||'Hand picked', recipient_count:recips.length, recipient_ids:ids, stamped_at:at});
    drawMyLog();
    const picks=Object.entries(C.inboxPick).filter(([e,ids])=>ids.length).map(([email,contact_ids])=>({rep_id:S.me.id,email,contact_ids,updated_at:new Date().toISOString()}));
    await db.savePicks(picks); picks.forEach(p=>C.lastPicks[p.email]=p.contact_ids);
  }catch(e){ console.warn('log failed',e); }
  C.inboxPick={}; // pick fresh every send
  drawChecks();
}

/* ───────── ADMIN ───────── */
async function drawSyncPanel(){
  const box=$('ad-sync'); if(!box) return;
  const runs=await db.lastSyncs(5), last=runs[0], un=await db.unassigned();
  const ago=d=>{ const m=Math.round((Date.now()-Date.parse(d))/60000); return m<60?m+' min ago':Math.round(m/60)+' hr ago'; };
  const byOwner={}; un.forEach(c=>{ const k=c.hubspot_owner_email||'(no owner in HubSpot)'; byOwner[k]=(byOwner[k]||0)+1; });
  box.innerHTML=`${!last?'<div class="banner info">HubSpot sync has not run yet. It runs every hour, or press Sync now.</div>'
    : last.ok?`<div class="banner info">Last HubSpot sync ${ago(last.ran_at)}: ${last.counts?`${last.counts.companies} companies, ${last.counts.contacts} contacts, ${last.counts.moved} moved, ${last.counts.new_contacts} new contacts, ${last.counts.removed} removed in HubSpot${last.counts.do_not_email!=null?`, ${last.counts.do_not_email} do not email, ${last.counts.no_company} with no company`:''}`:'done'}.</div>`
    : `<div class="banner err"><b>HubSpot sync stopped</b> (${ago(last.ran_at)}): ${esc(last.message||'')}</div>`}
    ${Object.keys(byOwner).length?`<div class="banner warn">${un.length} HubSpot compan${un.length>1?'ies have':'y has'} an owner with no toolkit login, so no rep sees them: ${Object.entries(byOwner).map(([e,n])=>`${esc(e)} (${n})`).join(', ')}. Add a row above if that owner is a rep.</div>`:''}
    <button class="btn pri" id="sync-now">Sync HubSpot now</button> <span class="small muted">Runs on its own every hour.</span>`;
}
async function renderAdmin(){
  $('panel').innerHTML='<div class="card muted">Loading...</div>';
  let profiles,counts,camps,omap;
  try{ [profiles,counts,camps,omap]=await Promise.all([db.allProfiles(),db.allCompanyCounts(),db.campaigns(),db.ownerMap()]); }
  catch(e){ $('panel').innerHTML=`<div class="banner err">Could not load: ${esc(e.message)}</div>`; return; }
  S.profiles=profiles;
  const coOwner={}; counts.cos.forEach(c=>coOwner[c.id]=c.owner_id);
  const per={}; profiles.forEach(p=>per[p.id]={co:0,k:0,nh:0});
  counts.cos.forEach(c=>per[c.owner_id]&&per[c.owner_id].co++);
  counts.ks.forEach(k=>{ const o=per[coOwner[k.company_id]]; if(o){ o.k++; if(!k.in_hubspot) o.nh++; } });
  const pname=id=>{ const p=profiles.find(x=>x.id===id); return p?(p.full_name||p.email):'Unknown'; };
  $('panel').innerHTML=`
    <div class="card"><h3>Reps</h3>
      <table class="t"><tr><th>Rep</th><th>Companies</th><th>Contacts</th>${HUBSPOT_SYNC_LIVE?'<th>Not in HubSpot</th>':''}<th>Role</th><th>Login</th><th></th></tr>
      ${profiles.map(p=>`<tr><td><b>${esc(p.full_name||'(not set up yet)')}</b><div class="small muted">${esc(p.email)}</div></td>
        <td>${per[p.id].co}</td><td>${per[p.id].k}</td>${HUBSPOT_SYNC_LIVE?`<td>${per[p.id].nh}</td>`:''}
        <td>${p.role==='admin'?'<span class="pill">Admin</span>':'Rep'}</td>
        <td>${p.active?'<span class="pill ok">On</span>':'<span class="pill red">Off</span>'}</td>
        <td>${p.id===S.me.id?'':`<button class="btn sm" data-tog="${p.id}">${p.active?'Turn off':'Turn on'}</button> <button class="btn sm" data-view="${p.id}">View lists</button>`}</td></tr>`).join('')}
      </table>
      <p class="small muted">To add a rep: Supabase, then Authentication, then Users, then Add user, then Create new user. Enter their email and a temporary password, and tick Auto Confirm. Give them the password. They pick their own the first time they log in. To reset a password or fully remove someone, do it there too.</p>
    </div>
    <div class="card"><h3>Send log</h3>
      ${camps.length?`<table class="t"><tr><th>When</th><th>Rep</th><th>Subject</th><th>List</th><th>Emails</th><th></th></tr>
      ${camps.map(c=>`<tr><td class="small">${new Date(c.created_at).toLocaleString()}</td><td>${esc(pname(c.rep_id))}</td><td>${esc(c.subject)}</td><td class="small">${esc(c.list_label||'')}</td><td>${c.recipient_count}</td><td class="small">${c.unmarked_at?'Unmarked':c.recipient_ids?.length?`<button class="btn sm" data-unmark="${c.id}">Unmark</button>`:''}</td></tr>`).join('')}</table>
      <p class="small muted">This records when a script was made. Outlook doesn't report back, so it can't confirm the rep ran it.</p>`:'<p class="muted small">No sends yet.</p>'}
    </div>
    <div class="card"><h3>HubSpot owners</h3>
      <p class="small muted">Which HubSpot owner belongs to which rep. Reps whose HubSpot email matches their login are matched on their own. Add a row only for exceptions.</p>
      <table class="t"><tr><th>HubSpot owner email</th><th>Rep</th><th></th></tr>
      ${omap.map(o=>`<tr><td>${esc(o.hubspot_owner_email)}</td><td>${esc(pname(o.profile_id))}</td><td><button class="btn sm red" data-delom="${esc(o.hubspot_owner_email)}">Remove</button></td></tr>`).join('')}
      <tr><td><input type="text" id="om-email" placeholder="owner@pacsurfaces.com"></td><td><select id="om-rep">${profiles.map(p=>`<option value="${p.id}">${esc(p.full_name||p.email)}</option>`).join('')}</select></td><td><button class="btn sm pri" id="om-add">Add</button></td></tr></table>
      <div id="ad-sync" style="margin-top:12px"></div>
    </div>`;
  drawSyncPanel();
  $('panel').onclick=async e=>{
    if(e.target.dataset.unmark){ if(!confirm('Unmark this send? Those people go back to "not contacted". Only if the emails did not go out.')) return;
      try{ const n=await db.unmarkCampaign(e.target.dataset.unmark); toast(`${n} unmarked`); renderAdmin(); }catch(err){ toast(err.message); } return; }
    const t=e.target;
    if(t.id==='sync-now'){ t.disabled=true; t.textContent='Syncing...';
      try{ const before=(await db.lastSyncs(1))[0]?.id; await db.requestSync();
        for(let i=0;i<40;i++){ await new Promise(r=>setTimeout(r,4000)); const l=(await db.lastSyncs(1))[0]; if(l && l.id!==before){ break; } }
      }catch(err){ toast('Could not start the sync: '+err.message,5000); }
      drawSyncPanel(); return; }
    if(t.dataset.tog){ const p=profiles.find(x=>x.id===t.dataset.tog);
      if(!confirm(`${p.active?'Turn off':'Turn on'} ${p.full_name||p.email}?`)) return;
      try{ await db.saveProfile(p.id,{active:!p.active}); renderAdmin(); }catch(err){ toast('Could not change: '+err.message); } }
    else if(t.dataset.view){ S.viewOwner=t.dataset.view; S.open={}; await loadCompanies(); S.tab='lists'; render(); }
    else if(t.dataset.delom){ try{ await db.delOwnerMap(t.dataset.delom); renderAdmin(); }catch(err){ toast(err.message); } }
    else if(t.id==='om-add'){ const em=$('om-email').value.trim(); if(!em.includes('@')){ toast('Enter the HubSpot owner email'); return; }
      try{ await db.setOwnerMap(em,$('om-rep').value); renderAdmin(); }catch(err){ toast(err.message); } }
  };
}

boot();
