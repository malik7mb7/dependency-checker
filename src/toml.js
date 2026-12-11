// A small TOML reader: enough for pyproject.toml (tables, arrays of tables, dotted keys,
// strings, arrays, inline tables, booleans, numbers). Dates are kept as strings.
// Tables are objects without a prototype, and keys that could change object
// prototypes (__proto__, constructor, prototype) are refused.

export class TomlError extends Error {}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const table = () => Object.create(null);

export function parseToml(text) {
  const p = new Parser(String(text).replace(/\r\n?/g, "\n"));
  return p.parse();
}

class Parser {
  constructor(src) {
    this.s = src;
    this.i = 0;
    this.root = table();
    this.current = this.root;
  }

  fail(msg) {
    const line = this.s.slice(0, this.i).split("\n").length;
    throw new TomlError(`${msg} (line ${line})`);
  }

  ws() {
    while (this.i < this.s.length && (this.s[this.i] === " " || this.s[this.i] === "\t")) this.i++;
  }

  // Whitespace, newlines and comments (inside arrays).
  wsAll() {
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === "\n") this.i++;
      else if (c === "#") this.skipComment();
      else break;
    }
  }

  skipComment() {
    while (this.i < this.s.length && this.s[this.i] !== "\n") this.i++;
  }

  endOfLine() {
    this.ws();
    if (this.s[this.i] === "#") this.skipComment();
    if (this.i < this.s.length && this.s[this.i] !== "\n") this.fail("expected end of line");
    this.i++;
  }

  parse() {
    while (this.i < this.s.length) {
      this.ws();
      const c = this.s[this.i];
      if (c === "\n") this.i++;
      else if (c === "#") this.skipComment();
      else if (c === "[") this.header();
      else {
        this.keyValue(this.current);
        this.endOfLine();
      }
    }
    return this.root;
  }

  header() {
    const isArray = this.s.startsWith("[[", this.i);
    this.i += isArray ? 2 : 1;
    this.ws();
    const keys = this.key();
    this.ws();
    if (!this.s.startsWith(isArray ? "]]" : "]", this.i)) this.fail("unclosed table header");
    this.i += isArray ? 2 : 1;
    let t = this.root;
    for (let k = 0; k < keys.length - 1; k++) t = descend(t, keys[k], this);
    const last = keys[keys.length - 1];
    if (isArray) {
      if (t[last] === undefined) t[last] = [];
      if (!Array.isArray(t[last])) this.fail(`"${last}" is not an array of tables`);
      const obj = table();
      t[last].push(obj);
      this.current = obj;
    } else {
      if (t[last] === undefined) t[last] = table();
      if (typeof t[last] !== "object" || Array.isArray(t[last])) this.fail(`"${last}" is not a table`);
      this.current = t[last];
    }
    this.endOfLine();
  }

  key() {
    const parts = [];
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === '"' || c === "'") parts.push(this.string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i, this.i + 256));
        if (!m) this.fail("expected a key");
        parts.push(m[0]);
        this.i += m[0].length;
      }
      if (FORBIDDEN_KEYS.has(parts[parts.length - 1])) this.fail(`the key "${parts[parts.length - 1]}" is not allowed`);
      this.ws();
      if (this.s[this.i] === ".") this.i++;
      else return parts;
    }
  }

  keyValue(target) {
    const keys = this.key();
    this.ws();
    if (this.s[this.i] !== "=") this.fail("expected =");
    this.i++;
    this.ws();
    const value = this.value();
    let t = target;
    for (let k = 0; k < keys.length - 1; k++) t = descend(t, keys[k], this);
    t[keys[keys.length - 1]] = value;
  }

  value() {
    const c = this.s[this.i];
    if (c === '"' || c === "'") return this.string();
    if (c === "[") return this.array();
    if (c === "{") return this.inlineTable();
    const m = /^[^\s,\]}#]+/.exec(this.s.slice(this.i, this.i + 256));
    if (!m) this.fail("expected a value");
    this.i += m[0].length;
    const v = m[0];
    if (v === "true") return true;
    if (v === "false") return false;
    const n = Number(v.replace(/_/g, ""));
    return Number.isFinite(n) && /^[+-]?[\d_.eE+-]+$/.test(v) ? n : v;
  }

  string() {
    const q = this.s[this.i];
    const triple = this.s.startsWith(q.repeat(3), this.i);
    if (triple) {
      this.i += 3;
      if (this.s[this.i] === "\n") this.i++;
      const end = this.s.indexOf(q.repeat(3), this.i);
      if (end === -1) this.fail("unclosed multi-line string");
      const raw = this.s.slice(this.i, end);
      this.i = end + 3;
      return q === '"' ? unescape(raw, this) : raw;
    }
    this.i++;
    let out = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === "\n") break;
      if (c === q) {
        this.i++;
        return q === '"' ? unescape(out, this) : out;
      }
      if (c === "\\" && q === '"') {
        out += c + this.s[this.i + 1];
        this.i += 2;
        continue;
      }
      out += c;
      this.i++;
    }
    this.fail("unclosed string");
  }

  array() {
    this.i++;
    const out = [];
    for (;;) {
      this.wsAll();
      if (this.s[this.i] === "]") {
        this.i++;
        return out;
      }
      out.push(this.value());
      this.wsAll();
      if (this.s[this.i] === ",") this.i++;
      else if (this.s[this.i] !== "]") this.fail("expected , or ] in array");
    }
  }

  inlineTable() {
    this.i++;
    const out = table();
    this.ws();
    if (this.s[this.i] === "}") {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      this.keyValue(out);
      this.ws();
      if (this.s[this.i] === ",") this.i++;
      else if (this.s[this.i] === "}") {
        this.i++;
        return out;
      } else this.fail("expected , or } in inline table");
    }
  }
}

function descend(t, k, p) {
  if (t[k] === undefined) t[k] = table();
  let next = t[k];
  if (Array.isArray(next)) next = next[next.length - 1];
  if (!next || typeof next !== "object") p.fail(`"${k}" is not a table`);
  return next;
}

function unescape(s, p) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[btnfr"\\]|\n\s*)/g, (m, e) => {
    if (e[0] === "u" || e[0] === "U") return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (e[0] === "\n") return "";
    const map = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    if (map[e] === undefined) p.fail("bad escape");
    return map[e];
  });
}
