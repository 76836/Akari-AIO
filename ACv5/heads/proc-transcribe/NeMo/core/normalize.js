// Light, rule-based clean-up of the CTC output. The model's small vocabulary
// writes a few frequent words in British spelling or splits compounds.

const UK_US = [
  [/^((?:kilo|centi|milli|deci)?met)res?$/, (m, a) => (m.endsWith('s') ? `${a}ers` : `${a}er`)],
  [/^(cent|lit|theat|fib)re(s?)$/, (m, a, s) => `${a}er${s}`],
  [/^(col|fav|hon|neighb|behavi|hum|lab|flav|harb|rum|sav|vap)our(s|ed|ing|ite|ites|able)?$/, (m, a, s) => `${a}or${s || ''}`],
  [/^(organ|real|recogn|apolog|critic|summar|special|memor|custom|author|minim|maxim|util)ise(s|d)?$/, (m, a, s) => `${a}ize${s || ''}`],
  [/^(organ|real|recogn)isation(s)?$/, (m, a, s) => `${a}ization${s || ''}`],
  [/^(grey)$/, () => 'gray'],
  [/^(programme)(s)?$/, (m, a, s) => `program${s || ''}`],
  [/^(tyre)(s)?$/, (m, a, s) => `tire${s || ''}`]
];

const JOINS = [['to', 'day', 'today'], ['to', 'night', 'tonight'], ['to', 'morrow', 'tomorrow']];

export function usSpelling(word) {
  for (const [re, fn] of UK_US) {
    const m = word.match(re);
    if (m) return fn(...m);
  }
  return word;
}

// Merge split compounds ("to day" -> "today") unless they read as "day to day".
export function joinWords(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const a = words[i], b = words[i + 1];
    const j = b && JOINS.find((x) => x[0] === a.w && x[1] === b.w);
    if (j && !(out.length && out[out.length - 1].w === 'day' && j[2] === 'today') && (a.pause || 0) < 0.12) {
      out.push({ ...a, w: j[2], c: Math.min(a.c, b.c), t1: b.t1, pause: b.pause || 0, ph: [a.ph, b.ph].filter(Boolean).join(' '), alt: [] });
      i++;
    } else out.push(a);
  }
  return out;
}

export function normalizeWords(words, { spelling = 'us', joins = true } = {}) {
  let w = joins ? joinWords(words) : words;
  if (spelling === 'us') w = w.map((x) => { const u = usSpelling(x.w); return u === x.w ? x : { ...x, w: u }; });
  return w;
}
