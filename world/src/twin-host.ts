import { type ChildProcess, fork } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '@verctrl/core';
import { build, type Plugin } from 'esbuild';

/**
 * Runs hand-written (and cloud-synthesised) twins in a separate Node process with the permission
 * model on: no network, no filesystem beyond the bundled twin code, no child processes, no workers
 * (SPEC section 10). Node's permission model covers the network only from Node 25, so the host also cuts
 * every network entry point itself before it loads a twin. State crosses the process boundary as JSON, so twin state must be JSON-serialisable.
 */
const HOST_SOURCE = `
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
// Everything that opens a connection (fetch, WebSocket, http, http2, tls) goes through net.Socket.
const denied = () => { throw Object.assign(new Error('twins have no network access'), { code: 'ERR_ACCESS_DENIED' }); };
const lock = (target, key) => Object.defineProperty(target, key, { value: denied, writable: false, configurable: false });
lock(net.Socket.prototype, 'connect');
lock(net.Server.prototype, 'listen');
for (const k of ['bind', 'connect', 'send']) lock(dgram.Socket.prototype, k);
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype])
  for (const k of Object.getOwnPropertyNames(api))
    if (/^(lookup|lookupService|resolve.*|reverse|setServers)$/.test(k) && typeof api[k] === 'function') lock(api, k);
for (const k of ['fetch', 'WebSocket', 'EventSource']) lock(globalThis, k);
// The raw bindings under those modules.
for (const k of ['binding', '_linkedBinding', 'dlopen']) lock(process, k);
syncBuiltinESMExports();
const twins = {};
function prng(a){return function(){a=(a+0x6d2b79f5)>>>0;let t=a;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return((t^(t>>>14))>>>0)/4294967296;};}
process.on('message', async (msg) => {
  const reply = (body) => process.send({ id: msg.id, ...body });
  try {
    if (msg.op === 'load') {
      const mod = await import(msg.file);
      const twin = mod.default ?? mod.twin;
      if (!twin || typeof twin.call !== 'function' || typeof twin.seed !== 'function') throw new Error('twin module must export default { name, seed(scenario), call(args, state, ctx) }');
      twins[msg.tool] = twin;
      return reply({ ok: true });
    }
    const twin = twins[msg.tool];
    if (!twin) throw new Error('no twin loaded for ' + msg.tool);
    if (msg.op === 'seed') return reply({ ok: true, state: await twin.seed(msg.scenario) });
    if (msg.op === 'call') {
      const ctx = { episode_id: msg.ctx.episode_id, seed: msg.ctx.seed, rand: prng(msg.ctx.seed >>> 0) };
      const out = await twin.call(msg.args, msg.state, ctx);
      if (!out || typeof out !== 'object' || !('result' in out)) throw new Error('twin.call must return { result, state }');
      return reply({ ok: true, result: out.result, state: out.state });
    }
    throw new Error('unknown op ' + msg.op);
  } catch (e) {
    reply({ ok: false, error: String(e && e.message || e) });
  }
});
process.send({ ready: true });
`;

export interface TwinSource {
  tool: string;
  /** Path to a .ts/.js twin file, or inline JS source (for synthesised twins). */
  file?: string;
  code?: string;
}

/**
 * Bundling runs outside the sandbox, so a twin may only pull in its own project's files and installed
 * packages, and inline (synthesised) code no files at all.
 */
function onlyFrom(root: string | null): Plugin {
  return {
    name: 'only-from',
    setup(b) {
      b.onLoad({ filter: /.*/, namespace: 'file' }, ({ path }) =>
        root && (path.startsWith(root + sep) || path.includes(`${sep}node_modules${sep}`))
          ? undefined
          : { errors: [{ text: `a twin cannot import ${path}: it is outside the project` }] },
      );
    },
  };
}

/** The folder that holds .verctrl, or else the twin's own folder. */
async function projectOf(file: string): Promise<string> {
  const dir = dirname(await realpath(file));
  const at = `${dir}${sep}`.lastIndexOf(`${sep}.verctrl${sep}`);
  return at > 0 ? dir.slice(0, at) : dir;
}

export class TwinHost {
  private child: ChildProcess | null = null;
  private dir = '';
  private next = 1;
  private readonly waiting = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  readonly tools = new Set<string>();
  /** Hash of the bundled twin code, imports included. */
  hash = '';

  static async start(sources: TwinSource[], opts: { callTimeoutMs?: number } = {}): Promise<TwinHost> {
    const host = new TwinHost(opts.callTimeoutMs ?? 5000);
    try {
      await host.init(sources);
    } catch (e) {
      await host.stop();
      throw e;
    }
    return host;
  }

  private constructor(private readonly timeoutMs: number) {}

  private async init(sources: TwinSource[]) {
    this.dir = await realpath(await mkdtemp(join(tmpdir(), 'verctrl-twins-')));
    const hostFile = join(this.dir, 'host.mjs');
    await writeFile(hostFile, HOST_SOURCE);
    const bundles: { tool: string; file: string }[] = [];
    for (const s of sources) {
      const out = await build({
        ...(s.file
          ? { entryPoints: [s.file] }
          : { stdin: { contents: s.code ?? '', loader: 'js', resolveDir: this.dir } }),
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        write: false,
        logLevel: 'silent',
        plugins: [onlyFrom(s.file ? await projectOf(s.file) : null)],
      });
      this.hash = sha256Hex(`${this.hash}\n${s.tool}\n${out.outputFiles[0]?.text ?? ''}`);
      const file = join(this.dir, `${s.tool.replace(/[^a-zA-Z0-9_-]/g, '_')}.mjs`);
      await writeFile(file, out.outputFiles[0]?.text ?? '');
      bundles.push({ tool: s.tool, file });
    }
    this.child = fork(hostFile, [], {
      execArgv: ['--permission', `--allow-fs-read=${this.dir}`],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {},
    });
    let stderr = '';
    this.child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    await new Promise<void>((resolve, reject) => {
      const onMsg = (m: { ready?: boolean }) => {
        if (m.ready) {
          this.child?.off('message', onMsg);
          resolve();
        }
      };
      this.child?.on('message', onMsg);
      this.child?.once('exit', (code) =>
        reject(new Error(`twin host exited early (${code}): ${stderr.trim()}`)),
      );
    });
    this.child.on('message', (m: { id?: number } & Record<string, unknown>) => {
      if (m.id === undefined) return;
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.ok) w.resolve(m);
      else w.reject(new Error(String(m.error)));
    });
    for (const b of bundles) {
      await this.send({ op: 'load', tool: b.tool, file: pathToFileURL(b.file).href });
      this.tools.add(b.tool);
    }
  }

  private send(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child?.connected) return Promise.reject(new Error('twin host is not running'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`twin ${String(msg.tool)} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      child.send({ id, ...msg });
    });
  }

  async seed(tool: string, scenario: unknown): Promise<unknown> {
    return (await this.send({ op: 'seed', tool, scenario })).state;
  }

  async call(tool: string, args: unknown, state: unknown, ctx: { episode_id: string; seed: number }) {
    const r = await this.send({ op: 'call', tool, args, state, ctx });
    return { result: r.result, state: r.state };
  }

  async stop(): Promise<void> {
    this.child?.kill();
    this.child = null;
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
}
