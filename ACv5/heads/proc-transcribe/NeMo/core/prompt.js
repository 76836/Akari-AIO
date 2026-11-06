// Prompt builder from speech2prompt (unchanged): turns decoded phrases into an LLM-ready transcript.
// segs: [{ t0 (s), words, nb, fin, ref, emax, wps }];  detail 0..3;  mode: pron | pronall | alt | both | flag
const f1=t=>t.toFixed(1),f2=t=>t.toFixed(2),mmss=t=>{t=Math.max(0,t);const m=Math.floor(t/60);return String(m).padStart(2,"0")+":"+String(Math.floor(t%60)).padStart(2,"0")};
const sgn=(v,u)=>(v>=0?"+":"")+v.toFixed(0)+u;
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
export { makePrompt, legend };
