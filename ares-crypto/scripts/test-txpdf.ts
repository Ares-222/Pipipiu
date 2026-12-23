// Тест PDF-выгрузки транзакций (v8): реальная TronGrid-история цели -> buildTxHistoryPdf.
// Запуск: esbuild-бандл из scripts/build-txpdf-test.mjs (loader binary для *.ttf), затем node.

import { writeFileSync } from 'node:fs';
import { makeSandbox } from './sandbox.ts';
import { buildTxHistoryPdf } from '../worker/src/tg/txpdf.ts';

async function main() {
  const { registry } = makeSandbox();
  const addr = 'TK2xgkMBsUp6Hk1R5PjLQUb7mZaASw3AiB';
  console.log('тяну полную историю TronGrid…');
  const t0 = Date.now();
  const txs = await registry.transactionsAll('tron', addr, 500);
  console.log(`получено: ${txs.txs.length} tx (deep=${txs.deep}) за ${(Date.now() - t0) / 1000}с`);
  if (!txs.txs.length) throw new Error('история пуста — проверь TRONGRID_KEY');
  const pdf = await buildTxHistoryPdf(txs.txs, {
    addr, chain: 'tron', deep: txs.deep, cap: txs.txs.length >= 500 ? 500 : undefined,
  });
  const out = '/home/z/my-project/invest/tx_test.pdf';
  writeFileSync(out, pdf);
  console.log(`PDF: ${out} · ${(pdf.length / 1024).toFixed(1)} КБ`);
}

main().catch((e) => { console.error('FAIL:', e); process.exit(1); });
