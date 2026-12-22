export * from './diff.js';
export * from './hash.js';
export * from './prng.js';
export * from './schemas.js';
export * from './taxonomy.js';
export * from './types.js';

/** Exit codes shared by every verctrl command (SPEC section 8). */
export const ExitCode = {
  Pass: 0,
  Blocked: 1,
  Usage: 2,
  Infrastructure: 3,
} as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];
export * from './json-schema.js';
export * from './language.js';
