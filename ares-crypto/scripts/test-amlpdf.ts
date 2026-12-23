// Тест AML/KYT-досье PDF в воркере (amlpdf.ts): мок WalletReport с полным набором
// полей — все пути рендера (hits/freeze/exposure/topOut/KYC/KPI/partial). Запуск как
// у txpdf: node scripts/build-amlpdf-test.mjs && node /tmp/amlpdf-test.mjs
import { writeFileSync } from 'node:fs';
import { buildAmlPdf } from '../worker/src/tg/amlpdf.ts';
import type { WalletReport } from '../worker/src/core/types.ts';

const ADDR = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'; // USDT-депозит Tether Treasury — известный

const rep: WalletReport = {
  input: ADDR,
  createdAt: Math.floor(Date.now() / 1000),
  chains: [{
    chain: 'tron',
    partial: true,
    account: {
      addr: ADDR, balanceNative: 123456.789, tokens: [
        { asset: 'USDT', balance: 123456.789 }, { asset: 'USDC', balance: 5000 },
        { asset: 'TRX', balance: 900.5 },
      ],
    },
    txs: Array.from({ length: 47 }, () => ({} as never)),
    kpi: {
      received: 8_450_000, receivedCount: 612, sent: 8_100_000, sentCount: 590,
      settledPct: 4.14, counterpartiesIn: 388, counterpartiesOut: 356,
      turnover: 16_550_000, avgTx: 13_500, medianTx: 2_400, maxTx: 950_000,
      activeDays: 214, ageDays: 1_120,
    },
    findings: [],
    aml: {
      score: 64,
      level: 'high',
      hits: [
        { source: 'mixer:tornado:eth', label: 'Tornado Cash 100 ETH', severity: 'red', hops: 1, path: ['TR...', '0x9a...dd42', '0x tornado'], volumeShare: 0.18, contactTs: 1690000000, score: 62, ref: 'GOPLUS-DEP-100ETH' },
        { source: 'ofac', label: 'SDN: Lazarus Group (wallet 0xabc…)', severity: 'critical', hops: 0, path: ['TR...'], volumeShare: 0.04, score: 88, ref: 'OFAC-SDN-24132' },
        { source: 'scam-db', label: 'ScamSniffer phishing cluster #4471', severity: 'yellow', hops: 2, path: ['TR...', '0x...', '0x...'], volumeShare: 0.11, contactTs: 1720000000, score: 24 },
        { source: 'freeze:usdt', label: 'USDT isBlackListed контрагент', severity: 'red', hops: 0, volumeShare: 0.07, score: 71 },
        { source: 'mixer:rails', severity: 'blue', hops: 3, path: ['TR...', 'a', 'b', 'c'], volumeShare: 0.02, score: 9 },
      ],
      exchangeExit: [
        { addr: 'TNXoiAJ3dctTfNfnkPdFmVPTUAcvitsvHN', label: 'Binance hot wallet 14' },
        { addr: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSn', label: 'OKX 3' },
      ],
      exposure: [
        { key: 'cex', ru: 'Биржи (KYC-депозиты)', pct: 46.2, tone: 'blue' },
        { key: 'p2p', ru: 'P2P-рынок', pct: 21.5, tone: 'warn' },
        { key: 'mixer', ru: 'Миксеры', pct: 18.0, tone: 'bad' },
        { key: 'defi', ru: 'DeFi/DEX', pct: 9.7, tone: 'blue' },
        { key: 'unknown', ru: 'Неразмеченные адреса', pct: 4.6, tone: 'dim' },
      ],
      topOut: [
        { addr: 'TNXoiAJ3dctTfNfnkPdFmVPTUAcvitsvHN', label: 'Binance', category: 'cex', amount: 2_400_000, asset: 'USDT', usd: 2_400_000, share: 0.296 },
        { addr: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSn', label: 'OKX', category: 'cex', amount: 1_100_000, asset: 'USDT', usd: 1_100_000, share: 0.135 },
        { addr: 'TQrY8tryqsYV5EY6yssSb3N7h7YQAVPjFj', category: 'personal', amount: 810_500.5, asset: 'USDT', share: 0.1 },
        { addr: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', label: 'vitalik.eth', category: 'personal', amount: 300_000, asset: 'USDT', usd: 300_000, share: 0.037 },
      ],
      disclaimer: 'Вероятностная оценка по публичным данным. Не финансовый совет.',
    },
  } as never],
  verdict: { score: 64, level: 'high', reasons: [] },
  warnings: [],
};

async function main() {
  const pdf = await buildAmlPdf(rep);
  const out = '/home/z/my-project/invest/aml_test.pdf';
  writeFileSync(out, pdf);
  console.log(`PDF: ${out} · ${(pdf.length / 1024).toFixed(1)} КБ`);
}

main().catch((e) => { console.error('FAIL:', e); process.exit(1); });
