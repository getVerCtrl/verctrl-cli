import { colours } from '@verctrl/report';

export interface Ctx {
  json: boolean;
  color: boolean;
  c: ReturnType<typeof colours>;
  /** Human output; suppressed with --json. */
  log(line?: string): void;
  /** Machine output for --json; the last call wins. */
  result(value: unknown): void;
  /** Exit code the command wants (default 0). */
  exit(code: number): void;
  readonly exitCode: number;
  readonly output: unknown;
}

export function makeCtx(opts: { json?: boolean; color?: boolean }): Ctx {
  let exitCode = 0;
  let output: unknown;
  const json = !!opts.json;
  const color =
    !json &&
    (opts.color ?? (process.stdout.isTTY === true && !process.env.NO_COLOR && process.env.TERM !== 'dumb'));
  return {
    json,
    color,
    c: colours(color),
    log(line = '') {
      if (!json) process.stdout.write(`${line}\n`);
    },
    result(v) {
      output = v;
    },
    exit(code) {
      exitCode = code;
    },
    get exitCode() {
      return exitCode;
    },
    get output() {
      return output;
    },
  };
}
