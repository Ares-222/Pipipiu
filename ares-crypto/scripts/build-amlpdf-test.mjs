// Бандлит тест AML-досье PDF: *.ttf -> binary (Uint8Array), всё остальное in-line.
// Запуск: node scripts/build-amlpdf-test.mjs && node /tmp/amlpdf-test.mjs
import { build } from 'esbuild';

await build({
  entryPoints: ['scripts/test-amlpdf.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2023',
  outfile: '/tmp/amlpdf-test.mjs',
  loader: { '.ttf': 'binary' },
  sourcemap: false,
  logLevel: 'silent',
});
console.log('bundle ok: /tmp/amlpdf-test.mjs');
