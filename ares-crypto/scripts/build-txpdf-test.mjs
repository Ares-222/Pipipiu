// Бандлит тест PDF-выгрузки: *.ttf -> binary (Uint8Array), всё остальное in-line.
// Запуск: node scripts/build-txpdf-test.mjs && node /tmp/txpdf-test.mjs
import { build } from 'esbuild';

await build({
  entryPoints: ['scripts/test-txpdf.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2023',
  outfile: '/tmp/txpdf-test.mjs',
  loader: { '.ttf': 'binary' },
  sourcemap: false,
  logLevel: 'silent',
});
console.log('bundle ok: /tmp/txpdf-test.mjs');
