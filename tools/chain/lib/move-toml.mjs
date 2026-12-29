// move-toml.mjs — a strict TOML reader for Move.toml manifests, with the source span of every
// value, so that a dependency can be checked and rewritten in whatever spelling it was written.
//
// ── WHY A WHOLE PARSER ────────────────────────────────────────────────────────────────
//
// `sui move build` reads Move.toml with a TOML parser (https://toml.io/en/v1.0.0). TOML can
// reach one table through many spellings: a header `[dependencies]`, the same header with
// inner spaces (`[ dependencies ]`) or a quoted key (`["dependencies"]`), a dotted key at the
// top level (`dependencies.Name = { … }`), an inline table (`dependencies = { Name = { … } }`),
// a sub-table header (`[dependencies.Name]`) and a dotted key inside the table
// (`Name.git = "…"`). A reader that recognises only some of them would let the compiler see a
// dependency that was never checked. So this module parses the whole document into the same
// table tree the compiler's parser builds, and the dependency reader in `sui-deps.mjs` works on
// that tree: every spelling of a dependency arrives at the same place, and is either checked
// or refused there.
//
// The parser is STRICT in one direction only. A document it cannot parse is an error, and
// the caller refuses the manifest; it may accept a few documents the compiler would reject
// (for example a newline inside an inline table, which TOML 1.1 permits and 1.0 does not), and
// such a manifest then fails to compile. What it never does is read a document the compiler
// accepts as a different tree.
//
// What it returns. `parseToml(text)` gives the root table:
//
//   table   { type: 'table', entries: Map(key -> node), how, span?, headerStart?, headerEnd? }
//             how: 'root', 'header' ([a.b]), 'implicit' (a prefix of a header), 'dotted'
//             (created by a dotted key), 'inline' ({ … }, with its `span`), 'element' (one
//             table of an array of tables)
//   array of tables  { type: 'aot', items: [table] }
//   value   { type: 'string' | 'boolean' | 'other' | 'array', value, span: [start, end) }
//
// Offsets are UTF-16 indexes into `text`, so `text.slice(span[0], span[1])` is the value as
// written. Errors are `TomlError`s naming the line.

/** A document this reader does not accept, with the line it stopped at. */
export class TomlError extends Error {
  constructor(message, line) {
    super(`line ${line}: ${message}`);
    this.line = line;
  }
}

const BARE_KEY = /[A-Za-z0-9_-]+/y;
const SCALAR = /[0-9A-Za-z_+\-.:]+/y;

/** The table tree of `text` (see the header), or throws a `TomlError`. */
export function parseToml(text) {
  const s = String(text);
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0;
  const lineAt = (pos) => {
    let n = 1;
    for (let k = 0; k < pos && k < s.length; k++) if (s[k] === '\n') n++;
    return n;
  };
  const fail = (msg, pos = i) => { throw new TomlError(msg, lineAt(pos)); };
  const isCtrl = (c) => (c < 0x20 && c !== 0x09) || c === 0x7f;

  const ws = () => { while (s[i] === ' ' || s[i] === '\t') i++; };
  const comment = () => {
    if (s[i] !== '#') return;
    while (i < s.length && s[i] !== '\n') {
      if (s[i] === '\r' && s[i + 1] === '\n') return;
      if (isCtrl(s.charCodeAt(i))) fail('a control character in a comment');
      i++;
    }
  };
  const newline = () => {
    if (s[i] === '\n') { i++; return true; }
    if (s[i] === '\r' && s[i + 1] === '\n') { i += 2; return true; }
    return false;
  };
  const endOfLine = () => {
    ws(); comment();
    if (i >= s.length || newline()) return;
    fail('expected the end of the line');
  };
  // Whitespace, comments and newlines, as arrays and (TOML 1.1) inline tables allow.
  const wsnl = () => { for (;;) { ws(); comment(); if (!newline()) return; } };

  const hex = (n) => {
    const h = s.slice(i, i + n);
    if (h.length !== n || !/^[0-9A-Fa-f]+$/.test(h)) fail('a malformed escape');
    i += n;
    const cp = parseInt(h, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail('an escape that is not a Unicode scalar value');
    return String.fromCodePoint(cp);
  };
  const escape = () => {
    const e = s[i + 1];
    i += 2;
    switch (e) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case 'e': return '\x1b';
      case '"': return '"';
      case '\\': return '\\';
      case 'x': return hex(2);
      case 'u': return hex(4);
      case 'U': return hex(8);
      default: return fail(`the escape '\\${e ?? ''}' is not TOML's`, i - 2);
    }
  };
  // The run of `q` at `i` that may close a multi-line string: three to five quotes, the
  // extra one or two belonging to the content (toml.io §string).
  const closingRun = (q) => {
    let n = 0;
    while (s[i + n] === q) n++;
    return n;
  };
  const basicString = () => {
    if (s.startsWith('"""', i)) {
      i += 3;
      newline();
      let out = '';
      for (;;) {
        if (i >= s.length) fail('an unterminated multi-line string');
        if (s[i] === '"') {
          const n = closingRun('"');
          if (n >= 3) {
            if (n > 5) fail('too many quotes closing a multi-line string');
            i += n;
            return out + '"'.repeat(n - 3);
          }
          out += '"'.repeat(n); i += n; continue;
        }
        if (s[i] === '\\') {
          // A line-ending backslash trims the newline and the whitespace after it.
          let j = i + 1;
          while (s[j] === ' ' || s[j] === '\t') j++;
          if (s[j] === '\n' || (s[j] === '\r' && s[j + 1] === '\n')) {
            i = j;
            while (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || (s[i] === '\r' && s[i + 1] === '\n')) i += s[i] === '\r' ? 2 : 1;
            continue;
          }
          out += escape(); continue;
        }
        if (newline()) { out += '\n'; continue; }
        if (isCtrl(s.charCodeAt(i))) fail('a control character in a string');
        out += s[i++];
      }
    }
    i++;
    let out = '';
    for (;;) {
      if (i >= s.length || s[i] === '\n' || s[i] === '\r') fail('an unterminated string');
      if (s[i] === '"') { i++; return out; }
      if (s[i] === '\\') { out += escape(); continue; }
      if (isCtrl(s.charCodeAt(i))) fail('a control character in a string');
      out += s[i++];
    }
  };
  const literalString = () => {
    if (s.startsWith("'''", i)) {
      i += 3;
      newline();
      let out = '';
      for (;;) {
        if (i >= s.length) fail('an unterminated multi-line literal string');
        if (s[i] === "'") {
          const n = closingRun("'");
          if (n >= 3) {
            if (n > 5) fail('too many quotes closing a multi-line literal string');
            i += n;
            return out + "'".repeat(n - 3);
          }
          out += "'".repeat(n); i += n; continue;
        }
        if (newline()) { out += '\n'; continue; }
        if (isCtrl(s.charCodeAt(i))) fail('a control character in a string');
        out += s[i++];
      }
    }
    i++;
    const start = i;
    while (i < s.length && s[i] !== "'") {
      if (s[i] === '\n' || s[i] === '\r') fail('an unterminated literal string');
      if (isCtrl(s.charCodeAt(i))) fail('a control character in a string');
      i++;
    }
    if (i >= s.length) fail('an unterminated literal string');
    return s.slice(start, i++);
  };

  const simpleKey = () => {
    if (s[i] === '"') {
      if (s.startsWith('"""', i)) fail('a multi-line string is not a key');
      return basicString();
    }
    if (s[i] === "'") {
      if (s.startsWith("'''", i)) fail('a multi-line string is not a key');
      return literalString();
    }
    BARE_KEY.lastIndex = i;
    const m = BARE_KEY.exec(s);
    if (m === null) fail('expected a key');
    i += m[0].length;
    return m[0];
  };
  const key = () => {
    const parts = [simpleKey()];
    for (;;) {
      const save = i;
      ws();
      if (s[i] !== '.') { i = save; return parts; }
      i++; ws();
      parts.push(simpleKey());
    }
  };

  const newTable = (how) => ({ type: 'table', entries: new Map(), how });
  // `a.b.c = v` inside table `t`: the prefixes are tables created by dotted keys in this same
  // table (and only those: extending a table a header or an inline table defined is an error
  // in TOML, so it is one here).
  const assign = (t, parts, v) => {
    let cur = t;
    for (const p of parts.slice(0, -1)) {
      let nx = cur.entries.get(p);
      if (nx === undefined) { nx = newTable('dotted'); cur.entries.set(p, nx); }
      else if (nx.type !== 'table' || nx.how !== 'dotted') fail(`the dotted key '${parts.join('.')}' extends a table defined elsewhere`);
      cur = nx;
    }
    const last = parts[parts.length - 1];
    if (cur.entries.has(last)) fail(`the key '${parts.join('.')}' is defined twice`);
    cur.entries.set(last, v);
  };

  // eslint-disable-next-line no-use-before-define
  const value = () => {
    const start = i;
    const c = s[i];
    if (c === '"') { const v = basicString(); return { type: 'string', value: v, span: [start, i] }; }
    if (c === "'") { const v = literalString(); return { type: 'string', value: v, span: [start, i] }; }
    if (c === '[') {
      i++;
      const items = [];
      for (;;) {
        wsnl();
        if (s[i] === ']') { i++; break; }
        items.push(value());
        wsnl();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; break; }
        fail('expected , or ] in an array');
      }
      return { type: 'array', value: items, span: [start, i] };
    }
    if (c === '{') {
      i++;
      const t = newTable('inline');
      for (;;) {
        wsnl();
        if (s[i] === '}') { i++; break; }
        const k = key();
        ws();
        if (s[i] !== '=') fail('expected = in an inline table');
        i++; ws();
        assign(t, k, value());
        wsnl();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; break; }
        fail('expected , or } in an inline table');
      }
      // A dotted key inside an inline table makes a table that is part of the inline one.
      // (A nested inline table is already 'inline'; only the dotted-key tables are marked.)
      const freeze = (x) => {
        if (x.type !== 'table') return;
        if (x.how === 'dotted') x.how = 'inline-dotted';
        for (const y of x.entries.values()) freeze(y);
      };
      freeze(t);
      t.span = [start, i];
      return t;
    }
    for (const [word, v] of [['true', true], ['false', false]]) {
      if (s.startsWith(word, i) && !/[A-Za-z0-9_+\-.:]/.test(s[i + word.length] ?? '')) {
        i += word.length;
        return { type: 'boolean', value: v, span: [start, i] };
      }
    }
    SCALAR.lastIndex = i;
    const m = SCALAR.exec(s);
    if (m === null) fail('expected a value');
    i += m[0].length;
    // A local date and a time joined by a space (toml.io §offset-date-time).
    if (/^\d{4}-\d{2}-\d{2}$/.test(m[0]) && s[i] === ' ' && /^\d{2}:/.test(s.slice(i + 1, i + 4))) {
      i++;
      SCALAR.lastIndex = i;
      i += SCALAR.exec(s)[0].length;
    }
    const raw = s.slice(start, i);
    if (!/^([+-]?(inf|nan)|[+-]?[0-9][0-9A-Za-z_+\-.: ]*)$/.test(raw)) fail(`'${raw}' is not a TOML value`, start);
    return { type: 'other', value: raw, span: [start, i] };
  };

  const root = newTable('root');
  let current = root;
  while (i < s.length) {
    ws();
    if (i >= s.length) break;
    if (s[i] === '#' || s[i] === '\n' || s[i] === '\r') { endOfLine(); continue; }
    if (s[i] === '[') {
      const headerStart = i;
      const array = s[i + 1] === '[';
      i += array ? 2 : 1;
      ws();
      const parts = key();
      ws();
      if (array ? !s.startsWith(']]', i) : s[i] !== ']') fail('expected the end of a table header');
      i += array ? 2 : 1;
      endOfLine();
      let cur = root;
      for (const p of parts.slice(0, -1)) {
        let nx = cur.entries.get(p);
        if (nx === undefined) { nx = newTable('implicit'); cur.entries.set(p, nx); }
        if (nx.type === 'aot') nx = nx.items[nx.items.length - 1];
        if (nx.type !== 'table' || nx.how === 'inline' || nx.how === 'inline-dotted') {
          fail(`the header [${parts.join('.')}] extends a value that is not a table`, headerStart);
        }
        cur = nx;
      }
      const last = parts[parts.length - 1];
      const have = cur.entries.get(last);
      if (array) {
        let aot = have;
        if (aot === undefined) { aot = { type: 'aot', items: [] }; cur.entries.set(last, aot); }
        else if (aot.type !== 'aot') fail(`[[${parts.join('.')}]] names a value that is not an array of tables`, headerStart);
        const t = newTable('element');
        t.headerStart = headerStart;
        t.headerEnd = i;
        aot.items.push(t);
        current = t;
      } else {
        let t = have;
        if (t === undefined) { t = newTable('header'); cur.entries.set(last, t); }
        else if (t.type === 'table' && t.how === 'implicit') t.how = 'header';
        else fail(`the table [${parts.join('.')}] is defined twice`, headerStart);
        t.headerStart = headerStart;
        t.headerEnd = i;
        current = t;
      }
      continue;
    }
    const parts = key();
    ws();
    if (s[i] !== '=') fail('expected = after a key');
    i++; ws();
    const v = value();
    endOfLine();
    assign(current, parts, v);
  }
  root.lineAt = lineAt;
  return root;
}
