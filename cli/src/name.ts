/**
 * How to type the next command. After `npm install -g verctrl` it is `verctrl`; started with npx, or from the packages
 * of one project, a bare `verctrl` would not be found. The place it runs from tells, not the environment: that is
 * handed down to programs started later.
 */
export const nameFor = (path: string): string =>
  /[\\/]_npx[\\/]|[\\/]node_modules[\\/]\.bin[\\/]/.test(path) ? 'npx verctrl' : 'verctrl';
export const CLI = nameFor(process.argv[1] ?? '');
