// PDF-выгрузка «все транзакции» для /transh (v8). pdf-lib + fontkit; кириллица через
// DejaVu-сабсеты (wrangler Data rule → ArrayBuffer). Таблица строится вручную (в pdf-lib
// нет autotable), ссылки на эксплорер — Link-аннотации поверх txid. Без эмодзи: глифы
// вне сабсета печатались бы как пусто.

import { PDFDocument, PDFFont, PDFPage, rgb, PDFArray, PDFName, PDFString, PDFRef, PDFPageLeaf } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import sansBuf from './fonts/DejaVuSans.subset.ttf';
import sansBoldBuf from './fonts/DejaVuSans-Bold.subset.ttf';
import monoBuf from './fonts/DejaVuSansMono.subset.ttf';
import type { Tx } from '../core/types.ts';

const A4_W = 595.28, A4_H = 841.89, MARGIN = 36;
// v8.4 (заказчик): колонка «Контрагент» расширена под ПОЛНЫЙ адрес (TRON 34 / ETH 42 симв.);
// колонка TxID ужата — ссылка всё равно короткая и кликабельная.
const COL = [22, 66, 12, 78, 236, 109.28]; // № время стрелка сумма контрагент txid
const TABLE_X = MARGIN;
const TABLE_W = COL.reduce((a, b) => a + b, 0);

// Палитра «как остальные отчёты» (23.12): глубокий чёрный + Rosso Corsa — та же, что
// в AML-досье (makeAmlPdf.ts / amlpdf.ts). Фон и красная полоса на каждой странице.
const C_BG = rgb(0.027, 0.027, 0.031);       // #070708 фон страниц
const C_FERRARI = rgb(0.831, 0, 0);          // Rosso Corsa #D40000
const C_PANEL = rgb(0.063, 0.063, 0.071);    // #101012 шапка таблицы и зебра
const C_BORDER = rgb(0.161, 0.161, 0.184);   // #292930 линии
const C_IN = rgb(0, 0.902, 0.463);           // #00e676 входящие
const C_OUT = rgb(0.831, 0, 0);              // исходящие — Феррари
const C_TEXT = rgb(0.949, 0.949, 0.953);     // #f2f2f3 основной текст
const C_MUTED = rgb(0.541, 0.541, 0.565);    // #8a8a90 вторичный
const C_INFO = rgb(0.373, 0.69, 1);          // #5fb0ff txid-ссылки и метки

const NB = '\u00A0';
const ARROW_IN = '\u25BC';   // ▼
const ARROW_OUT = '\u25B2';  // ▲
const ARROW_SELF = '\u21BA'; // ↺

export function explorerTxUrl(chain: string, hash: string): string | null {
  switch (chain) {
    case 'tron': return `https://tronscan.org/#/transaction/${hash}`;
    case 'eth': return `https://etherscan.io/tx/${hash}`;
    case 'bsc': return `https://bscscan.com/tx/${hash}`;
    case 'polygon': return `https://polygonscan.com/tx/${hash}`;
    case 'ton': return `https://tonviewer.com/transaction/${hash}`;
    case 'btc': return `https://mempool.space/tx/${hash}`;
    case 'sol': return `https://solscan.io/tx/${hash}`;
    default: return null;
  }
}

export const CHAIN_NAMES: Record<string, string> = {
  tron: 'TRON (TRX / TRC-20)', eth: 'Ethereum', bsc: 'BNB Chain', polygon: 'Polygon',
  op: 'Optimism', arb: 'Arbitrum', base: 'Base', ton: 'TON', btc: 'Bitcoin', sol: 'Solana',
};

function fmtAmount(v: number): string {
  const s = v.toFixed(6).replace(/\.?0+$/, '');
  const [int, frac] = s.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, NB);
  return frac ? `${grouped}.${frac}` : grouped;
}

function fmtDate(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${String(d.getUTCFullYear()).slice(2)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function shortHash(h: string): string {
  return h.length > 18 ? `${h.slice(0, 8)}${'\u2026'}${h.slice(-6)}` : h;
}

// Link-аннотация (public recipe pdf-lib): Rect в координатах от нижнего левого угла.
function addLink(doc: PDFDocument, page: PDFPage, x: number, yBottom: number, w: number, h: number, url: string): void {
  const ctx = doc.context;
  const annot = ctx.obj({
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Link'),
    Rect: [x, yBottom, x + w, yBottom + h],
    Border: [0, 0, 0],
    A: { Type: PDFName.of('Action'), S: PDFName.of('URI'), URI: PDFString.of(url) },
  });
  const ref = ctx.register(annot) as PDFRef;
  const leaf: PDFPageLeaf = page.node;
  const existing = leaf.get(PDFName.of('Annots'));
  if (existing instanceof PDFArray) existing.push(ref);
  else leaf.set(PDFName.of('Annots'), ctx.obj([ref]));
}

export interface TxPdfMeta {
  addr: string;
  chain: string;
  deep: boolean;   // удалось ли пройтись по полной истории (fingerprint-пагинация)
  cap?: number;    // достигнут ли лимит выгрузки
}

export async function buildTxHistoryPdf(txs: Tx[], meta: TxPdfMeta): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const sans = await doc.embedFont(sansBuf, { subset: true });
  const bold = await doc.embedFont(sansBoldBuf, { subset: true });
  const mono = await doc.embedFont(monoBuf, { subset: true });

  doc.setTitle(`История транзакций ${meta.addr}`);
  doc.setAuthor('Z.ai');
  doc.setCreator('Ares Crypto-Analytics');

  const chainName = CHAIN_NAMES[meta.chain] ?? meta.chain;
  const sorted = [...txs].sort((a, b) => b.ts - a.ts);
  const from = sorted.length ? fmtDate(sorted[sorted.length - 1].ts) : '';
  const to = sorted.length ? fmtDate(sorted[0].ts) : '';

  // суммы по активам (self не учитываем): asset -> [in, out]
  const sums = new Map<string, { in: number; out: number; count: number }>();
  for (const t of sorted) {
    const s = sums.get(t.asset) ?? { in: 0, out: 0, count: 0 };
    s.count++;
    if (t.direction === 'in') s.in += t.amount;
    if (t.direction === 'out') s.out += t.amount;
    sums.set(t.asset, s);
  }
  const topAssets = [...sums.entries()].sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out)).slice(0, 4);
  const inCount = sorted.filter((t) => t.direction === 'in').length;
  const outCount = sorted.filter((t) => t.direction === 'out').length;

  const note = meta.cap
    ? `Выгружены последние ${sorted.length} операций (лимит выгрузки); полная история — в эксплорере.`
    : meta.deep
      ? `Выгружены все найденные операции: ${sorted.length}.`
      : `Выгружены последние ${sorted.length} операций (история этой сети отдаётся одной страницей).`;

  // ---- шапка документа (только на первой странице) ----
  const pages: PDFPage[] = [];
  const page = doc.addPage([A4_W, A4_H]);
  pages.push(page);

  const draw = (p: PDFPage, text: string, x: number, yTop: number, size: number, font: PDFFont, color = C_TEXT) => {
    p.drawText(text, { x, y: yTop - size, size, font, color });
  };

  // фон + красная полоса + шапка-колонтитул на каждой странице (стиль AML-досье)
  const paintPage = (p: PDFPage): void => {
    p.drawRectangle({ x: 0, y: 0, width: A4_W, height: A4_H, color: C_BG });
    p.drawRectangle({ x: 0, y: A4_H - 7, width: A4_W, height: 7, color: C_FERRARI });
    draw(p, 'ARES CRYPTO · ВЫГРУЗКА ТРАНЗАКЦИЙ', MARGIN, A4_H - 38, 8, bold, C_FERRARI);
    draw(p, 'ПУБЛИЧНЫЕ БЛОКЧЕЙН-ДАННЫЕ', A4_W - MARGIN - sans.widthOfTextAtSize('ПУБЛИЧНЫЕ БЛОКЧЕЙН-ДАННЫЕ', 8), A4_H - 38, 8, sans, C_MUTED);
    p.drawLine({ start: { x: MARGIN, y: A4_H - 54 }, end: { x: A4_W - MARGIN, y: A4_H - 54 }, thickness: 0.6, color: C_BORDER });
  };

  paintPage(page);
  let y = A4_H - 66; // курсор сверху вниз; pdf-y = y - смещение

  draw(page, 'История транзакций', MARGIN, y, 20, bold, C_TEXT);
  y -= 26;
  draw(page, meta.addr, MARGIN, y, 10, mono, C_INFO);
  y -= 16;
  draw(page, `Сеть: ${chainName}  ·  период: ${from} — ${to} (UTC)  ·  входящих: ${inCount}  ·  исходящих: ${outCount}`, MARGIN, y, 8, sans, C_MUTED);
  y -= 12;
  const sumLine = topAssets.map(([a, s]) => `${a}: +${fmtAmount(s.in)} / -${fmtAmount(s.out)}`).join(`   ·   `);
  if (sumLine) { draw(page, `Итоги по активам: ${sumLine}`, MARGIN, y, 8, sans, C_MUTED); y -= 12; }
  draw(page, note, MARGIN, y, 8, sans, C_MUTED);
  y -= 12;
  draw(page, `Сформировано: ${fmtDate(Math.floor(Date.now() / 1000))} UTC · данные публичных блокчейнов`, MARGIN, y, 7, sans, C_MUTED);
  y -= 14;

  // ---- шапка таблицы ----
  const heads = ['#', 'Время', '', 'Сумма / токен', 'Контрагент (полный адрес)', 'TxID (клик — эксплорер)'];
  const drawTableHeader = (p: PDFPage) => {
    p.drawRectangle({ x: TABLE_X, y: y - 14, width: TABLE_W, height: 14, color: C_PANEL });
    let x = TABLE_X;
    for (let i = 0; i < heads.length; i++) {
      draw(p, heads[i], x + 4, y - 4, 7.5, bold, C_MUTED);
      x += COL[i];
    }
    y -= 14;
  };
  drawTableHeader(page);

  // ---- строки ----
  const bottomLimit = MARGIN + 18; // место под футер
  for (let i = 0; i < sorted.length; i++) {
    if (y < bottomLimit + 12) {
      const np = doc.addPage([A4_W, A4_H]);
      pages.push(np);
      paintPage(np);
      y = A4_H - 56;
      drawTableHeader(np);
    }
    const t = sorted[i];
    const isIn = t.direction === 'in';
    const isOut = t.direction === 'out';
    const label = isIn ? t.labelFrom?.name : t.labelTo?.name;
    const rowH = label ? 21 : 12.6; // v8.4: у строки с меткой — вторая строка, адрес не режется
    if (i % 2 === 1) {
      pages[pages.length - 1].drawRectangle({ x: TABLE_X, y: y - rowH, width: TABLE_W, height: rowH, color: C_PANEL });
    }
    const p = pages[pages.length - 1];
    let x = TABLE_X;
    const arrow = isIn ? ARROW_IN : isOut ? ARROW_OUT : ARROW_SELF;
    const dirColor = isIn ? C_IN : isOut ? C_OUT : C_MUTED;

    draw(p, String(i + 1), x + 4, y - 2.5, 7.8, sans, C_MUTED);
    x += COL[0];
    draw(p, fmtDate(t.ts), x + 4, y - 2.5, 7.8, sans, C_TEXT);
    x += COL[1];
    draw(p, arrow, x + 3, y - 2.5, 7.8, sans, dirColor);
    x += COL[2];
    const sign = isIn ? '+' : isOut ? '-' : '';
    draw(p, `${sign}${fmtAmount(t.amount)} ${t.asset}`, x + 4, y - 2.5, 6.8, mono, C_TEXT);
    x += COL[3];
    const cp = isIn ? t.from : t.to;
    // v8.4 (заказчик): полный адрес кошелька; длинные (BTC/SOL/ETH) — мельче, но целиком
    const addrSize = cp.length > 38 ? 5.8 : 6.8;
    draw(p, cp, x + 4, y - 2.5, addrSize, mono, label ? C_INFO : C_TEXT);
    if (label) draw(p, label.slice(0, 34), x + 4, y - 12.3, 6.3, sans, C_INFO);
    x += COL[4];
    const hashText = shortHash(t.hash);
    draw(p, hashText, x + 4, y - 2.5, 6.8, mono, C_INFO);
    const url = explorerTxUrl(t.chain, t.hash);
    if (url) addLink(doc, p, x + 3, y - rowH + 1, COL[5] - 6, rowH - 2, url);

    // нижняя граница строки
    p.drawLine({ start: { x: TABLE_X, y: y - rowH }, end: { x: TABLE_X + TABLE_W, y: y - rowH }, thickness: 0.4, color: C_BORDER });
    y -= rowH;
  }

  // ---- футеры всех страниц (номера) ----
  for (let i = 0; i < pages.length; i++) {
    draw(pages[i], 'ARES CRYPTO · выгрузка транзакций · вероятностные данные публичных блокчейнов', MARGIN, 24, 7, sans, C_MUTED);
    const num = `стр. ${i + 1} из ${pages.length}`;
    const w = bold.widthOfTextAtSize(num, 7);
    draw(pages[i], num, A4_W - MARGIN - w, 24, 7, bold, C_MUTED);
    pages[i].drawLine({ start: { x: MARGIN, y: 34 }, end: { x: A4_W - MARGIN, y: 34 }, thickness: 0.5, color: C_BORDER });
  }

  return doc.save();
}
