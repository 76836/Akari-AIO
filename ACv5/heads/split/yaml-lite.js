// Small YAML subset parser, enough for split-head policies: nested maps,
// block lists, scalars, quoted strings, single-line [a, b] / {a: b} flow
// values and # comments. Anchors, multi-line scalars and tags are rejected.

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unquote(s) {
  s = s.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) return s.slice(1, -1);
  return s;
}

function splitFlow(s) {
  const parts = [];
  let depth = 0, q = null, cur = '';
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '[' || ch === '{') depth++;
    if (ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function scalar(s) {
  s = s.trim();
  if (s[0] === '[' && s.at(-1) === ']') return splitFlow(s.slice(1, -1)).map(scalar);
  if (s[0] === '{' && s.at(-1) === '}') {
    const o = {};
    for (const part of splitFlow(s.slice(1, -1))) {
      const i = part.indexOf(':');
      if (i < 0) throw new Error(`bad flow map entry: ${part}`);
      o[unquote(part.slice(0, i))] = scalar(part.slice(i + 1));
    }
    return o;
  }
  if (/^["']/.test(s)) return unquote(s);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~' || s === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

const isItem = (t) => t === '-' || t.startsWith('- ');

export function parseYaml(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const s = stripComment(raw);
    if (!s.trim() || s.trim() === '---') continue;
    if (/^\s*\t/.test(s)) throw new Error('YAML: tabs are not allowed for indentation');
    lines.push({ indent: s.match(/^ */)[0].length, text: s.trim() });
  }
  let i = 0;

  const keyRe = /^("[^"]*"|'[^']*'|[^:\s][^:]*?)\s*:(?:\s+(.*))?$/;

  function block(indent) {
    return isItem(lines[i].text) ? list(indent) : map(indent);
  }

  function map(indent) {
    const o = {};
    while (i < lines.length && lines[i].indent === indent && !isItem(lines[i].text)) {
      const m = lines[i].text.match(keyRe);
      if (!m) throw new Error(`YAML: cannot parse "${lines[i].text}"`);
      const key = unquote(m[1]);
      i++;
      if (m[2] !== undefined && m[2] !== '') o[key] = scalar(m[2]);
      else if (i < lines.length && lines[i].indent > indent) o[key] = block(lines[i].indent);
      else if (i < lines.length && lines[i].indent === indent && isItem(lines[i].text)) o[key] = list(indent);
      else o[key] = null;
    }
    if (i < lines.length && lines[i].indent > indent) throw new Error(`YAML: unexpected indent at "${lines[i].text}"`);
    return o;
  }

  function list(indent) {
    const a = [];
    while (i < lines.length && lines[i].indent === indent && isItem(lines[i].text)) {
      const rest = lines[i].text === '-' ? '' : lines[i].text.slice(2).trim();
      if (!rest) {
        i++;
        a.push(i < lines.length && lines[i].indent > indent ? block(lines[i].indent) : null);
      } else if (!/^[[{"']/.test(rest) && keyRe.test(rest)) {
        const off = lines[i].text.indexOf(rest);
        lines[i] = { indent: indent + off, text: rest };
        a.push(map(indent + off));
      } else {
        a.push(scalar(rest));
        i++;
      }
    }
    return a;
  }

  if (!lines.length) return {};
  const out = block(lines[0].indent);
  if (i < lines.length) throw new Error(`YAML: unexpected content at "${lines[i].text}"`);
  return out;
}
