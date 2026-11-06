// Kaldi-style 80-bin fbank + CTC BPE word/alternatives extraction (mirror of speech2prompt.py)
const BLANK=1024,NF=80,WIN=400,SHIFT=160,NFFT=512;
// librosa-style fbank (Slaney mel, area-normalised filters, periodic Hann, samples in [-1,1]) as used by NeMo/sherpa-onnx for this model
const HANN=new Float64Array(WIN).map((_,i)=>0.5-0.5*Math.cos(2*Math.PI*i/WIN));
const REV=new Uint16Array(NFFT);for(let i=0;i<NFFT;i++){let r=0;for(let b=0;b<9;b++)r|=((i>>b)&1)<<(8-b);REV[i]=r}
const TR=new Float64Array(256).map((_,k)=>Math.cos(-2*Math.PI*k/NFFT)),TI=new Float64Array(256).map((_,k)=>Math.sin(-2*Math.PI*k/NFFT));
const MS=f=>f<1000?f/(200/3):15+Math.log(f/1000)/(Math.log(6.4)/27),IMS=m=>m<15?m*(200/3):1000*Math.exp((m-15)*(Math.log(6.4)/27));
const FB=(()=>{const lo=MS(0),hi=MS(8000),d=(hi-lo)/(NF+1),fb=[];for(let b=0;b<NF;b++){const l=IMS(lo+b*d),c=IMS(lo+(b+1)*d),r=IMS(lo+(b+2)*d),w=new Float64Array(257);for(let i=0;i<=256;i++){const hz=31.25*i;if(hz>l&&hz<r)w[i]=(hz<=c?(hz-l)/(c-l):(r-hz)/(r-c))*2/(r-l)}fb.push(w)}return fb})();
function fbank(x){const N=x.length,T=Math.floor((N+SHIFT/2)/SHIFT),F=new Float32Array(T*NF),re=new Float64Array(NFFT),im=new Float64Array(NFFT),fr=new Float64Array(WIN);
const at=i=>{if(i<0)i=-i-1;if(i>=N)i=2*N-i-1;return x[i<0?0:i]};
for(let t=0;t<T;t++){const s0=Math.round(t*SHIFT+SHIFT/2-WIN/2);for(let i=0;i<WIN;i++)fr[i]=at(s0+i);
for(let i=WIN-1;i>0;i--)fr[i]-=0.97*fr[i-1];fr[0]-=0.97*fr[0];
re.fill(0);im.fill(0);for(let i=0;i<NFFT;i++)re[REV[i]]=i<WIN?fr[i]*HANN[i]:0;
for(let s=2;s<=NFFT;s<<=1){const h=s>>1,st=NFFT/s;for(let a=0;a<NFFT;a+=s)for(let k=0;k<h;k++){const wr=TR[k*st],wi=TI[k*st],i=a+k,j=i+h,tr=wr*re[j]-wi*im[j],ti=wr*im[j]+wi*re[j];re[j]=re[i]-tr;im[j]=im[i]-ti;re[i]+=tr;im[i]+=ti}}
const p=new Float64Array(257);for(let i=0;i<=256;i++)p[i]=re[i]*re[i]+im[i]*im[i];
for(let b=0;b<NF;b++){let a=0;const w=FB[b];for(let i=0;i<=256;i++)a+=w[i]*p[i];F[t*NF+b]=Math.log(Math.max(a,1.1920929e-7))}}
return {F,T}}
// -> Float32Array laid out (80, T) normalized per feature
function normT(F,T){const o=new Float32Array(NF*T);for(let b=0;b<NF;b++){let m=0;for(let t=0;t<T;t++)m+=F[t*NF+b];m/=T;let v=0;for(let t=0;t<T;t++){const d=F[t*NF+b]-m;v+=d*d}const sd=Math.sqrt(v/T);for(let t=0;t<T;t++)o[b*T+t]=(F[t*NF+b]-m)/(sd+1e-5)}return o}
function chunks(x,mx=320000,lo=240000){const out=[];while(x.length>mx){let best=1e30,bi=lo;for(let i=lo;i+800<=mx;i+=200){let e=0;for(let j=0;j<800;j+=4)e+=x[i+j]*x[i+j];if(e<best){best=e;bi=i}}const c=bi+400;out.push(x.subarray(0,c));x=x.subarray(c)}out.push(x);return out}
// ---- decoding helpers (lp: Float32Array (T,V) log-probs; frame = 40 ms) ----
const FT=0.04,SP="\u2581";
function wordsFrom(lp,T,V,tok,nalt=4,minalt=0.03){const words=[];let cur=null,prev=-1;
for(let t=0;t<T;t++){let k=0,b=-1e30;for(let j=0;j<V;j++){const v=lp[t*V+j];if(v>b){b=v;k=j}}
if(k!=prev&&k!=BLANK){const piece=tok[k];if(piece[0]==SP||!cur){if(cur)words.push(cur);cur=[]}cur.push({s:piece.replace(/^\u2581/,""),t,p:Math.exp(b),k})}prev=k}
if(cur)words.push(cur);
return words.map(w=>{const text=w.map(x=>x.s).join(""),conf=Math.min(...w.map(x=>x.p));let mi=0;w.forEach((x,i)=>{if(x.p<w[mi].p)mi=i});const {t,k}=w[mi];const alt=[];
if(conf<0.97){const ord=[...Array(V).keys()].sort((a,b)=>lp[t*V+b]-lp[t*V+a]).slice(0,nalt+2);
for(const a of ord){const p=Math.exp(lp[t*V+a]);if(a==k||p<minalt)continue;const r=w.map((x,j)=>j==mi?(a==BLANK?"":tok[a].replace(/^\u2581/,"")):x.s).join("");if(a==BLANK&&!r)continue;if(r!=text&&!alt.some(y=>y.s==r))alt.push({s:r,p})}}
return {w:text,c:conf,alt:alt.slice(0,nalt),t0:w[0].t*FT,t1:(w[w.length-1].t+1)*FT}})}
function nbest(lp,T,V,tok,K=3,beam=10,topk=6){const NEG=-1e30,lae=(a,b)=>a>b?a+Math.log1p(Math.exp(b-a)):b+Math.log1p(Math.exp(a-b)),ml=Math.log(1e-3);
let beams=new Map([["",{ids:[],pb:0,pnb:NEG}]]);
for(let t=0;t<T;t++){const c=[];for(let j=0;j<V;j++){const v=lp[t*V+j];if(j==BLANK||v>ml)c.push(j)}c.sort((a,b)=>lp[t*V+b]-lp[t*V+a]);c.length=Math.min(c.length,topk+1);if(!c.includes(BLANK))c.push(BLANK);
const nx=new Map();const get=(key,ids)=>{let o=nx.get(key);if(!o){o={ids,pb:NEG,pnb:NEG};nx.set(key,o)}return o};
for(const [key,b] of beams){const tot=lae(b.pb,b.pnb);for(const j of c){const p=lp[t*V+j];
if(j==BLANK){const o=get(key,b.ids);o.pb=lae(o.pb,tot+p)}
else{const last=b.ids.length?b.ids[b.ids.length-1]:-1,ek=key+","+j,e=get(ek,b.ids.concat(j));
if(j==last){e.pnb=lae(e.pnb,b.pb+p);const o=get(key,b.ids);o.pnb=lae(o.pnb,b.pnb+p)}else e.pnb=lae(e.pnb,tot+p)}}}
beams=new Map([...nx].sort((a,b)=>lae(b[1].pb,b[1].pnb)-lae(a[1].pb,a[1].pnb)).slice(0,beam))}
const out=[],seen=new Set();for(const [,b] of [...beams].sort((a,b)=>lae(b[1].pb,b[1].pnb)-lae(a[1].pb,a[1].pnb))){const s=b.ids.map(i=>tok[i]).join("").replace(/\u2581/g," ").trim();if(s&&!seen.has(s)){seen.add(s);out.push({s,sc:lae(b.pb,b.pnb)})}if(out.length>=K)break}return out}
const f1=t=>t.toFixed(1),f2=t=>t.toFixed(2),mmss=t=>{t=Math.max(0,t);const m=Math.floor(t/60);return String(m).padStart(2,"0")+":"+String(Math.floor(t%60)).padStart(2,"0")};
const sgn=(v,u)=>(v>=0?"+":"")+v.toFixed(0)+u;
// segs: [{t0,dur,words:[{w,c,alt,t0,t1,pause,hz,con,emph,pk}],nb,fin,ref,emax,wps}]  detail 0..3
const LEGEND=[
"Speech-recognition transcript (may contain errors). Reply with the most likely correct transcript only, with normal casing and punctuation.",
"Speech-recognition transcript, one line per phrase. Notation: [mm:ss]=start time; \u2026=pause of 0.5s or more; *word*=spoken with emphasis (**=strong); word{a/b}=low-confidence word with other likely readings; line ending \u2197 or \u2198 = voice rose or fell at the end (rising often means a question). May contain errors. Reply with the most likely correct transcript only, with normal casing and punctuation.",
"Speech-recognition transcript, one line per phrase, with timing and prosody. Notation: [start\u2013end, speaking rate]; (silence Ns)=gap before the phrase; \u2026N=pause of N seconds, \u00b7=short pause; *word*=emphasized (**=strong); word(NN%){a/b}=low-confidence word with confidence and other likely readings; \u2197/\u2198/\u2192 after a word=its pitch rose/fell/stayed flat; line ending \u2197 or \u2198=voice rose or fell at the end (rising often means a question); lines starting with ~ are alternative readings of the line above. May contain errors. Reply with the most likely correct transcript only, with normal casing and punctuation.",
"Speech-recognition transcript with full word-level timing and prosody. Each word: word[start-end s|pitch Hz+contour|loudness dB]; \u2026N=pause of N seconds; *word*=emphasized (**=strong); {a/b}=low-confidence alternatives with (NN%) confidence; each line header: [start\u2013end, words/s, median pitch, peak loudness] and shifts from the whole session average; line ending \u2197/\u2198=final pitch rise/fall (rising often means a question); lines starting with ~ are alternative readings. May contain errors. Reply with the most likely correct transcript only, with normal casing and punctuation."];
function fmtWord(w,d,thr,abs,mode){let x=w.w;const em=w.emph&&d>=1?(w.emph>1?"**":"*"):"";
const pt=w.ph?"<"+w.ph.toLowerCase()+">":"";let unc="";
if(mode=="pronall")unc=pt;
else if(d>=1&&w.c<thr){const al=w.alt&&w.alt.length?"{"+w.alt.map(a=>a.s).join("/")+"}":"",cf=d>=2?"("+Math.round(w.c*100)+"%)":"";
if(mode=="alt")unc=al?cf+al:"";else if(mode=="flag")unc="?";else if(mode=="both")unc=cf+pt+al;else unc=pt?cf+pt:"?"}
let pr="";if(d==2&&w.con&&(w.emph||Math.abs(w.delta||0)>=3))pr=w.con;
if(d==3){pr="["+f2(abs+w.t0)+"-"+f2(abs+w.t1)+(w.hz?"|"+w.hz+"Hz"+w.con:"")+(w.pk>-100?"|"+Math.round(w.pk)+"dB":"")+"]"}
return em+x+em+unc+pr}
function legend(d,mode){let t=LEGEND[d];if(d==0)return t;
const PH="the phones heard in it (ARPAbet, read directly from the audio and independent of the spelling; usually accurate, so trust them over the spelling if they disagree)";const U={pron:"word<ph ph>=low-confidence word followed by "+PH,alt:"word{a/b}=low-confidence word with other likely readings",both:"word<ph ph>{a/b}=low-confidence word followed by "+PH+", and other likely readings",flag:"word?=low-confidence word",pronall:"every word is followed by <ph ph>, "+PH}[mode]||"";
t=t.replace(/word(\(NN%\))?\{a\/b\}=low-confidence word( with confidence and other likely readings| with other likely readings)?/,U);
if(d>=3)t=t.replace("{a/b}=low-confidence alternatives with (NN%) confidence",U);return t}
function makePrompt(segs,detail=1,thr=0.9,mode="pron"){const L=[];let prevEnd=null;
const med=a=>{if(!a.length)return 0;const s=[...a].sort((x,y)=>x-y);return s[s.length>>1]};
const gRef=med(segs.filter(g=>g.ref).map(g=>g.ref)),gDb=med(segs.filter(g=>g.emax>-100).map(g=>g.emax));
for(const g of segs){if(!g.words||!g.words.length)continue;const ws=g.words,abs=g.t0;const s=[];
for(let i=0;i<ws.length;i++){const w=ws[i];s.push(detail==0?w.w:fmtWord(w,detail,thr,abs,mode));const p=w.pause||0;
if(i<ws.length-1&&detail>=1){if(detail==1){if(p>=0.5)s.push("\u2026")}else if(p>=0.3)s.push("\u2026"+f1(p));else if(p>=0.15&&detail>=2)s.push("\u00b7")}}
const end=abs+ws[ws.length-1].t1,start=abs+ws[0].t0;let head="";
if(detail==1)head="["+mmss(start)+"] ";
else if(detail>=2){head="["+f1(start)+"\u2013"+f1(end)+"s, "+f1(g.wps||0)+" w/s";
if(detail==3){const dp=g.ref&&gRef?12*Math.log2(g.ref/gRef):0,dd=g.emax-gDb;head+=", "+Math.round(g.ref||0)+"Hz"+(Math.abs(dp)>=1.5?"("+sgn(dp,"st")+")":"")+", "+Math.round(g.emax)+"dB"+(Math.abs(dd)>=3?"("+sgn(dd,"dB")+")":"")}
head+="] ";if(prevEnd!==null&&start-prevEnd>=0.8)L.push("(silence "+f1(start-prevEnd)+"s)")}
prevEnd=end;let line=head+s.join(" ")+(detail>=1?(g.fin||""):"");L.push(line);
if(detail>=2&&g.nb&&g.nb.length>1){const top=ws.map(w=>w.w).join(" ");for(const h of g.nb.slice(1,3))if(h.s!==top)L.push("  ~ "+h.s)}}
return legend(detail,mode)+"\n\n"+L.join("\n")}

// join a phrase that began with an overlap onto the forced-cut phrase before it: from boundary B on, words come from `cur`
function stitchOverlap(prev,cur){const pl=prev.words.length?prev.t0+prev.words[prev.words.length-1].t0:cur.t0;let B=null;
for(const w of cur.words){const a=cur.t0+w.t0;if(a<=pl-0.02)B=a;else break}if(B===null)B=pl;
prev.words=prev.words.filter(w=>prev.t0+w.t0<B-0.12);prev.fin="";prev.nb=[];cur.words=cur.words.filter(w=>cur.t0+w.t0>=B-0.001);return B}
// ---- energy VAD segmenter (16 kHz float input); cb(audio,t0,final) ; tick(audio,t0) every `tickSec` of active speech ----
class Segmenter{constructor(cb,o={}){this.cb=cb;this.tick=o.tick||null;this.tickF=Math.round((o.tickSec??1)*100);this.hang=o.hang??25;this.max=(o.max??10)*16000;this.pre=o.pre??25;this.buf=new Float32Array(16000*30);this.n=0;this.base=0;this.f=0;this.nf=null;this.act=false;this.exc=0;this.low=0;this.s0=0;this.lt=0;this.lvl=0;this.ovl=Math.round((o.overlap??1.4)*100);this.fn=false}
feed(x){if(this.n+x.length>this.buf.length){const nb=new Float32Array(Math.max(this.buf.length*2,this.n+x.length));nb.set(this.buf.subarray(0,this.n));this.buf=nb}this.buf.set(x,this.n);this.n+=x.length;
while((this.f+1)*160<=this.base+this.n){const o=this.f*160-this.base;let e=0;for(let i=0;i<160;i++){const v=this.buf[o+i];e+=v*v}this.lvl=e/160;e=10*Math.log10(this.lvl+1e-10);this.frame(e);this.f++}
if(!this.act){const keep=Math.max(0,this.f-this.pre)*160-this.base;if(keep>16000){this.buf.copyWithin(0,keep,this.n);this.n-=keep;this.base+=keep}}}
frame(e){if(this.nf===null)this.nf=e;else if(e<this.nf)this.nf=e;else this.nf=this.nf*0.998+e*0.002;
const th=Math.max(this.nf+10,-52);
if(!this.act){this.exc=e>th?this.exc+1:0;if(this.exc>=3){this.act=true;this.s0=Math.max(0,this.f-2-this.pre);this.low=0;this.lt=this.f}}
else{this.low=e<th-3?this.low+1:0;if(this.low>=this.hang)this.cut(this.f+1-this.low+8,true);else if((this.f-this.s0)*160>=this.max)this.cut(this.bestCut(),false);
else if(this.tick&&this.f-this.lt>=this.tickF&&this.low<this.hang){this.lt=this.f;this.tick(this.buf.slice(Math.max(0,this.s0*160-this.base),this.f*160-this.base),this.s0*0.01)}}}
bestCut(){const a=Math.max(this.s0+40,this.f-150);let bi=this.f,be=1e30;for(let fr=a;fr<=this.f;fr++){const o=fr*160-this.base;let e=0;for(let i=0;i<160;i++){const v=this.buf[o+i];e+=v*v}if(e<be){be=e;bi=fr}}return bi}
cut(endF,fin){endF=Math.min(endF,this.f+1);const s=this.s0*160-this.base,e=endF*160-this.base,meta={after:this.fn};this.cb(this.buf.slice(Math.max(0,s),e),this.s0*0.01,fin,meta);
if(fin){this.act=false;this.exc=0;this.low=0;this.fn=false}else{this.fn=true;this.s0=Math.max(this.s0+20,endF-this.ovl);this.lt=this.f}}
flush(){if(this.act)this.cut(this.f+1,true)}}

// Lightweight prosody: energy + F0 tracking, word boundary/pause refinement, emphasis & intonation. 16 kHz mono float input.
const P_HOP=160,P_FR=10; // 10 ms frames
function energyDb(x){const n=Math.floor(x.length/P_HOP)+1,e=new Float32Array(n);for(let t=0;t<n;t++){const a=Math.max(0,t*P_HOP-200),b=Math.min(x.length,t*P_HOP+200);let s=0;for(let i=a;i<b;i++)s+=x[i]*x[i];e[t]=10*Math.log10(s/Math.max(1,b-a)+1e-10)}return e}
function pitchTrack(x,e){const n=e.length,y=new Float32Array(x.length>>1);for(let i=0;i<y.length;i++)y[i]=0.5*(x[2*i]+x[2*i+1]);
const W=240,LMIN=20,LMAX=133,H=80;let emax=-200;for(const v of e)if(v>emax)emax=v;
const cand=[];const r=new Float32Array(LMAX+2);
for(let t=0;t<n;t++){const s=t*H-W/2|0;const c=[];if(e[t]>emax-38&&s>=0&&s+W+LMAX<y.length){let e0=0;for(let i=0;i<W;i++)e0+=y[s+i]*y[s+i];
let el=0;for(let i=0;i<W;i++)el+=y[s+LMIN-1+i]*y[s+LMIN-1+i];
for(let l=LMIN;l<=LMAX+1;l++){let a=0;for(let i=0;i<W;i++)a+=y[s+i]*y[s+i+l];el+=y[s+l+W-1]*y[s+l+W-1]-y[s+l-1]*y[s+l-1];r[l]=a/Math.sqrt(e0*el+1e-9)}
for(let l=LMIN+1;l<=LMAX;l++)if(r[l]>0.3&&r[l]>=r[l-1]&&r[l]>=r[l+1]){const a=r[l-1],b=r[l],d=r[l+1],den=a-2*b+d,sh=den?0.5*(a-d)/den:0;c.push({f:8000/(l+sh),r:b-0.008*Math.log2((l)/LMIN)})}
c.sort((p,q)=>q.r-p.r);c.length=Math.min(c.length,4)}cand.push(c)}
// Viterbi over {candidates, unvoiced}
const UV=0.42;let prev=[{c:UV,bp:-1,f:0}];const bps=[];
for(let t=0;t<n;t++){const c=cand[t],cur=[];for(let k=0;k<=c.length;k++){const f=k<c.length?c[k].f:0,loc=k<c.length?-c[k].r:UV;let best=1e9,bi=0;
for(let j=0;j<prev.length;j++){const pf=prev[j].f;let tr=0;if(f&&pf)tr=Math.min(1.5,2.5*Math.abs(Math.log2(f/pf)));else if(f!=pf)tr=0.18;const v=prev[j].c+tr;if(v<best){best=v;bi=j}}
cur.push({c:best+loc,bp:bi,f})}bps.push(cur);prev=cur}
let k=0,bv=1e9;prev.forEach((o,i)=>{if(o.c<bv){bv=o.c;k=i}});const f0=new Float32Array(n);for(let t=n-1;t>=0;t--){f0[t]=bps[t][k].f;k=bps[t][k].bp}
// median-5 on voiced
const o=f0.slice();for(let t=2;t<n-2;t++)if(f0[t]){const w=[f0[t-2],f0[t-1],f0[t],f0[t+1],f0[t+2]].filter(v=>v).sort((a,b)=>a-b);o[t]=w[w.length>>1]}
return o}
const st=(f,ref)=>12*Math.log2(f/ref),med=a=>{if(!a.length)return 0;const s=[...a].sort((x,y)=>x-y);return s[s.length>>1]};
function pct(a,p){if(!a.length)return -100;const s=[...a].sort((x,y)=>x-y);return s[Math.min(s.length-1,Math.floor(p*s.length))]}
// words: [{w,t0,t1}] with CTC emission times (s, relative to phrase start). Returns words with refined t0/t1, pauses, prosody.
function prosody(x,words){const e=energyDb(x),f0=pitchTrack(x,e),n=e.length;let emax=-200;for(const v of e)if(v>emax)emax=v;
const sorted=[...e].sort((a,b)=>a-b),floor=sorted[Math.floor(sorted.length*0.1)],th=Math.max(floor+9,emax-32);
const fr=t=>Math.max(0,Math.min(n-1,Math.round(t*100)));
const W=words.map(w=>({...w,a:fr(w.t0),b:fr(w.t1)}));if(!W.length)return {words:W,f0,e,ref:0};
// onset/offset of first/last word
let a=W[0].a;while(a>0&&e[a-1]>th&&W[0].a-a<20)a--;W[0].s=a;
let b=W[W.length-1].b;while(b<n-1&&e[b+1]>th&&b-W[W.length-1].b<30)b++;W[W.length-1].en=b;
for(let i=0;i<W.length-1;i++){const lo=W[i].b,hi=Math.max(lo+1,W[i+1].a);let run=0,rs=-1,bl=0,bs=-1;
for(let t=lo;t<=hi&&t<n;t++){if(e[t]<th){if(!run)rs=t;run++;if(run>bl){bl=run;bs=rs}}else run=0}
if(bl>=6){W[i].en=bs;W[i+1].s=bs+bl;W[i].pause=bl*0.01}
else{let mt=lo,mv=1e9;for(let t=lo;t<=hi&&t<n;t++)if(e[t]<mv){mv=e[t];mt=t}W[i].en=mt;W[i+1].s=mt;W[i].pause=0}}
const allf=[];for(const v of f0)if(v)allf.push(v);const ref=med(allf)||150;
for(const w of W){const s=w.s,en=Math.max(w.en,s+1);w.t0=s*0.01;w.t1=en*0.01;w.dur=w.t1-w.t0;
const es=[],fs=[],ft=[];for(let t=s;t<=en&&t<n;t++){es.push(e[t]);if(f0[t]){fs.push(st(f0[t],ref));ft.push([t*0.01,st(f0[t],ref)])}}
w.pk=pct(es,0.9);w.fmed=fs.length>=3?med(fs):null;w.hz=fs.length>=3?Math.round(ref*Math.pow(2,med(fs)/12)):0;
if(ft.length>=4){const m=ft.length,mt=ft.reduce((p,q)=>p+q[0],0)/m,mf=ft.reduce((p,q)=>p+q[1],0)/m;let nn=0,dd=0;for(const [t,f] of ft){nn+=(t-mt)*(f-mf);dd+=(t-mt)*(t-mt)}const sl=dd?nn/dd:0;w.delta=sl*(ft[m-1][0]-ft[0][0]);w.con=w.delta>1.5?"\u2197":w.delta<-1.5?"\u2198":"\u2192"}else{w.delta=null;w.con=""}}
// emphasis
const L=W.filter(w=>w.w.replace(/[^a-z]/gi,"").length>=2);let ep=null;
if(L.length>=4){const zs=(vals,fl)=>{const m=vals.reduce((p,q)=>p+q,0)/vals.length,sd=Math.sqrt(vals.reduce((p,q)=>p+(q-m)*(q-m),0)/vals.length);return v=>(v-m)/Math.max(sd,fl)};
const ratio=w=>w.dur/(0.08+0.05*w.w.replace(/[^a-z]/gi,"").length);
const ze=zs(L.map(w=>w.pk),3),zr=zs(L.map(ratio),0.25);const Lf=L.filter(w=>w.fmed!==null);const zf=Lf.length>=3?zs(Lf.map(w=>w.fmed),2):null;
for(const w of L){w.sc=(zf&&w.fmed!==null?0.4:0.0)*zf?.(w.fmed)+(zf&&w.fmed!==null?0.4:0.65)*ze(w.pk)+(zf&&w.fmed!==null?0.2:0.35)*zr(ratio(w));w.sc=+w.sc.toFixed(2);w.emph=w.sc>1.6?2:w.sc>0.9?1:0}}
// final intonation: slope over last ~350 ms of voiced frames
let fin="";const last=[];for(let t=Math.max(0,W[W.length-1].en-35);t<=W[W.length-1].en&&t<n;t++)if(f0[t])last.push([t*0.01,st(f0[t],ref)]);
if(last.length>=8){const m=last.length,mt=last.reduce((p,q)=>p+q[0],0)/m,mf=last.reduce((p,q)=>p+q[1],0)/m;let nn=0,dd=0;for(const [t,f] of last){nn+=(t-mt)*(f-mf);dd+=(t-mt)*(t-mt)}const d=dd?nn/dd*(last[m-1][0]-last[0][0]):0;fin=d>=2.2?"\u2197":d<=-2.5?"\u2198":""}
return {words:W,f0,e,ref,fin,emax,wps:W.length/Math.max(0.3,W[W.length-1].t1-W[0].t0),dur:W[W.length-1].t1-W[0].t0}}

// Phoneme head: reads the speech model's encoder states (176 x frames @ 25 fps) -> ARPAbet phones via CTC
let H_=null,H_PH=null;
function headInit(ab,phn){const dv=new DataView(ab);let p=4;const C=dv.getUint16(p,true),V=dv.getUint16(p+2,true),K=dv.getUint16(p+4,true);p+=6;
const rdq=(I,O)=>{const n=K*I*O;const q=new Int8Array(ab,p,n);p+=n;const s=new Float32Array(ab.slice(p,p+O*4));p+=O*4;const w=new Float32Array(n);for(let i=0;i<n;i++)w[i]=q[i]*s[i%O];return w};
const w1=rdq(176,C),w2=rdq(C,C);const q3=new Int8Array(ab,p,C*V);p+=C*V;const s3=new Float32Array(ab.slice(p,p+V*4));p+=V*4;const w3=new Float32Array(C*V);for(let i=0;i<C*V;i++)w3[i]=q3[i]*s3[i%V];
const rf=n=>{const a=new Float32Array(ab.slice(p,p+n*4));p+=n*4;return a};const b1=rf(C),b2=rf(C),b3=rf(V);H_={C,V,K,w1,w2,w3,b1,b2,b3};H_PH=phn}
function convK(x,TT,I,w,b,O,K){const o=new Float32Array(TT*O),h=K>>1;for(let t=0;t<TT;t++){const ot=t*O;for(let j=0;j<O;j++)o[ot+j]=b[j];
for(let k=0;k<K;k++){const s=t+k-h;if(s<0||s>=TT)continue;const xs=s*I;for(let i=0;i<I;i++){const v=x[xs+i];if(v===0)continue;const wb=(k*I+i)*O;for(let j=0;j<O;j++)o[ot+j]+=v*w[wb+j]}}}return o}
// enc: Float32Array (176, TP) channel-first; returns [{t (s), k (phone idx), p}]
function headEmit(enc,TP,TT){if(!H_)return[];const {C,V,K}=H_,x=new Float32Array(TT*176);for(let i=0;i<176;i++)for(let t=0;t<TT;t++)x[t*176+i]=enc[i*TP+t];
let h=convK(x,TT,176,H_.w1,H_.b1,C,K);for(let i=0;i<h.length;i++)if(h[i]<0)h[i]=0;h=convK(h,TT,C,H_.w2,H_.b2,C,K);for(let i=0;i<h.length;i++)if(h[i]<0)h[i]=0;
const out=[];let prev=-1;for(let t=0;t<TT;t++){let best=-1e30,k=0;const lg=new Float32Array(V);for(let j=0;j<V;j++){let a=H_.b3[j];for(let c=0;c<C;c++)a+=h[t*C+c]*H_.w3[c*V+j];lg[j]=a;if(a>best){best=a;k=j}}
if(k!==prev&&k!==0){let z=0;for(let j=0;j<V;j++)z+=Math.exp(lg[j]-best);out.push({t:t*0.04+0.015,k:k-1,p:1/z})}prev=k}return out}
// assign phone emissions (in time order) to words: monotonic split of the phone stream, trading off time distance to each word's span against a letters->phones length prior
function phonesPerWord(em,words,lam=1.0,tw=0.05){const n=em.length,m=words.length,res=words.map(()=>[]);if(!n||!m)return res;
const dt=(e,w)=>(e.t<w.t0?w.t0-e.t:e.t>w.t1?e.t-w.t1:0)/tw,ex=words.map(w=>Math.max(1,0.8*w.w.replace(/[^a-z]/gi,"").length+0.2));
const INF=1e18,D=Array.from({length:m+1},()=>new Float64Array(n+1).fill(INF)),BK=Array.from({length:m+1},()=>new Int16Array(n+1));D[0][0]=0;
const pre=words.map(w=>{const c=new Float64Array(n+1);for(let j=0;j<n;j++)c[j+1]=c[j]+dt(em[j],w);return c});
for(let i=1;i<=m;i++)for(let j=0;j<=n;j++){let best=INF,bk=0;for(let k=Math.max(0,j-9);k<=j;k++){if(D[i-1][k]>=INF)continue;const c=D[i-1][k]+(pre[i-1][j]-pre[i-1][k])+lam*Math.abs((j-k)-ex[i-1]);if(c<best){best=c;bk=k}}D[i][j]=best;BK[i][j]=bk}
let j=n;for(let i=m;i>=1;i--){const k=BK[i][j];for(let q=k;q<j;q++)if(dt(em[q],words[i-1])*tw<=0.25)res[i-1].push(H_PH[em[q].k]);j=k}return res}
let W_enc=false;const W_B=128;let W_sess=null,W_tok=null,W_V=0;
function W_run(F,T){const n=normT(F,T),TP=Math.ceil(T/W_B)*W_B,x=new Float32Array(80*TP);for(let b=0;b<80;b++)x.set(n.subarray(b*T,b*T+T),b*TP);
return W_sess.run({audio_signal:new ort.Tensor("float32",x,[1,80,TP]),length:new ort.Tensor("int64",BigInt64Array.from([BigInt(T)]),[1])})}
// ---- ACv5 adapter (everything above is the speech2prompt engine, unchanged) ----
async function decodeOne(x, kind) {
  const { F, T } = fbank(x), r = await W_run(F, T);
  const o = r.logprobs || r[Object.keys(r)[0]], TT = Math.floor((T - 1) / 4) + 1;
  const words = wordsFrom(o.data, TT, W_V, W_tok);
  const nb = kind === "final" ? nbest(o.data, TT, W_V, W_tok) : [];
  const pr = words.length ? prosody(x, words) : { words: [], fin: "", ref: 0, emax: -100, wps: 0, dur: 0 };
  if (kind === "final" && r.enc && words.length) {
    const pp = phonesPerWord(headEmit(r.enc.data, r.enc.dims[2], TT), pr.words);
    pr.words.forEach((w, i) => { w.ph = pp[i].join(" "); });
  }
  const slim = pr.words.map(w => ({
    w: w.w, c: +w.c.toFixed(3), alt: w.alt, t0: +w.t0.toFixed(3), t1: +w.t1.toFixed(3), pause: w.pause || 0,
    hz: (w.t1 - w.t0 >= 0.06 && w.hz) || 0, con: (w.t1 - w.t0 >= 0.06 && w.con) || "", emph: w.emph || 0,
    pk: (w.t1 - w.t0 >= 0.06 ? w.pk : null) ?? -100, delta: w.delta, sc: w.sc, ph: w.ph || ""
  }));
  return { words: slim, nb, fin: pr.fin || "", ref: pr.ref || 0, emax: pr.emax ?? -100, dur: x.length / 16000 };
}

// Long audio is cut at the quietest point (chunks()); times are offset back into the utterance.
async function decodeLong(x, kind) {
  const parts = chunks(x), out = [];
  let off = 0;
  for (const p of parts) {
    const r = await decodeOne(p, kind);
    for (const w of r.words) { w.t0 = +(w.t0 + off).toFixed(3); w.t1 = +(w.t1 + off).toFixed(3); }
    out.push(r);
    off += p.length / 16000;
  }
  if (out.length === 1) return out[0];
  const words = out.flatMap(r => r.words), dur = x.length / 16000;
  return {
    words, nb: [], fin: out[out.length - 1].fin,
    ref: out.reduce((a, r) => (r.dur > a.dur ? r : a), out[0]).ref,
    emax: Math.max(...out.map(r => r.emax)), dur
  };
}

async function W_handle(m, post) {
  if (m.type === "init") {
    try {
      W_tok = m.tok; W_V = W_tok.length;
      if (m.head) headInit(m.head, m.phn);
      ort.env.wasm.numThreads = 1;
      if (m.wasmPaths) ort.env.wasm.wasmPaths = m.wasmPaths;
      let t = performance.now();
      W_sess = await ort.InferenceSession.create(new Uint8Array(m.model), { executionProviders: ["wasm"] });
      const tc = performance.now() - t; t = performance.now();
      W_enc = false;
      for (const k of [1, 2, 3]) { const r = await W_run(new Float32Array(k * W_B * 80).fill(0.1), k * W_B - 5); if (r.enc) W_enc = true; }
      post({ type: "ready", create: Math.round(tc), warm: Math.round(performance.now() - t), enc: W_enc });
    } catch (e) { post({ type: "error", msg: String(e && e.message || e) }); }
  } else if (m.type === "decode") {
    try {
      const t = performance.now();
      let x = m.audio, off = 0;
      if (m.kind === "interim" && x.length > 192000) { off = (x.length - 192000) / 16000; x = x.subarray(x.length - 192000); }
      const r = m.kind === "final" ? await decodeLong(x, "final") : await decodeOne(x, "interim");
      if (off) for (const w of r.words) { w.t0 = +(w.t0 + off).toFixed(3); w.t1 = +(w.t1 + off).toFixed(3); }
      const wps = r.words.length ? r.words.length / Math.max(0.3, r.words[r.words.length - 1].t1 - r.words[0].t0) : 0;
      post({ type: "result", id: m.id, kind: m.kind, dur: m.audio.length / 16000, words: r.words, nb: r.nb, fin: r.fin, ref: r.ref, emax: r.emax, wps, ms: Math.round(performance.now() - t) });
    } catch (e) { post({ type: "error", id: m.id, msg: String(e && e.message || e) }); }
  }
}

self.onmessage = e => {
  const m = e.data;
  if (m.type === "init" && m.ortUrl) importScripts(m.ortUrl);
  W_handle(m, x => self.postMessage(x));
};
