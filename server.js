'use strict';
/* WebIntentOS backend: node:http + node:sqlite (Node >= 22.13), no npm dependencies.
   All payment operations are SANDBOX/simulated: no real gateway is contacted. */
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const PORT=+process.env.PORT||3000;
const db=new DatabaseSync(process.env.DB_FILE||path.join(__dirname,'webintentos.db'));
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(username TEXT PRIMARY KEY,role TEXT NOT NULL,salt TEXT NOT NULL,hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS txns(id TEXT PRIMARY KEY,date TEXT,method TEXT,amount INTEGER,merchant TEXT,customer TEXT,gateway TEXT,status TEXT,code TEXT,link_sent INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,text TEXT,by_user TEXT,by_role TEXT,at TEXT,status TEXT,decided_by TEXT);
CREATE TABLE IF NOT EXISTS audit(n INTEGER PRIMARY KEY AUTOINCREMENT,t TEXT,type TEXT,msg TEXT,role TEXT,user TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT);`);

/* ---- roles (mirrors the frontend) ---- */
const PERMS={analyst:['view','logs','export','request'],support:['view','logs','retry','link','request'],admin:['view','logs','export','retry','link','refund','approve','request']};
const RETRYABLE=new Set(['GATEWAY_TIMEOUT','BANK_DOWNTIME']);

/* ---- secrets & users: from env, otherwise generated/stored; never sent to the browser ---- */
let secret=db.prepare("SELECT v FROM meta WHERE k='secret'").get()?.v;
if(!secret){secret=process.env.SESSION_SECRET||crypto.randomBytes(32).toString('hex');db.prepare("INSERT INTO meta VALUES('secret',?)").run(secret)}
const hashPw=(pw,salt)=>crypto.scryptSync(pw,salt,32).toString('hex');
for(const u of Object.keys(PERMS)){
  if(db.prepare('SELECT 1 FROM users WHERE username=?').get(u))continue;
  if(process.env.NODE_ENV==='production'&&!process.env[u.toUpperCase()+'_PASSWORD']){console.error(`FATAL: set ${u.toUpperCase()}_PASSWORD before the first production start (default demo passwords are disabled).`);process.exit(1)}
  if(process.env[u.toUpperCase()+'_PASSWORD']&&process.env[u.toUpperCase()+'_PASSWORD'].length<8){console.error(`FATAL: ${u.toUpperCase()}_PASSWORD must be at least 8 characters.`);process.exit(1)}
  const pw=process.env[u.toUpperCase()+'_PASSWORD']||({analyst:'analyst-demo',support:'support-demo',admin:'admin-demo'})[u],salt=crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(u,u,salt,hashPw(pw,salt));
}

/* ---- seed demo (sandbox) transactions on first run ---- */
function seed(){
  if(db.prepare('SELECT COUNT(*) c FROM txns').get().c)return;
  let a=2026;const rnd=()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296};
  const pick=x=>x[Math.floor(rnd()*x.length)],DAY=864e5,now=Date.now(),sod=new Date().setHours(0,0,0,0);
  const MERCH=['Bluebird Café','Kaveri Electronics','Urban Threads','Metro Cabs','StreamBox','FreshBasket','Nandi Pharmacy','Lakeview Hotels'];
  const NAMES=['Aarav K.','Diya R.','Rohan M.','Meera S.','Karthik N.','Ishita P.','Vikram B.','Ananya G.','Sahil D.','Priya V.','Nikhil T.','Tara H.'];
  const AMT={UPI:[100,4000],Card:[500,25000],NetBanking:[1000,30000],Wallet:[50,2000]};
  const CODES=['ISSUER_DECLINED','CARD_3DS_FAILED','GATEWAY_TIMEOUT','BANK_DOWNTIME','UPI_COLLECT_EXPIRED','RISK_BLOCKED'];
  const compat=(c,m)=>c==='ISSUER_DECLINED'||c==='CARD_3DS_FAILED'?m==='Card':c==='BANK_DOWNTIME'?(m==='NetBanking'||m==='UPI'):c==='UPI_COLLECT_EXPIRED'?m==='UPI':true;
  const stamps=[];
  for(let d=0;d<100;d++){const n=d===0?14:1+Math.floor(rnd()*3+(d<14?2:0));for(let i=0;i<n;i++)stamps.push(d===0?sod+Math.floor(rnd()*(now-sod)):sod-d*DAY+Math.floor(rnd()*DAY))}
  stamps.sort((x,y)=>x-y);
  const list=stamps.map((ts,i)=>{
    const r=rnd(),method=r<.45?'UPI':r<.75?'Card':r<.9?'NetBanking':'Wallet',[lo,hi]=AMT[method],s=rnd();
    return{id:'TXN-'+(10240+i),ts,method,amount:Math.max(10,Math.round((lo+Math.pow(rnd(),2)*(hi-lo))/10)*10),merchant:pick(MERCH),customer:pick(NAMES),gateway:pick(['PG-Razor','PG-Cashline','PG-Northpay']),status:s<.85?'success':s<.96?'failed':s<.985?'pending':'refunded',code:null};
  });
  list.forEach(t=>{if(t.status==='failed'){const ok=CODES.filter(c=>compat(c,t.method));t.code=pick(ok)}});
  const today=list.filter(t=>t.ts>=sod),mm=['Card','UPI','Card','NetBanking','UPI','Card'],cc=['GATEWAY_TIMEOUT','UPI_COLLECT_EXPIRED','ISSUER_DECLINED','BANK_DOWNTIME','RISK_BLOCKED','CARD_3DS_FAILED'],am=[1850,640,4200,7900,2300,12400];
  [0,2,4,6,8,10].forEach((ix,k)=>{const t=today[ix];if(t){t.status='failed';t.method=mm[k];t.code=cc[k];t.amount=Math.max(t.amount,am[k])}});
  const ins=db.prepare('INSERT INTO txns(id,date,method,amount,merchant,customer,gateway,status,code) VALUES(?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');list.forEach(t=>ins.run(t.id,new Date(t.ts).toISOString(),t.method,t.amount,t.merchant,t.customer,t.gateway,t.status,t.status==='failed'?t.code:null));db.exec('COMMIT');
}
seed();

/* ---- helpers ---- */
const AUDIT_TYPES=new Set(['intent','plan','permission','action','verify','failure','recovery','clarify','system']);
const audit=(u,type,msg)=>db.prepare('INSERT INTO audit(t,type,msg,role,user) VALUES(?,?,?,?,?)').run(new Date().toISOString(),type,String(msg).slice(0,500),u.role,u.user);
const txnOut=r=>({id:r.id,date:r.date,method:r.method,amount:r.amount,merchant:r.merchant,customer:r.customer,gateway:r.gateway,status:r.status,code:r.code,linkSent:!!r.link_sent});
const sign=p=>{const b=Buffer.from(JSON.stringify(p)).toString('base64url');return b+'.'+crypto.createHmac('sha256',secret).update(b).digest('base64url')};
function verifyTok(tok){
  const [b,sig]=String(tok||'').split('.');if(!b||!sig)return null;
  const exp=crypto.createHmac('sha256',secret).update(b).digest('base64url');
  if(sig.length!==exp.length||!crypto.timingSafeEqual(Buffer.from(sig),Buffer.from(exp)))return null;
  try{const p=JSON.parse(Buffer.from(b,'base64url'));return p.exp>Date.now()?p:null}catch{return null}
}
class HttpErr extends Error{constructor(s,m){super(m);this.status=s}}
const need=(u,perm)=>{if(!PERMS[u.role].includes(perm)){audit(u,'permission',`Denied by server: ${u.role} attempted an action needing "${perm}"`);throw new HttpErr(403,`Your role (${u.role}) is not allowed to do this. Required permission: ${perm}.`)}};
const confirmed=b=>{if(b.confirmed!==true)throw new HttpErr(400,'This operation needs explicit confirmation (confirmed: true).')};
const getTxn=id=>{if(!/^TXN-\d{4,6}$/.test(id))throw new HttpErr(400,'Invalid transaction ID');const t=db.prepare('SELECT * FROM txns WHERE id=?').get(id);if(!t)throw new HttpErr(404,`No transaction with ID ${id}`);return t};
const attempts=new Map();

/* ---- routes ---- */
const routes=[
 ['POST',/^\/api\/login$/,null,(u,b,m,req)=>{
   const ip=req.socket.remoteAddress,a=attempts.get(ip)||{n:0,t:Date.now()};
   if(Date.now()-a.t>6e4){a.n=0;a.t=Date.now()}
   if(a.n>=8)throw new HttpErr(429,'Too many attempts. Wait a minute and try again.');
   const row=typeof b.username==='string'&&typeof b.password==='string'?db.prepare('SELECT * FROM users WHERE username=?').get(b.username.toLowerCase().trim()):null;
   const ok=row&&crypto.timingSafeEqual(Buffer.from(hashPw(b.password,row.salt)),Buffer.from(row.hash));
   if(!ok){a.n++;attempts.set(ip,a);throw new HttpErr(401,'Incorrect username or password')}
   const user={user:row.username,role:row.role};audit(user,'system','Signed in');
   return{token:sign({...user,exp:Date.now()+8*36e5}),...user};
 }],
 ['GET',/^\/api\/me$/,'any',u=>({user:u.user,role:u.role})],
 ['GET',/^\/api\/state$/,'any',u=>{need(u,'view');return{
   mode:'sandbox',
   txns:db.prepare('SELECT * FROM txns ORDER BY date').all().map(txnOut),
   approvals:db.prepare('SELECT * FROM approvals ORDER BY at DESC').all(),
   audit:db.prepare('SELECT n,t,type,msg,role FROM audit ORDER BY n DESC LIMIT 300').all()}}],
 ['POST',/^\/api\/audit$/,'any',(u,b)=>{if(!AUDIT_TYPES.has(b.type)||typeof b.msg!=='string'||!b.msg.trim())throw new HttpErr(400,'Invalid audit entry');audit(u,b.type,b.msg);return{ok:true}}],
 ['POST',/^\/api\/txns\/([^/]+)\/retry$/,'any',(u,b,m)=>{
   need(u,'retry');confirmed(b);const t=getTxn(m[1]);
   if(t.status!=='failed')throw new HttpErr(409,`${t.id} is ${t.status}, not failed.`);
   if(!RETRYABLE.has(t.code))throw new HttpErr(409,`Retry refused: ${t.code} is not safe to retry. Send a payment link instead.`);
   db.prepare("UPDATE txns SET status='success',code=NULL WHERE id=?").run(t.id);
   audit(u,'action',`[sandbox] Retry of ${t.id} authorised by server (simulated, no real charge)`);return{txn:txnOut(getTxn(t.id)),simulated:true};
 }],
 ['POST',/^\/api\/txns\/([^/]+)\/link$/,'any',(u,b,m)=>{
   need(u,'link');confirmed(b);const t=getTxn(m[1]);
   if(t.status!=='failed'&&t.status!=='pending')throw new HttpErr(409,`${t.id} is ${t.status}; no link is needed.`);
   db.prepare('UPDATE txns SET link_sent=1 WHERE id=?').run(t.id);
   audit(u,'action',`[sandbox] Payment link for ${t.id} recorded (nothing was sent to a real customer)`);return{txn:txnOut(getTxn(t.id)),simulated:true};
 }],
 ['POST',/^\/api\/txns\/([^/]+)\/refund$/,'any',(u,b,m)=>{
   need(u,'refund');confirmed(b);const t=getTxn(m[1]);
   if(t.status!=='success')throw new HttpErr(409,`${t.id} is ${t.status}; only successful payments can be refunded.`);
   db.prepare("UPDATE txns SET status='refunded' WHERE id=?").run(t.id);
   audit(u,'action',`[sandbox] Refund of ${t.amount} INR on ${t.id} (simulated, no real money moved)`);return{txn:txnOut(getTxn(t.id)),simulated:true};
 }],
 ['POST',/^\/api\/approvals$/,'any',(u,b)=>{
   need(u,'request');const text=typeof b.text==='string'?b.text.trim():'';
   if(text.length<3||text.length>300)throw new HttpErr(400,'Request text must be 3 to 300 characters');
   const id='REQ-'+(100+db.prepare('SELECT COUNT(*) c FROM approvals').get().c+1);
   db.prepare("INSERT INTO approvals VALUES(?,?,?,?,?,'pending',NULL)").run(id,text,u.user,u.role,new Date().toISOString());
   audit(u,'action',`Approval ${id} requested`);return{approval:db.prepare('SELECT * FROM approvals WHERE id=?').get(id)};
 }],
 ['POST',/^\/api\/approvals\/([^/]+)\/decide$/,'any',(u,b,m)=>{
   need(u,'approve');if(!['approved','rejected'].includes(b.decision))throw new HttpErr(400,'decision must be approved or rejected');
   const a=db.prepare('SELECT * FROM approvals WHERE id=?').get(m[1]);if(!a)throw new HttpErr(404,'No such request');
   if(a.status!=='pending')throw new HttpErr(409,`${a.id} is already ${a.status}`);
   db.prepare('UPDATE approvals SET status=?,decided_by=? WHERE id=?').run(b.decision,u.user,a.id);
   audit(u,'action',`${a.id} ${b.decision}`);return{approval:db.prepare('SELECT * FROM approvals WHERE id=?').get(a.id)};
 }]
];
const send=(res,s,o)=>{const d=JSON.stringify(o);res.writeHead(s,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(d)};
const INDEX=[path.join(__dirname,'public','index.html'),path.join(__dirname,'index.html'),path.join(process.cwd(),'public','index.html'),path.join(process.cwd(),'index.html')].find(f=>fs.existsSync(f));
if(!INDEX){console.error('FATAL: index.html not found. Put it in ./public/index.html (or next to server.js).');process.exit(1)}
const HEADERS={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
  'Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"};
http.createServer((req,res)=>{
  const url=new URL(req.url,'http://x').pathname;
  if(req.method==='GET'&&url==='/healthz'){try{db.prepare('SELECT 1').get();return send(res,200,{ok:true,mode:'sandbox'})}catch{return send(res,503,{ok:false})}}
  if(req.method==='GET'&&(url==='/'||url==='/index.html'))return fs.readFile(INDEX,(e,d)=>{if(e)return send(res,500,{error:'index.html missing'});res.writeHead(200,{'Content-Type':'text/html; charset=utf-8',...HEADERS});res.end(d)});
  const r=routes.find(r=>r[0]===req.method&&r[1].test(url));
  if(!r)return send(res,url.startsWith('/api/')?404:404,{error:'Not found'});
  let size=0,chunks=[];
  req.on('data',c=>{size+=c.length;if(size>1e5){send(res,413,{error:'Body too large'});req.destroy()}else chunks.push(c)});
  req.on('end',()=>{
    try{
      let u=null;
      if(r[2]==='any'){const m=(req.headers.authorization||'').match(/^Bearer (.+)$/);u=m&&verifyTok(m[1]);if(!u)throw new HttpErr(401,'Please sign in again')}
      let b={};if(chunks.length){try{b=JSON.parse(Buffer.concat(chunks))}catch{throw new HttpErr(400,'Invalid JSON')}}
      if(b===null||typeof b!=='object')throw new HttpErr(400,'Body must be a JSON object');
      send(res,200,r[3](u,b,url.match(r[1]),req));
    }catch(e){if(e instanceof HttpErr)send(res,e.status,{error:e.message});else{console.error(e);send(res,500,{error:'Internal server error'})}}
  });
}).listen(PORT,process.env.HOST||'0.0.0.0',()=>console.log(`WebIntentOS running at http://localhost:${PORT}  (SANDBOX: simulated payments only)  index=${INDEX}`));

process.on('SIGTERM',()=>{try{db.close()}catch{}process.exit(0)});process.on('SIGINT',()=>{try{db.close()}catch{}process.exit(0)});
