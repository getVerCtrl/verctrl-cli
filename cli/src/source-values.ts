/**
 * Reads constant values written in an agent's own source code (TypeScript, JavaScript or Python), so a
 * prompt or tool list that lives in code can be snapshotted where it is: `src/agent.ts#SYSTEM_PROMPT`.
 * Static only: it never runs the user's code. A value it cannot read as a plain literal (a variable,
 * a function call, a string with ${...} in it) is reported, never guessed.
 */

export type Literal = string | number | boolean | null | Literal[] | { [k: string]: Literal };

const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i;
export const isSourceFile = (path: string) => SOURCE.test(path);

/** `path#name` → [path, name]; a plain path → [path, null]. */
export function splitRef(ref: string): [string, string | null] {
  const i = ref.lastIndexOf('#');
  return i > 0 ? [ref.slice(0, i), ref.slice(i + 1)] : [ref, null];
}

class Reader {
  i = 0;
  constructor(readonly s: string) {}
  ws() {
    for (;;) {
      while (this.i < this.s.length && /\s/.test(this.s[this.i] as string)) this.i++;
      if (this.s.startsWith('//', this.i) || (this.s[this.i] === '#' && !this.s.startsWith('#{', this.i))) {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i++;
      } else if (this.s.startsWith('/*', this.i)) {
        const end = this.s.indexOf('*/', this.i + 2);
        this.i = end < 0 ? this.s.length : end + 2;
      } else return;
    }
  }
  string(): string | null {
    const s = this.s;
    let prefix = '';
    // Python string prefixes: r, u, b (f-strings are not constant).
    const m = /^[rRuU]?(?=["'])/.exec(s.slice(this.i, this.i + 2));
    if (m?.[0]) {
      prefix = m[0];
      this.i += prefix.length;
    }
    const raw = /r/i.test(prefix);
    for (const q of ['"""', "'''"]) {
      if (s.startsWith(q, this.i)) {
        const end = s.indexOf(q, this.i + 3);
        if (end < 0) return null;
        const body = s.slice(this.i + 3, end);
        this.i = end + 3;
        return (raw ? body : unescapeText(body)).replace(/^\n/, '');
      }
    }
    const q = s[this.i];
    if (q !== '"' && q !== "'" && q !== '`') return null;
    let out = '';
    let j = this.i + 1;
    while (j < s.length && s[j] !== q) {
      if (q === '`' && s.startsWith('${', j)) return null; // interpolated: not a constant
      if (s[j] === '\\' && !raw) {
        out += s.slice(j, j + 2);
        j += 2;
        continue;
      }
      if (q !== '`' && s[j] === '\n') return null;
      out += s[j];
      j++;
    }
    if (j >= s.length) return null;
    this.i = j + 1;
    return raw ? out : unescapeText(out);
  }
  value(): Literal | undefined {
    this.ws();
    const s = this.s;
    const c = s[this.i];
    if (c === '[' || (c === '(' && this.isTuple())) {
      const close = c === '[' ? ']' : ')';
      this.i++;
      const arr: Literal[] = [];
      for (;;) {
        this.ws();
        if (s[this.i] === close) {
          this.i++;
          return arr;
        }
        const v = this.value();
        if (v === undefined) return undefined;
        arr.push(v);
        this.ws();
        if (s[this.i] === ',') this.i++;
        else if (s[this.i] !== close) return undefined;
      }
    }
    if (c === '{') {
      this.i++;
      const obj: Record<string, Literal> = {};
      for (;;) {
        this.ws();
        if (s[this.i] === '}') {
          this.i++;
          return obj;
        }
        let key: string | null = null;
        if (s[this.i] === '"' || s[this.i] === "'") key = this.string();
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(this.i));
          if (m) {
            key = m[0];
            this.i += key.length;
          }
        }
        if (key === null) return undefined;
        this.ws();
        if (s[this.i] !== ':') return undefined;
        this.i++;
        const v = this.value();
        if (v === undefined) return undefined;
        obj[key] = v;
        this.ws();
        if (s[this.i] === ',') this.i++;
        else if (s[this.i] !== '}') return undefined;
      }
    }
    if (c === '(') {
      // A parenthesised string, as Python writes long prompts: ("a" "b").
      this.i++;
      const v = this.concat();
      this.ws();
      if (v === undefined || s[this.i] !== ')') return undefined;
      this.i++;
      return v;
    }
    if (/["'`]/.test(c ?? '') || /^[rRuU]["']/.test(s.slice(this.i, this.i + 2))) return this.concat();
    const num = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(this.i));
    if (num) {
      this.i += num[0].length;
      return Number(num[0]);
    }
    const word = /^[A-Za-z_]\w*/.exec(s.slice(this.i))?.[0];
    const constants: Record<string, Literal> = {
      true: true,
      True: true,
      false: false,
      False: false,
      null: null,
      None: null,
      undefined: null,
    };
    if (word !== undefined && Object.hasOwn(constants, word)) {
      this.i += word.length;
      return constants[word] as Literal;
    }
    return undefined;
  }
  /** Strings joined with + (JS) or side by side (Python). */
  concat(): string | undefined {
    let out = this.string();
    if (out === null) return undefined;
    for (;;) {
      const save = this.i;
      this.ws();
      if (this.s[this.i] === '+') {
        this.i++;
        this.ws();
      }
      const next = /["'`]/.test(this.s[this.i] ?? '') ? this.string() : null;
      if (next === null) {
        this.i = save;
        return out;
      }
      out += next;
    }
  }
  isTuple() {
    // `(` starts a tuple/array only when it is not a parenthesised string.
    const rest = this.s.slice(this.i + 1).trimStart();
    return !/^["'`]/.test(rest) && !/^[rRuU]["']/.test(rest);
  }
}

function unescapeText(s: string): string {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/gs, (_, e: string) => {
    if (e[0] === 'u') return String.fromCodePoint(Number.parseInt(e.replace(/[u{}]/g, ''), 16));
    if (e[0] === 'x') return String.fromCharCode(Number.parseInt(e.slice(1), 16));
    return ({ n: '\n', t: '\t', r: '\r', '0': '\0', '\n': '' } as Record<string, string>)[e] ?? e;
  });
}

/** Where `name` is assigned (const/let/var/export, or a Python module-level assignment), with an optional type. */
function assignmentAt(text: string, name: string): number | null {
  const re = new RegExp(
    `(^|\\n)[ \\t]*(?:export\\s+)?(?:(?:const|let|var)\\s+)?${name.replace(/[$]/g, '\\$')}\\s*(?::[^=\\n]+)?=(?!=)`,
  );
  const m = re.exec(text);
  return m ? m.index + m[0].length : null;
}

/** Where a value is given inside a call or an object: `system: '…'` (JavaScript) or `system="…"` (Python). */
function propertyAt(text: string, name: string): number | null {
  const m = new RegExp(`[{,(\\n]\\s*["']?${name.replace(/[$]/g, '\\$')}["']?\\s*[:=](?![=:])`).exec(text);
  return m ? m.index + m[0].length : null;
}

/** The literal value assigned to `name` in a source file, or undefined when it is not a plain literal. */
export function readSourceValue(text: string, name: string): Literal | undefined {
  const assigned = assignmentAt(text, name);
  const v = assigned === null ? undefined : literalAt(text, assigned);
  if (v !== undefined) return v;
  const inside = propertyAt(text, name);
  return inside === null ? undefined : literalAt(text, inside);
}

function literalAt(text: string, at: number): Literal | undefined {
  const r = new Reader(text);
  r.i = at;
  let v = r.value();
  if (v === undefined) return undefined;
  // A prompt written as a list of lines: ['…', '…'].join('\n').
  const join = /^\s*\.join\(\s*/.exec(text.slice(r.i));
  if (join && Array.isArray(v) && v.every((x) => typeof x === 'string')) {
    r.i += join[0].length;
    const sep = r.string();
    r.ws();
    if (sep === null || text[r.i] !== ')') return undefined;
    r.i++;
    v = v.join(sep);
  }
  // What follows must end the expression (`as const`, `satisfies X`, `;` or the next statement), not
  // continue it (a call, a property, an operator): then the value is not this literal alone.
  r.ws();
  return /^(\.|\(|\[|\?|\|\||&&|\*|-|\/(?![/*]))/.test(text.slice(r.i, r.i + 2)) ? undefined : v;
}

export interface SourceFindings {
  prompts: { ref: string; chars: number }[];
  tools: { ref: string; count: number }[];
  /** Prompts with values filled in while the app runs, as `path:line`: they cannot be read as they are sent. */
  filled: string[];
}

const PROMPT_NAME =
  /^([a-z]+_)*(system_?prompt|system_?message|system|instructions?|prompt|system_?instructions?|agent_?prompt)$/i;
const TOOLS_NAME = /^(tools|tool_?defs|tool_?definitions|tool_?schemas|functions|tools_?list)$/i;

/** A prompt with values in it: `… ${value} …` in JavaScript, f"… {value} …" in Python. */
const FILLED =
  /(?:^|[\n{,(])[ \t]*(?:export\s+)?(?:(?:const|let|var)\s+)?["']?([A-Za-z_$][\w$]*)["']?\s*[:=]\s*(?:`(?=(?:[^`\\]|\\.){0,20000}?\$\{)|[rR]?[fF][rR]?(?=["']))/g;

/** Prompts and tool lists written in an agent's source files (for `verctrl init`). */
export function findInSource(files: { path: string; text: string }[]): SourceFindings {
  const out: SourceFindings = { prompts: [], tools: [], filled: [] };
  for (const { path, text } of files) {
    const names = new Set(
      [
        ...text.matchAll(
          /(?:^|\n)[ \t]*(?:export\s+)?(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=(?!=)/g,
        ),
      ].map((m) => m[1] as string),
    );
    // Given straight to the call: generateText({ system: '…' }), Agent(instructions="…").
    for (const m of text.matchAll(
      /[{,(\n]\s*(system|instructions|systemInstruction|system_instruction)\s*[:=]\s*["'`[]/g,
    ))
      names.add(m[1] as string);
    for (const m of text.matchAll(FILLED))
      if (PROMPT_NAME.test(m[1] as string))
        out.filled.push(`${path}:${text.slice(0, m.index + m[0].length).split('\n').length}`);
    for (const name of names) {
      if (PROMPT_NAME.test(name)) {
        const v = readSourceValue(text, name);
        if (typeof v === 'string' && v.trim().length >= 40)
          out.prompts.push({ ref: `${path}#${name}`, chars: v.length });
      } else if (TOOLS_NAME.test(name)) {
        const v = readSourceValue(text, name);
        if (Array.isArray(v)) {
          const count = v.filter(
            (t) =>
              t &&
              typeof t === 'object' &&
              !Array.isArray(t) &&
              (typeof (t as Record<string, Literal>).name === 'string' ||
                typeof ((t as Record<string, Literal>).function as Record<string, Literal> | undefined)
                  ?.name === 'string'),
          ).length;
          if (count) out.tools.push({ ref: `${path}#${name}`, count });
        }
      }
    }
  }
  return out;
}
