// Бандлит E2E v8.4: *.ttf -> binary (Uint8Array), всё остальное in-line.
// Запуск: node scripts/build-v84-test.mjs && node /tmp/v84-test.mjs
import { build } from 'esbuild';

await build({
  entryPoints: ['scripts/test-v84.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2023',
  outfile: '/tmp/v84-test.mjs',
  loader: { '.ttf': 'binary' },
  sourcemap: false,
  logLevel: 'silent',
});
console.log('bundle ok: /tmp/v84-test.mjs');
