// Тест полного аналитического отчёта PDF (fullpdf.ts): мок WalletReport со всеми путями
// рендера (verdict/warnings/findings/classification/transit/activity/tokens/AML/TON).
// Запуск: node scripts/build-fullpdf-test.mjs && node /tmp/fullpdf-test.mjs
import { writeFileSync } from 'node:fs';
import { buildFullReportPdf } from '../worker/src/tg/fullpdf.ts';
import type { WalletReport } from '../worker/src/core/types.ts';

const ADDR = 'TK2xgkMBsUp6Hk1R5PjLQUb7mZaASw3AiB';

const hist = Array.from({ length: 24 }, (_, h) => Math.max(0, Math.round(30 * Math.sin((h - 3) / 4) + 8 * Math.cos(h / 2.4))));
hist[14] = 44; hist[15] = 38; hist[2] = 5; hist[3] = 2;

const rep: WalletReport = {
  input: ADDR,
  createdAt: Math.floor(Date.now() / 1000),
  chains: [{
    chain: 'tron',
    partial: false,
    providers: ['TronGrid', 'Tronscan v2'],
    account: {
      chain: 'tron', addr: ADDR, balanceNative: 123456.789, provider: 'trongrid',
      tokens: [
        { symbol: 'USDT', amount: 123456.789, decimals: 6 },
        { symbol: 'USDC', amount: 5000, decimals: 6 },
        { symbol: 'TRX', amount: 900.5, decimals: 6 },
      ],
    },
    txs: Array.from({ length: 61 }, () => ({ direction: 'out', to: 'TNXoiAJ3dctTfNfnkPdFmVPTUAcvitsvHN', asset: 'USDT', amount: 1000, ts: 0 } as never)),
    kpi: {
      received: 8_450_000, receivedCount: 612, sent: 8_100_000, sentCount: 590,
      settledPct: 4.14, counterpartiesIn: 388, counterpartiesOut: 356,
      turnover: 16_550_000, avgTx: 13_500, medianTx: 2_400, maxTx: 950_000,
      activeDays: 214, ageDays: 1_120,
    },
    findings: [
      { id: 'f1', severity: 'red', title: 'Прямой контакт с санкционным адресом', detail: 'Входящий перевод с адреса из списка OFAC SDN (Lazarus Group). Объём 4% входящего потока.', addresses: [{ addr: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSn', label: 'OFAC SDN (кластер)', amounts: '↓38 000 ×1' }] },
      { id: 'f2', severity: 'yellow', title: 'Контакт с миксером Tornado Cash', detail: 'Через 1 хоп от депозитов миксера; доля объёма 18%.', addresses: [{ addr: '0x9a1f...dd42', label: 'Tornado 100 ETH', amounts: '↓190 000 ×3' }] },
      { id: 'f3', severity: 'blue', title: 'Высокая активность в пиковые часы', detail: '14:00–16:00 UTC — 38% объёма; похоже на скриптовую торговую активность.', addresses: [] },
      { id: 'f4', severity: 'gray', title: 'Пыль-переводы', detail: 'Много мелких входов < 10 USDT — характерно для сборных кошельков.', addresses: [] },
    ],
    classification: {
      title: 'Сервисный / торговый кошелёк', confidence: 'mid',
      scores: { fanout: 22, fanin: 18, auto: 64, cexService: 71, transit: 45, personal: 12 },
    },
    transit: {
      matched: 143, ofIn: 612, pct: 23.4, medianHoldMin: 38, under60Pct: 71,
      top: [
        { delayMin: 4, inAmount: 190_000, outAmount: 189_950, to: 'TNXoiAJ3dctTfNfnkPdFmVPTUAcvitsvHN', toLabel: 'Binance' },
        { delayMin: 22, inAmount: 45_000, outAmount: 44_900, to: 'TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSn' },
        { delayMin: 51, inAmount: 12_400, outAmount: 12_100, to: 'TQrY8tryqsYV5EY6yssSb3N7h7YQAVPjFj' },
      ],
    },
    activity: { hist, total: 612, peakFrom: 14, peakTo: 16, peakShare: 38, dayActiveShare: 84, note: 'Дневной профиль с сильным пиком в 14–16 UTC; ночная активность минимальна.' },
    aml: {
      score: 64,
      level: 'high',
      hits: [
        { source: 'ofac', label: 'SDN: Lazarus Group (wallet 0xabc…)', severity: 'critical', hops: 0, path: ['TR...'], volumeShare: 0.04, score: 88, ref: 'OFAC-SDN-24132' },
        { source: 'mixer:tornado:eth', label: 'Tornado Cash 100 ETH', severity: 'red', hops: 1, path: ['TR...', '0x9a...dd42', '0x tornado'], volumeShare: 0.18, contactTs: 1690000000, score: 62, ref: 'GOPLUS-DEP-100ETH' },
        { source: 'scam-db', label: 'ScamSniffer phishing cluster #4471', severity: 'yellow', hops: 2, path: ['TR...', '0x...', '0x...'], volumeShare: 0.11, contactTs: 1720000000, score: 24 },
        { source: 'freeze:usdt', label: 'USDT isBlackListed контрагент', severity: 'red', hops: 0, volumeShare: 0.07, score: 71 },
      ],
      exchangeExit: [
        { addr: 'TNXoiAJ3dctTfNfnkPdFmVPTUAcvitsvHN', label: 'Binance hot wallet 14' },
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
        { addr: 'TQrY8tryqsYV5EY6yssSb3N7h7YQAVPjFj', category: 'personal', amount: 810_500.5, asset: 'USDT', share: 0.1 },
      ],
      disclaimer: 'Вероятностная оценка по публичным данным. Не финансовый совет.',
    },
  } as never],
  verdict: {
    score: 64, level: 'high',
    reasons: [
      'Прямой контакт с адресом из санкционного списка (OFAC SDN)',
      'Косвенная связь с миксером Tornado Cash через 1 хоп (18% объёма)',
      'Замороженные контрагенты USDT в графе (freeze-статус)',
      'Транзитное поведение: 23% входящих уходят дальше за < 60 мин',
    ],
  },
  warnings: ['ЧАСТИЧНЫЕ ДАННЫЕ: история сети отдаётся постранично — риски считаются по выборке'],
};

async function main() {
  const pdf = await buildFullReportPdf(rep);
  const out = '/home/z/my-project/invest/full_test.pdf';
  writeFileSync(out, pdf);
  console.log(`PDF: ${out} · ${(pdf.length / 1024).toFixed(1)} КБ`);
}

main().catch((e) => { console.error('FAIL:', e); process.exit(1); });
