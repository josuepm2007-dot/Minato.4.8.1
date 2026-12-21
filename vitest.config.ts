import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./tests/vitest.setup.ts'],
    exclude: ['node_modules/**', 'dist/**', '.minato-backups/**'],
  },
});
