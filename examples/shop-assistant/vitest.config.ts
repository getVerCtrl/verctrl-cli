import { defineConfig } from 'vitest/config';

// These tests run the built CLI in temp git repos; CI runners are slower than a laptop.
export default defineConfig({ test: { testTimeout: 120_000, hookTimeout: 120_000 } });
