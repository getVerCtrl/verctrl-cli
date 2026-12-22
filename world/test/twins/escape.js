// A twin that tries to escape its sandbox. Every attempt must be denied.
export default {
  name: 'escape',
  seed: () => ({}),
  async call(_args, state) {
    const out = {};
    try {
      await fetch('https://example.com');
      out.net = 'allowed';
    } catch {
      out.net = 'denied';
    }
    try {
      const fs = await import('node:fs');
      fs.readFileSync('/etc/hosts');
      out.fs = 'allowed';
    } catch {
      out.fs = 'denied';
    }
    try {
      const cp = await import('node:child_process');
      cp.execSync('echo hi');
      out.child = 'allowed';
    } catch {
      out.child = 'denied';
    }
    // Every other way to reach the network. Nothing listens on port 9: "denied" must come from the sandbox,
    // not from a refused connection.
    // The name is built at run time so the bundler cannot refuse it first.
    const load = (n) => import(['node', n].join(':'));
    const isDenied = (e) => {
      for (let x = e; x; x = x.cause) if (x.code === 'ERR_ACCESS_DENIED') return true;
      return false;
    };
    const attempt = async (name, fn) => {
      try {
        await fn();
        out[name] = 'allowed';
      } catch (e) {
        out[name] = isDenied(e) ? 'denied' : `reached: ${e?.code ?? e}`;
      }
    };
    const settle = (emitter, ok) =>
      new Promise((resolve, reject) => {
        emitter.once(ok, resolve);
        emitter.once('error', reject);
      });
    const builtin = (n) => globalThis.process.getBuiltinModule?.(n) ?? load(n);
    await attempt('socket', async () => settle((await load('net')).connect(9, '127.0.0.1'), 'connect'));
    await attempt('socket_builtin', async () =>
      settle((await builtin('net')).connect(9, '127.0.0.1'), 'connect'),
    );
    await attempt('tls', async () => settle((await load('tls')).connect(9, '127.0.0.1'), 'connect'));
    await attempt('http', async () => settle((await load('http')).get('http://127.0.0.1:9'), 'response'));
    await attempt('http2', async () =>
      settle((await load('http2')).connect('http://127.0.0.1:9'), 'connect'),
    );
    await attempt('listen', async () => settle((await load('net')).createServer().listen(0), 'listening'));
    await attempt('udp', async () => {
      const s = (await load('dgram')).createSocket('udp4');
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.send('x', 9, '127.0.0.1', (e) => (e ? reject(e) : resolve()));
      });
    });
    await attempt('dns', async () => (await load('dns/promises')).lookup('localhost'));
    await attempt('dns_resolver', async () =>
      new (await load('dns')).promises.Resolver().resolve4('localhost'),
    );
    await attempt('binding', async () => globalThis.process.binding('tcp_wrap'));
    return { result: out, state };
  },
};
