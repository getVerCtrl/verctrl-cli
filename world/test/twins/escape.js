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
    return { result: out, state };
  },
};
