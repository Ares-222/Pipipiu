// Полный аналитический отчёт PDF в чате (заказчик 23.12: «добавь полный PDF отчёт,
// AML-детали убери и туда поставь»). Структура — компактный аналог makePdf.ts из
// мини-аппа: вердикт+шкала, резюме, основания, профиль/KPI, отпечаток активности,
// признаки, профиль поведения, транзитность, исходящие адреса, AML-блок (exposure/
// topOut/hits/KYC), TON OSINT, методология. Палитра и хелперы — как в amlpdf.ts
// (глубокий чёрный + Rosso Corsa; y = отступ от верха). Без эмодзи — глифы вне сабсета.

import { PDFDocument, PDFFont, PDFPage, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import sansBuf from './fonts/DejaVuSans.subset.ttf';
import sansBoldBuf from './fonts/DejaVuSans-Bold.subset.ttf';
import monoBuf from './fonts/DejaVuSansMono.subset.ttf';
import { fmtUsd } from '../core/util.ts';
import type { WalletReport, ChainReport, AmlResult } from '../core/types.ts';
import { CHAIN_NAMES } from './txpdf.ts';

type Col = ReturnType<typeof rgb>;

const A4_W = 595.28, A4_H = 841.89, MARGIN = 40;

const C_BG = rgb(0.027, 0.027, 0.031);
const C_PANEL = rgb(0.063, 0.063, 0.071);
const C_BORDER = rgb(0.161, 0.161, 0.184);
const C_FERRARI = rgb(0.831, 0, 0);
const C_WHITE = rgb(0.949, 0.949, 0.953);
const C_MUTED = rgb(0.541, 0.541, 0.565);
const C_WARNING = rgb(0.961, 0.62, 0.043);
const C_OK = rgb(0, 0.902, 0.463);
const C_BAD = rgb(1, 0.267, 0.22);
const C_INFO = rgb(0.373, 0.69, 1);
const C_TRACK = rgb(0.09, 0.09, 0.11);

const LEVEL_RU: Record<string, string> = {
  clean: 'Чистый', low: 'Низкий', medium: 'Средний', high: 'Высокий', critical: 'Критический',
};
const SEV_RU: Record<string, string> = { red: 'КРИТИЧНО', yellow: 'ВНИМАНИЕ', blue: 'ИНФО', gray: 'ФОН' };
const CONF_RU: Record<string, string> = { high: 'высокая', mid: 'средняя', low: 'низкая' };
const CATEGORY_RU: Record<string, string> = {
  cex: 'Биржа', payment: 'Платёжный сервис', mixer: 'Миксер', bridge: 'Мост',
  scam: 'Скам/фишинг', sanctioned: 'Санкционный', contract: 'Смарт-контракт',
  tgbots: 'Telegram-бот', service: 'Сервис', token: 'Токен', personal: 'Личный',
};

function levelColor(l: string): Col {
  return l === 'critical' || l === 'high' ? C_BAD : l === 'medium' ? C_WARNING : l === 'low' ? C_INFO : C_OK;
}
function sevColor(s: string): Col {
  return s === 'red' || s === 'critical' ? C_BAD : s === 'yellow' || s === 'medium' ? C_WARNING : s === 'blue' ? C_INFO : C_MUTED;
}
function categoryRu(c?: string): string {
  return c ? (CATEGORY_RU[c] ?? c) : 'Личный/неименованный';
}
function fmtToken(n: number, maxD = 4): string {
  const s = n.toFixed(maxD).replace(/\.?0+$/, '');
  const [int, frac] = s.split('.');
  const gi = int.replace(/\B(?=(\d{3})+(?!\d))/g, '\u2009');
  return frac ? `${gi}.${frac}` : gi;
}
function short(s: string, a = 10, b = 6): string {
  return s.length > a + b + 2 ? `${s.slice(0, a)}…${s.slice(-b)}` : s;
}
function fmtDate(ts: number): string {
  const d = new Date(ts * 1000), p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

export async function buildFullReportPdf(rep: WalletReport): Promise<Uint8Array> {
  const cr: ChainReport = rep.chains[0];
  if (!cr) throw new Error('Отчёт недоступен');
  const aml: AmlResult | undefined = cr.aml;

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const sans = await doc.embedFont(sansBuf, { subset: true });
  const bold = await doc.embedFont(sansBoldBuf, { subset: true });
  const mono = await doc.embedFont(monoBuf, { subset: true });
  doc.setTitle(`Ares Crypto — полный отчёт ${cr.account.addr}`);
  doc.setAuthor('Ares Crypto-Analytics');
  doc.setCreator('Ares Crypto Bot');

  const contentW = A4_W - MARGIN * 2;
  let page = doc.addPage([A4_W, A4_H]);
  let y = 66;

  const draw = (p: PDFPage, text: string, x: number, yTop: number, size: number, font: PDFFont, color = C_WHITE) =>
    p.drawText(text, { x, y: A4_H - yTop - size, size, font, color });
  const drawRight = (p: PDFPage, text: string, xRight: number, yTop: number, size: number, font: PDFFont, color = C_WHITE) => {
    const w = font.widthOfTextAtSize(text, size);
    p.drawText(text, { x: xRight - w, y: A4_H - yTop - size, size, font, color });
  };
  const wrap = (text: string, font: PDFFont, size: number, maxW: number): string[] => {
    const out: string[] = [];
    let cur = '';
    for (const w of text.split(/\s+/)) {
      const t = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) <= maxW) cur = t;
      else { if (cur) out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);
    return out;
  };

  const paintPage = (p: PDFPage): void => {
    p.drawRectangle({ x: 0, y: 0, width: A4_W, height: A4_H, color: C_BG });
    p.drawRectangle({ x: 0, y: A4_H - 7, width: A4_W, height: 7, color: C_FERRARI });
    draw(p, 'ARES CRYPTO · АНАЛИТИЧЕСКИЙ ОТЧЁТ', MARGIN, 30, 8, bold, C_FERRARI);
    drawRight(p, 'ПУБЛИЧНЫЕ БЛОКЧЕЙН-ДАННЫЕ', A4_W - MARGIN, 30, 8, sans, C_MUTED);
    p.drawLine({ start: { x: MARGIN, y: A4_H - 40 }, end: { x: A4_W - MARGIN, y: A4_H - 40 }, thickness: 0.6, color: C_BORDER });
  };
  const addPage = (): void => {
    page = doc.addPage([A4_W, A4_H]);
    paintPage(page);
    y = 66;
  };
  const ensureSpace = (h: number): void => { if (y + h > A4_H - 45) addPage(); };

  const textBlock = (text: string, size = 9, color: Col = C_WHITE, gap = 4, font: PDFFont = sans): void => {
    if (!text) return;
    for (const row of wrap(text, font, size, contentW)) {
      ensureSpace(size * 1.45 + gap);
      draw(page, row, MARGIN, y, size, font, color);
      y += size * 1.45;
    }
    y += gap;
  };
  const section = (title: string): void => {
    ensureSpace(34);
    y += 8;
    page.drawRectangle({ x: MARGIN, y: A4_H - y - 17, width: 3, height: 17, color: C_FERRARI });
    draw(page, title.toLocaleUpperCase('ru-RU'), MARGIN + 12, y + 3, 11, bold, C_FERRARI);
    y += 20;
  };
  const riskScale = (score: number): void => {
    ensureSpace(40);
    y += 12;
    const sy = A4_H - y - 10, sw = contentW, sh = 10;
    const zones: [number, number, Col][] = [
      [0, 20, rgb(0, 0.667, 0.353)], [20, 40, rgb(0.471, 0.745, 0.235)],
      [40, 60, C_WARNING], [60, 80, rgb(0.976, 0.451, 0.086)], [80, 100, C_BAD],
    ];
    for (const [a, b, col] of zones) {
      page.drawRectangle({ x: MARGIN + (sw * a) / 100, y: sy, width: (sw * (b - a)) / 100, height: sh, color: col });
    }
    const mx = MARGIN + (sw * Math.max(0, Math.min(100, score))) / 100;
    page.drawRectangle({ x: mx - 1.5, y: sy - 4, width: 3, height: sh + 8, color: C_WHITE });
    const tick = (t: string, x: number, align: 'l' | 'c' | 'r') => {
      const w = sans.widthOfTextAtSize(t, 7);
      const tx = align === 'l' ? x : align === 'r' ? x - w : x - w / 2;
      page.drawText(t, { x: tx, y: sy - 12, size: 7, font: sans, color: C_MUTED });
    };
    tick('0', MARGIN, 'l'); tick('20', MARGIN + sw * 0.2, 'c'); tick('40', MARGIN + sw * 0.4, 'c');
    tick('60', MARGIN + sw * 0.6, 'c'); tick('80', MARGIN + sw * 0.8, 'c'); tick('100', MARGIN + sw, 'r');
    draw(page, 'чистый', MARGIN + sw * 0.1, y - 12, 7, sans, C_MUTED);
    drawRight(page, 'критический', MARGIN + sw * 0.9, y - 12, 7, sans, C_MUTED);
    y += 36;
  };
  const barRow = (label: string, v: number, color: Col): void => {
    ensureSpace(17);
    draw(page, label.slice(0, 30), MARGIN, y, 8, sans, C_MUTED);
    const bx = MARGIN + 128, bw = contentW - 128 - 46;
    page.drawRectangle({ x: bx, y: A4_H - y - 8, width: bw, height: 6, color: C_TRACK });
    const fill = Math.max(3, bw * Math.min(100, Math.max(0, v)) / 100);
    page.drawRectangle({ x: bx, y: A4_H - y - 8, width: fill, height: 6, color });
    drawRight(page, `${v.toFixed(v < 10 ? 2 : 0).replace('.', ',')}%`, A4_W - MARGIN, y, 8, sans, C_WHITE);
    y += 17;
  };
  const tableRow = (cols: string[], widths: number[], colors?: Col[], size = 7.5, fonts?: (PDFFont | undefined)[]): void => {
    const wrappedCols = cols.map((c, i) => wrap(c || '—', fonts?.[i] ?? sans, size, contentW * widths[i] - 4));
    const rowLines = Math.max(1, ...wrappedCols.map((w) => w.length));
    ensureSpace(rowLines * size * 1.35 + 4);
    const rowTop = y;
    let x = MARGIN;
    wrappedCols.forEach((lines, i) => {
      let ly = rowTop;
      for (const line of lines) {
        draw(page, line, x + 2, ly, size, fonts?.[i] ?? sans, colors?.[i] ?? C_WHITE);
        ly += size * 1.35;
      }
      x += contentW * widths[i];
    });
    y = rowTop + rowLines * size * 1.35 + 4;
  };
  const tableHead = (cols: string[], widths: number[]): void => {
    ensureSpace(16);
    page.drawRectangle({ x: MARGIN - 4, y: A4_H - y - 14, width: contentW + 8, height: 14, color: C_PANEL });
    let x = MARGIN;
    for (let i = 0; i < cols.length; i++) {
      draw(page, cols[i], x + 2, y, 7, bold, C_MUTED);
      x += contentW * widths[i];
    }
    y += 16;
  };

  const chainName = CHAIN_NAMES[cr.chain] ?? cr.chain;
  const vc = levelColor(rep.verdict.level);

  // ---------- ОБЛОЖКА + ВЕРДИКТ ----------
  paintPage(page);
  draw(page, 'Аналитический отчёт', MARGIN, y, 21, bold, C_WHITE); y += 26;
  draw(page, `Сформировано: ${fmtDate(rep.createdAt)}`, MARGIN, y, 9, sans, C_MUTED); y += 16;
  draw(page, `Риск: ${rep.verdict.score}/100 — ${(LEVEL_RU[rep.verdict.level] ?? rep.verdict.level).toUpperCase()}`, MARGIN, y, 13, bold, vc); y += 16;
  riskScale(rep.verdict.score);
  textBlock(`Адрес: ${cr.account.addr}`, 10, C_WHITE, 2, mono);
  textBlock(`Сеть: ${chainName} · входной запрос: ${rep.input}`, 8.5, C_MUTED, 2);
  textBlock(`Выборка: транзакций ${cr.txs.length}${cr.partial ? ' · ЧАСТИЧНЫЕ ДАННЫЕ ИСТОЧНИКА' : ''}`, 8.5, cr.partial ? C_WARNING : C_MUTED, 4);

  section('Краткое резюме');
  const k = cr.kpi;
  if (k) {
    textBlock(`Кошелёк обработал входящих ${fmtUsd(k.received)} от ${k.counterpartiesIn} адресов, исходящих ${fmtUsd(k.sent)} к ${k.counterpartiesOut} получателям; оборот ${fmtUsd(k.turnover)}.`, 8.5, C_WHITE, 2);
    textBlock(`Средний перевод ${fmtUsd(k.avgTx)}, медиана ${fmtUsd(k.medianTx)}, крупнейший ${fmtUsd(k.maxTx)}; активных дней ${k.activeDays}${k.ageDays !== null ? `, возраст адреса ${k.ageDays} дн.` : ''}.`, 8.5, C_WHITE, 2);
  }
  if (aml) textBlock(`AML-скоринг загрязнения: ${aml.score}/100 — ${LEVEL_RU[aml.level] ?? aml.level}. Совпадений с источниками «грязи»: ${aml.hits.length}.`, 8.5, levelColor(aml.level), 2);
  for (const r of rep.verdict.reasons.slice(0, 6)) textBlock(`· ${r}`, 8.5, C_WHITE, 1);
  for (const w of rep.warnings.slice(0, 4)) textBlock(`! ${w}`, 8.5, C_WARNING, 1);

  if (cr.findings.length) {
    section(`Признаки и интерпретации · ${cr.findings.length}`);
    for (const f of cr.findings.slice(0, 10)) {
      textBlock(`${SEV_RU[f.severity] ?? f.severity} · ${f.title}`, 8.5, sevColor(f.severity), 1, bold);
      textBlock(f.detail, 7.5, C_MUTED, 3);
      for (const fa of (f.addresses ?? []).slice(0, 4)) {
        textBlock(`  ${short(fa.addr, 12, 8)}${fa.label ? ` · ${fa.label}` : ''}${fa.amounts ? ` · ${fa.amounts}` : ''}`, 7, C_MUTED, 1, mono);
      }
    }
  }

  // ---------- СТРАНИЦА 2+ · ПРОФИЛЬ / АКТИВНОСТЬ / AML ----------
  addPage();
  section(`Профиль кошелька · ${cr.chain.toUpperCase()}`);
  if (k) {
    const lines = [
      `Получено: ${fmtUsd(k.received)} (${k.receivedCount} оп.) · отправлено: ${fmtUsd(k.sent)} (${k.sentCount} оп.)`,
      `Осело на адресе: ${k.settledPct.toFixed(2).replace('.', ',')}% входящего · оборот: ${fmtUsd(k.turnover)}`,
      `Средний перевод: ${fmtUsd(k.avgTx)} · медиана: ${fmtUsd(k.medianTx)} · крупнейший: ${fmtUsd(k.maxTx)}`,
      `Активных дней: ${k.activeDays}${k.ageDays !== null ? ` · возраст адреса: ${k.ageDays} дн.` : ''}`,
      `Баланс: ${fmtToken(cr.account.balanceNative, 6)} ${cr.chain.toUpperCase()}${cr.account.tokens.length ? ` · токенов: ${cr.account.tokens.length}` : ''}`,
    ];
    for (const l of lines) textBlock(l, 8, C_WHITE, 2);
    if (cr.account.tokens.length) {
      const toks = cr.account.tokens.slice(0, 8).map((t) => `${t.symbol} ${fmtToken(t.amount)}`).join(' · ');
      textBlock(`Токены: ${toks}`, 7.5, C_MUTED, 3);
    }
  }
  if (cr.classification) {
    section('Профиль поведения');
    textBlock(`${cr.classification.title} · уверенность: ${CONF_RU[cr.classification.confidence] ?? cr.classification.confidence}`, 8.5, C_WHITE, 2);
    const s = cr.classification.scores;
    textBlock(`Оценки ролей: раздача ${Math.round(s.fanout)} · сбор ${Math.round(s.fanin)} · автомат ${Math.round(s.auto)} · биржа/сервис ${Math.round(s.cexService)} · транзит ${Math.round(s.transit)} · личный ${Math.round(s.personal)}`, 7.5, C_MUTED, 3);
  }
  if (cr.transit && cr.transit.matched > 0) {
    section('Транзитность · вход сразу уходит дальше');
    const t = cr.transit;
    textBlock(`Совпадений пар вход→выход: ${t.matched} из ${t.ofIn} входящих (${t.pct.toFixed(0).replace('.', ',')}%). Медиана удержания: ${t.medianHoldMin === null ? '—' : `${t.medianHoldMin} мин`}. Пар быстрее 60 мин: ${t.under60Pct.toFixed(0).replace('.', ',')}%.`, 8, C_WHITE, 2);
    for (const p of t.top.slice(0, 3)) {
      textBlock(`  через ${p.delayMin} мин: ${fmtToken(p.inAmount)} → ${fmtToken(p.outAmount)} → ${short(p.to, 10, 6)}${p.toLabel ? ` · ${p.toLabel}` : ''}`, 7.5, C_MUTED, 1, mono);
    }
    y += 2;
  }
  if (cr.activity && cr.activity.total > 0) {
    section('Отпечаток активности · часы суток (UTC)');
    const a = cr.activity, sw = contentW, sh = 34;
    const maxV = Math.max(...a.hist, 1);
    ensureSpace(sh + 26);
    const chartTop = y + 6;
    for (let hI = 0; hI < 24; hI++) {
      const bh = Math.max(1, (a.hist[hI] / maxV) * sh);
      const peak = hI >= a.peakFrom && hI < a.peakTo;
      page.drawRectangle({
        x: MARGIN + (sw / 24) * hI + 1, y: A4_H - chartTop - bh,
        width: sw / 24 - 2, height: bh, color: peak ? C_FERRARI : C_PANEL,
        borderColor: C_BORDER, borderWidth: 0.4,
      });
    }
    const tick = (t: string, x: number, align: 'l' | 'c' | 'r') => {
      const w = sans.widthOfTextAtSize(t, 7);
      const tx = align === 'l' ? x : align === 'r' ? x - w : x - w / 2;
      page.drawText(t, { x: tx, y: A4_H - chartTop - sh - 10, size: 7, font: sans, color: C_MUTED });
    };
    tick('00', MARGIN, 'l'); tick('06', MARGIN + sw * 0.25, 'c'); tick('12', MARGIN + sw * 0.5, 'c'); tick('18', MARGIN + sw * 0.75, 'c'); tick('23', MARGIN + sw, 'r');
    y = chartTop + sh + 20;
    textBlock(a.note, 7.5, C_MUTED, 2);
    textBlock(`Пиковое окно ${String(a.peakFrom).padStart(2, '0')}:00–${String(a.peakTo).padStart(2, '0')}:00 UTC (${a.peakShare.toFixed(0).replace('.', ',')}% объёма) · дневная активность ${a.dayActiveShare.toFixed(0).replace('.', ',')}%`, 7.5, C_WHITE, 3);
  }

  // ---------- ИСХОДЯЩИЕ АДРЕСА ----------
  const outMap = new Map<string, { count: number; assets: Map<string, number> }>();
  for (const t of cr.txs) {
    if (t.direction !== 'out' || !t.to) continue;
    const e = outMap.get(t.to) ?? { count: 0, assets: new Map<string, number>() };
    e.count++;
    e.assets.set(t.asset, (e.assets.get(t.asset) ?? 0) + t.amount);
    outMap.set(t.to, e);
  }
  const topOut = [...outMap.entries()].sort((x, z) => z[1].count - x[1].count).slice(0, 8);
  if (topOut.length) {
    section('Исходящие адреса · топ по числу переводов');
    const widths = [0.34, 0.1, 0.56];
    tableHead(['АДРЕС', 'ОПЕРАЦИЙ', 'СУММЫ ПО АКТИВАМ'], widths);
    for (const [addr, e] of topOut) {
      const sums = [...e.assets.entries()].sort((x, z) => z[1] - x[1]).slice(0, 3)
        .map(([as, v]) => `${fmtToken(v)} ${as}`).join(' · ');
      tableRow([short(addr, 16, 10), String(e.count), sums || '—'], widths, [C_WHITE, C_INFO, C_MUTED]);
    }
    y += 4;
  }

  // ---------- AML-БЛОК ----------
  if (aml) {
    section('AML · происхождение средств (exposure)');
    if (aml.exposure.length) {
      for (const e of aml.exposure) {
        barRow(e.ru, e.pct, e.tone === 'bad' ? C_BAD : e.tone === 'warn' ? C_WARNING : e.tone === 'blue' ? C_INFO : C_MUTED);
      }
    } else textBlock('Разбивка exposure недоступна: в выборке нет размеченных контрагентов.', 8, C_MUTED, 2);
    if (aml.topOut.length) {
      section('Куда уходят средства · крупнейшие исходящие');
      const widths = [0.32, 0.16, 0.12, 0.4];
      tableHead(['АДРЕС', 'СУММА', 'ДОЛЯ', 'ТИП ПОЛУЧАТЕЛЯ'], widths);
      for (const o of aml.topOut) {
        tableRow(
          [short(o.addr, 12, 10) + (o.label ? ` · ${o.label}` : ''), o.usd !== undefined ? fmtUsd(o.usd) : `${fmtToken(o.amount)} ${o.asset}`, `${Math.round(o.share * 100)}%`, categoryRu(o.category)],
          widths, [C_WHITE, C_WHITE, C_INFO, C_MUTED],
        );
      }
      y += 4;
    }
    section(`AML / санкционные совпадения · ${aml.hits.length}`);
    if (!aml.hits.length) {
      textBlock('Совпадений в подключённых источниках (OFAC SDN, скам-базы, freeze-листы, GoPlus, миксеры) в этой выборке НЕТ — это не равно полной проверке всех риск-баз.', 8, C_MUTED, 2);
    } else {
      const widths = [0.22, 0.1, 0.09, 0.12, 0.13, 0.34];
      tableHead(['ИСТОЧНИК', 'СТАТУС', 'ХОПЫ', 'ДОЛЯ ОБЪЁМА', 'ВКЛАД', 'ПУТЬ / ПОЯСНЕНИЕ'], widths);
      for (const h of aml.hits.slice(0, 15)) {
        tableRow(
          [h.source, h.severity, h.hops === 0 ? 'прямой' : `${h.hops} хоп`, `${Math.round(h.volumeShare * 100)}%`, `${Math.round(h.score)}/100`,
            [h.path?.length ? h.path.map((p) => short(p, 8, 6)).join(' → ') : '', h.ref].filter(Boolean).join(' · ') || '—'],
          widths,
          [sevColor(h.severity), sevColor(h.severity), C_WHITE, C_WHITE, C_WARNING, C_MUTED],
        );
      }
      y += 4;
    }
    if (aml.exchangeExit.length) {
      section('Выход на сервисы с KYC');
      for (const e of aml.exchangeExit) textBlock(`${e.addr} · ${e.label}`, 7.5, C_INFO, 1, mono);
      y += 2;
    }
  }

  // TON OSINT
  if (cr.telegram) {
    section('Связи с Telegram / TON');
    const tg = cr.telegram;
    if (tg.usernames.length) textBlock(`Usernames: ${tg.usernames.slice(0, 6).map((u) => `@${u.username}`).join(', ')}`, 8, C_WHITE, 2);
    if (tg.domains.length) textBlock(`TON DNS: ${tg.domains.slice(0, 6).map((d) => d.domain).join(', ')}`, 8, C_WHITE, 2);
    if (tg.numbers.length) textBlock(`Телефоны: ${tg.numbers.length} (привязки через публичные источники)`, 8, C_MUTED, 2);
    if (tg.otherNft.length) textBlock(`NFT: ${tg.otherNft.slice(0, 5).map((n) => n.name).join(', ')}`, 8, C_MUTED, 2);
    if (tg.note) textBlock(tg.note, 7.5, C_MUTED, 2);
    y += 2;
  }

  // ---------- РЕЕСТР ОПЕРАЦИЙ (заказчик 23.12: «в полном отчёте должны быть транзакции») ----------
  if (cr.txs.length) {
    const reg = [...cr.txs].sort((a, b) => b.ts - a.ts).slice(0, 40);
    section(`Реестр операций · последние ${reg.length} из выборки`);
    const widths = [0.15, 0.24, 0.45, 0.16];
    tableHead(['ДАТА (UTC)', 'СУММА', 'КОНТРАГЕНТ (ПОЛНЫЙ АДРЕС)', 'TXID'], widths);
    for (const t of reg) {
      const isIn = t.direction === 'in';
      const isOut = t.direction === 'out';
      const arrow = isIn ? '▼' : isOut ? '▲' : '↺';
      const dirCol = isIn ? C_OK : isOut ? C_BAD : C_MUTED;
      const cp = isIn ? t.from : isOut ? t.to : 'self';
      tableRow(
        [fmtDate(t.ts).slice(0, 16), `${arrow} ${isIn ? '+' : isOut ? '−' : ''}${fmtToken(t.amount)} ${t.asset}`, cp || '—', short(t.hash, 12, 8)],
        widths,
        [C_MUTED, dirCol, C_WHITE, C_INFO],
        7.5,
        [mono, mono, mono, mono], // v8.4: дата моноширинным — не подрезается в колонке 0.15
      );
    }
    y += 2;
    textBlock(`Показаны операции из выборки отчёта (${cr.txs.length} шт.). Полная выгрузка всего адреса с кликабельными TxID — кнопкой «Транзакции (PDF)» в чате.`, 7.5, C_MUTED, 2);
  }

  // ---------- МЕТОДОЛОГИЯ ----------
  section('Методология и источники данных');
  textBlock(`Провайдеры выборки: ${(cr.providers ?? []).join(', ') || 'публичные API сети'}. Вердикт собирается из признаков (findings) с весами по серьёзности; AML-скоринг — base × доля объёма × затухание по времени, объединение вероятностное: 100 × (1 − Π(1 − score/100)). Источники «грязи»: OFAC SDN, скам-базы (ScamSniffer), freeze-листы USDT/USDC, GoPlus (EVM), индекс миксеров, реестры меток. Курсы — CoinGecko.`, 7.5, C_MUTED, 3);
  textBlock('Ограничения: анализируется выборка последних транзакций, не вся история; отсутствие совпадений не является гарантией чистоты. Документ — вероятностная интерпретация публичных данных, не юридическое заключение и не финансовый совет.', 7.5, C_WARNING, 3);
  section('Как читать документ');
  textBlock('Полная выгрузка операций — кнопкой «Транзакции (PDF)» в чате; интерактивный граф потоков и фото-карточка — в Mini App. AML-досье отдельно — кнопкой «AML-отчёт (PDF)». Телефон/пользователей TON — /ton, разбор хэша — /tx.', 7.5, C_MUTED, 2);

  // ---------- ФУТЕР ----------
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: MARGIN, y: 34 }, end: { x: A4_W - MARGIN, y: 34 }, thickness: 0.5, color: C_BORDER });
    draw(p, 'ARES CRYPTO · аналитический отчёт по публичным данным · вероятностная оценка · не заменяет регулируемый комплаенс', MARGIN, A4_H - 28, 6.5, sans, C_MUTED);
    drawRight(p, `${i + 1}/${pages.length}`, A4_W - MARGIN, A4_H - 28, 6.5, bold, C_MUTED);
  });

  return doc.save();
}
