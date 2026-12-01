// Zenji evaluation engine v1 — deterministic, integer-only. Shared by the browser (live preview)
// and the server attestation service (authoritative replay + signing).
export const DAY=86400000;
export const RB={version:1,
  tiers:[
    {id:1,name:'$2.5K',size:250000,fee:2500,cap:12500,funded:true},
    {id:2,name:'$5K',size:500000,fee:4500,cap:25000,funded:true},
    {id:3,name:'$10K',size:1000000,fee:8500,cap:50000,funded:true},
    {id:4,name:'$25K',size:2500000,fee:18900,cap:100000,funded:true},
    {id:5,name:'$50K',size:5000000,fee:29900,cap:150000,funded:false},
    {id:6,name:'$100K',size:10000000,fee:49900,cap:250000,funded:false}],
  s1Bps:800,s2Bps:500,dailyBps:500,maxBps:1000,minDays:3,
  splitBps:8000,cycleDays:14,firstPayoutDays:5,minPayout:5000,lifetime:6,consistBps:4000,
  feeSplit:{vault:4500,ops:4000,emergency:1000,taxLegal:500},commitCycles:2,commissionPerLot:700,
  identityAllocationCap:5000000};
export const tierOf=id=>RB.tiers.find(t=>t.id===id);

/* ===================== SHA-256 (sync) ===================== */
const K=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
const enc=new TextEncoder();
export function sha256(str){
  const m=enc.encode(str),l=m.length,n=((l+9+63)>>6)<<6,b=new Uint8Array(n);b.set(m);b[l]=0x80;
  const dv=new DataView(b.buffer);dv.setUint32(n-4,(l*8)>>>0);dv.setUint32(n-8,Math.floor(l/0x20000000));
  const H=new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]),W=new Uint32Array(64);
  const r=(x,k)=>(x>>>k)|(x<<(32-k));
  for(let o=0;o<n;o+=64){
    for(let i=0;i<16;i++)W[i]=dv.getUint32(o+i*4);
    for(let i=16;i<64;i++){const a=W[i-15],c=W[i-2];W[i]=(W[i-16]+(r(a,7)^r(a,18)^(a>>>3))+W[i-7]+(r(c,17)^r(c,19)^(c>>>10)))>>>0}
    let [a,bb,c,d,e,f,g,h]=H;
    for(let i=0;i<64;i++){const t1=(h+(r(e,6)^r(e,11)^r(e,25))+((e&f)^(~e&g))+K[i]+W[i])>>>0,t2=((r(a,2)^r(a,13)^r(a,22))+((a&bb)^(a&c)^(bb&c)))>>>0;h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=bb;bb=a;a=(t1+t2)>>>0}
    H[0]+=a;H[1]+=bb;H[2]+=c;H[3]+=d;H[4]+=e;H[5]+=f;H[6]+=g;H[7]+=h;
  }
  return Array.from(H,x=>x.toString(16).padStart(8,'0')).join('');
}
export const canon=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canon).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
export const RB_HASH=sha256(canon(RB));

/* ===================== EVALUATION ENGINE (deterministic, integers only) ===================== */
export const dayOf=t=>Math.floor(t/DAY);
export const bps=(x,b)=>Math.floor(x*b/10000);
export class Engine{
  constructor(terms){
    const T=tierOf(terms.tier);this.terms=terms;this.tier=T;this.start=T.size;
    this.ph='S1';this.bal=T.size;this.eq=T.size;this.dayRef=T.size;this.day=dayOf(terms.t0);
    this.days=new Set();this.pos={};this.px=null;this.inHash='0'.repeat(64);this.seq=0;this.out=[];this.outage=false;
    this.fStart=0;this.next=0;this.fDays=new Set();this.dayPnl={};this.carry=0;this.paid=0;this.cycleNo=0;this.settle=false;
  }
  trading(){return this.ph==='S1'||this.ph==='S2'||this.ph==='FUNDED'}
  emit(t,kind,rule,v){const d={acct:this.terms.id,seq:this.seq++,t,kind,rule,v,rv:RB.version,terms:this.terms.hash,inputs:this.inHash};this.out.push(d);return d}
  push(ev){
    this.inHash=sha256(this.inHash+canon(ev));
    const before=this.out.length;
    this.advance(ev.t);
    if(ev.k==='px'){if(this.trading()){this.px=ev.p;this.recalc();this.check(ev.t)}}
    else if(ev.k==='open'&&this.trading()){
      const c=ev.lots*RB.commissionPerLot/100;this.bal-=c;this.addDay(-c);
      this.pos[ev.id]={side:ev.side,lots:ev.lots,entry:ev.p};this.px=ev.p;this.days.add(this.day);if(this.ph==='FUNDED')this.fDays.add(this.day);
      this.recalc();this.check(ev.t);
    }
    else if(ev.k==='close'&&this.trading()&&this.pos[ev.id]){
      const p=this.pos[ev.id],pnl=p.side*(ev.p-p.entry)*p.lots;this.bal+=pnl;this.addDay(pnl);delete this.pos[ev.id];this.px=ev.p;this.recalc();
      this.check(ev.t);this.checkTarget(ev.t);
    }
    else if(ev.k==='slot'&&this.ph==='AWAIT_SLOT'){
      this.ph='FUNDED';this.reset();this.fStart=ev.t;this.next=ev.t+RB.cycleDays*DAY;this.fDays=new Set();this.carry=0;this.paid=0;
      this.emit(ev.t,'FUNDED_OPEN','C2-1',{commitment:RB.commitCycles*this.tier.cap,firstCycle:this.next});
    }
    else if(ev.k==='outage'){this.outage=ev.on}
    return this.out.slice(before);
  }
  addDay(x){this.dayPnl[this.day]=(this.dayPnl[this.day]||0)+x}
  reset(){this.bal=this.start;this.eq=this.start;this.dayRef=this.start;this.days=new Set();this.dayPnl={};this.pos={}}
  recalc(){let f=0;for(const id in this.pos){const p=this.pos[id];f+=p.side*(this.px-p.entry)*p.lots}this.eq=this.bal+f}
  floors(){return{daily:this.dayRef-bps(this.dayRef,RB.dailyBps),max:this.start-bps(this.start,RB.maxBps)}}
  check(t){
    if(!this.trading()||this.outage)return;
    const f=this.floors();
    if(this.eq<f.daily)this.fail(t,'R1-DAILY-LOSS',{equity:this.eq,floor:f.daily,dayRef:this.dayRef});
    else if(this.eq<f.max)this.fail(t,'R2-MAX-LOSS',{equity:this.eq,floor:f.max,start:this.start});
  }
  fail(t,rule,v){
    for(const id in this.pos){const p=this.pos[id],pnl=p.side*(this.px-p.entry)*p.lots;this.bal+=pnl;this.addDay(pnl)}
    this.pos={};this.eq=this.bal;const wasFunded=this.ph==='FUNDED';this.ph='FAILED';
    if(wasFunded&&this.carry>0)this.settle=true;
    this.emit(t,'FAIL',rule,Object.assign(v,{stage:wasFunded?'FUNDED':'EVALUATION',carryOwed:this.carry}));
  }
  checkTarget(t){
    if((this.ph!=='S1'&&this.ph!=='S2')||Object.keys(this.pos).length)return;
    const tb=this.ph==='S1'?RB.s1Bps:RB.s2Bps,target=this.start+bps(this.start,tb);
    if(this.bal>=target&&this.days.size>=RB.minDays){
      if(this.ph==='S1'){this.emit(t,'STAGE1_PASS','R3-TARGET',{balance:this.bal,target,tradingDays:this.days.size});this.ph='S2';this.reset()}
      else{this.emit(t,'STAGE2_PASS','R3-TARGET',{balance:this.bal,target,tradingDays:this.days.size,slotRequest:true});this.ph='AWAIT_SLOT'}
    }
  }
  advance(t){
    for(;;){
      const roll=(this.day+1)*DAY,cyc=(this.ph==='FUNDED'||(this.ph==='FAILED'&&this.settle))?this.next:Infinity;
      const nxt=Math.min(roll,cyc);if(nxt>t)break;
      if(cyc<=roll)this.cycle(cyc);
      else{this.emit(roll,'SNAPSHOT','AT-1',{day:new Date(this.day*DAY).toISOString().slice(0,10),balance:this.bal,equity:this.eq});
        this.dayRef=Math.max(this.bal,this.eq);this.day++}
    }
  }
  cycle(tc){
    const cap=this.tier.cap;this.next=tc+RB.cycleDays*DAY;
    if(this.ph==='FAILED'){let pay=Math.min(this.carry,cap);if(pay<RB.minPayout)pay=0;
      this.emit(tc,'SETTLEMENT','P7-CLOSE-SETTLE',{carryIn:this.carry,payable:pay,forfeited:this.carry-pay,cap});this.carry=0;this.settle=false;return}
    const n=++this.cycleNo,profit=this.bal-this.start,eligible=this.paid>0||this.fDays.size>=RB.firstPayoutDays;
    let maxDay=0;for(const d in this.dayPnl)maxDay=Math.max(maxDay,this.dayPnl[d]);
    const consistent=profit<=0||maxDay*10000<=profit*RB.consistBps;
    let share=0,firm=0;
    if(eligible&&profit>0&&consistent){share=bps(profit,RB.splitBps);firm=profit-share;this.bal-=profit;this.eq-=profit;this.dayRef=Math.max(0,this.dayRef-profit);this.dayPnl={}}
    const carryIn=this.carry;let earned=carryIn+share,pay=eligible?Math.min(earned,cap):0;if(pay<RB.minPayout)pay=0;
    this.carry=earned-pay;
    const v={cycle:n,profit,share,firm,carryIn,cap,payable:pay,carryOut:this.carry,fundedDays:this.fDays.size,maxDayPnl:maxDay};
    if(pay>0){this.paid++;v.paidCycles=this.paid;this.emit(tc,'PAYOUT','P1-SPLIT/P2-CAP',v)}
    else{v.reason=!eligible?'P6-FIRST-PAYOUT-DAYS':(profit>0&&!consistent)?'P4-CONSISTENCY':(earned>0?'P3-MIN-PAYOUT':'NO-PROFIT');this.emit(tc,'PAYOUT_SKIPPED',v.reason,v)}
    if(this.paid>=RB.lifetime){this.ph='CLOSED';this.emit(tc,'GRADUATED','P5-LIFETIME',{paidCycles:this.paid,carryForfeited:this.carry,reward:'free evaluation, next tier'});this.carry=0}
  }
}


/* ===================== ON-CHAIN MESSAGE ===================== */
// Decision kinds the Solana program accepts. SNAPSHOT and FUNDED_OPEN stay off-chain.
export const KIND={STAGE1_PASS:1,STAGE2_PASS:2,FAIL:3,PAYOUT:4,PAYOUT_SKIPPED:5,GRADUATED:6,SETTLEMENT:7};
export const MICRO=10000n; // 1 cent = 10,000 micro-USDC
export function carryAfter(d){return d.kind==='FAIL'?(d.v.carryOwed||0):(d.v.carryOut!=null?d.v.carryOut:0)}
export function hexToBytes(h){const u=new Uint8Array(h.length/2);for(let i=0;i<u.length;i++)u[i]=parseInt(h.substr(i*2,2),16);return u}
/** 133-byte message the engine signs and the program verifies:
 *  "ZENJI2" | kind u8 | account[32] | terms[32] | seq u32 | t i64 | amount u64 | cycle u16 | carry u64 | recordHash[32] */
export function encodeMsg(d,acctBytes){
  const m=new Uint8Array(133),dv=new DataView(m.buffer);
  m.set(new TextEncoder().encode('ZENJI2'),0);m[6]=KIND[d.kind];m.set(acctBytes,7);m.set(hexToBytes(d.terms),39);
  dv.setUint32(71,d.seq+1,true);dv.setBigInt64(75,BigInt(d.t),true);
  dv.setBigUint64(83,BigInt(d.v.payable||0)*MICRO,true);dv.setUint16(91,d.v.cycle||0,true);
  dv.setBigUint64(93,BigInt(carryAfter(d))*MICRO,true);m.set(hexToBytes(sha256(canon(d))),101);
  return m;
}
export function replay(terms,log){const e=new Engine(terms);for(const ev of log)e.push(ev);return e}
export function termsHash(t){const x=Object.assign({},t);delete x.hash;return sha256(canon(x))}
