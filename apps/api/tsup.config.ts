import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/server.ts', 'src/worker.ts', 'src/scripts/migrate.ts', 'src/scripts/seed.ts', 'src/scripts/test-model.ts', 'src/scripts/load-workflow.ts', 'src/scripts/reset-settings.ts', 'src/scripts/reset-password.ts'],
  format: ['esm'],
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  splitting: true,
  // The shared workspace package ships TypeScript source, so bundle it in.
  noExternal: [/^@nodstep\//],
});
