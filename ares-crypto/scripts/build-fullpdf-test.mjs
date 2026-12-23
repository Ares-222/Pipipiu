// Бандлит тест полного отчёта PDF: *.ttf -> binary (Uint8Array), всё остальное in-line.
// Запуск: node scripts/build-fullpdf-test.mjs && node /tmp/fullpdf-test.mjs
import { build } from 'esbuild';

await build({
  entryPoints: ['scripts/test-fullpdf.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2023',
  outfile: '/tmp/fullpdf-test.mjs',
  loader: { '.ttf': 'binary' },
  sourcemap: false,
  logLevel: 'silent',
});
console.log('bundle ok: /tmp/fullpdf-test.mjs');
