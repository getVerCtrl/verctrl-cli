import { defineConfig } from 'tsup';

/** One file with no dependencies: `verctrl init` copies it into the project, where the AI tools start it. */
export default defineConfig({
  entry: { recorder: 'src/recorder.ts' },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  splitting: false,
  clean: false,
});
