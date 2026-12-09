import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    environment: 'node',
    // file-system-heavy core tests exceed the 5 s default on slower Windows PCs
    testTimeout: 20000,
  },
});
