import { defineConfig } from 'vitest/config';

// Relative base so the build works from GitHub Pages' /circuit-simulator/ path.
export default defineConfig({
  base: './',
  test: { include: ['tests/**/*.test.ts'] },
});
