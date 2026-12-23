// AML/KYT-досье PDF в чате, БЕЗ mini-app (заказчик 23.12: «запросить PDF без входа
// в mini-app»). Полный аналог makeAmlPdf.ts из мини-аппа (jsPDF) — та же палитра
// «глубокий чёрный + Rosso Corsa» и та же структура разделов, но на pdf-lib
// (кириллица через DejaVu-сабсеты, как в txpdf). Поток через курсор y (проверенный
// паттерн); page-break через ensureSpace. Без эмодзи — глифы вне сабсета.

import { PDFDocument, PDFFont, PDFPage, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import sansBuf from './fonts/DejaVuSans.subset.ttf';
import sansBoldBuf from './fonts/DejaVuSans-Bold.subset.ttf';
import monoBuf from './fonts/DejaVuSansMono.subset.ttf';
import { fmtUsd } from '../core/util.ts';
import type { WalletReport, ChainReport, AmlResult } from '../core/types.ts';

type Col = ReturnType<typeof rgb>;

const A4_W = 595.28, A4_H = 841.89, MARGIN = 40;

const C_BG = rgb(0.027, 0.027, 0.031);      // #070708 глубокий чёрный
const C_PANEL = rgb(0.063, 0.063, 0.071);   // #101012
const C_BORDER = rgb(0.161, 0.161, 0.184);  // #292930
const C_FERRARI = rgb(0.831, 0, 0);         // Rosso Corsa #D40000
const C_WHITE = rgb(0.949, 0.949, 0.953);   // #f2f2f3
const C_MUTED = rgb(0.541, 0.541, 0.565);   // #8a8a90
const C_WARNING = rgb(0.961, 0.62, 0.043);  // #f59e0b
const C_OK = rgb(0, 0.902, 0.463);          // #00e676
const C_BAD = rgb(1, 0.267, 0.22);          // #ff4438
const C_INFO = rgb(0.373, 0.69, 1);         // #5fb0ff
const C_TRACK = rgb(0.09, 0.09, 0.11);      // трек баров #17171c

const LEVEL_RU: Record<string, string> = {
  clean: 'Чистый', low: 'Низкий', medium: 'Средний', high: 'Высокий', critical: 'Критический',
};
const CATEGORY_RU: Record<string, string> = {
  cex: 'Биржа', payment: 'Платёжный сервис', mixer: 'Миксер', bridge: 'Мост',
  scam: 'Скам/фишинг', sanctioned: 'Санкционный', contract: 'Смарт-контракт',
  tgbots: 'Telegram-бот', service: 'Сервис', token: 'Токен', personal: 'Личный',
};
const RECS: Record<string, string[]> = {
  clean: ['Рутинные меры: тестовый перевод; повторная проверка перед крупной суммой; мониторинг профиля при новых переводах.'],
  low: ['Риск низкий: стандартные меры (тестовый перевод, повторная проверка). При росте объёмов — повторить AML-проверку.'],
  medium: ['Запросить источник средств при суммах выше ~$1 000; тестовый перевод и частичная оплата; избегать платежей без подтверждения контрагента.'],
  high: ['Воздержаться от перевода до подтверждения происхождения средств; запросить KYC; рассмотреть альтернативного контрагента; при обязательности — разбить платежи с проверкой после каждого.'],
  critical: ['НЕ совершать перевод. Зафиксировать доказательства (досье, хэши). Средства от такого адреса могут быть заморожены эмитентом. Эскалация: комплаенс/безопасность платформы, правоохранительные органы.'],
};

function levelColor(l: string): Col {
  return l === 'critical' || l === 'high' ? C_BAD : l === 'medium' ? C_WARNING : l === 'low' ? C_INFO : C_OK;
}
function sevColor(s: string): Col {
  return s === 'critical' || s === 'red' ? C_BAD : s === 'yellow' || s === 'medium' ? C_WARNING : s === 'blue' ? C_INFO : C_MUTED;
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

export async function buildAmlPdf(rep: WalletReport): Promise<Uint8Array> {
  const cr: ChainReport = rep.chains[0];
  const aml: AmlResult = cr.aml!;
  if (!cr || !aml) throw new Error('AML-оценка недоступна');

  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const sans = await doc.embedFont(sansBuf, { subset: true });
  const bold = await doc.embedFont(sansBoldBuf, { subset: true });
  const mono = await doc.embedFont(monoBuf, { subset: true });
  doc.setTitle('Ares Crypto — AML/KYT досье');
  doc.setSubject(`AML-скоринг ${cr.account.addr}`);
  doc.setAuthor('Ares Crypto-Analytics');
  doc.setCreator('Ares Crypto Bot');

  const contentW = A4_W - MARGIN * 2;
  let page = doc.addPage([A4_W, A4_H]);
  let y = 66; // курсор: расстояние от верха страницы до низа текущей строки

  // Единая конвенция: yTop — отступ ОТ ВЕРХА страницы (курсор y растёт вниз).
  // pdf-базлайн = A4_H - yTop - size; прямоугольники: pdf-y = A4_H - yTop - height.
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

  // шапка/фон каждой страницы — как paintPage() в мини-аппе
  const paintPage = (p: PDFPage): void => {
    p.drawRectangle({ x: 0, y: 0, width: A4_W, height: A4_H, color: C_BG });
    p.drawRectangle({ x: 0, y: A4_H - 7, width: A4_W, height: 7, color: C_FERRARI });
    draw(p, 'ARES CRYPTO · AML/KYT ДОСЬЕ', MARGIN, 30, 8, sans, C_FERRARI);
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
    ensureSpace(34);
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
  const tableRow = (cols: string[], widths: number[], colors?: Col[], size = 7.5): void => {
    const wrappedCols = cols.map((c, i) => wrap(c || '—', sans, size, contentW * widths[i] - 4));
    const rowLines = Math.max(1, ...wrappedCols.map((w) => w.length));
    ensureSpace(rowLines * size * 1.35 + 4);
    const rowTop = y;
    let x = MARGIN;
    wrappedCols.forEach((lines, i) => {
      let ly = rowTop;
      for (const line of lines) {
        draw(page, line, x + 2, ly, size, sans, colors?.[i] ?? C_WHITE);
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

  // ---------- ОБЛОЖКА + ВЕРДИКТ ----------
  paintPage(page);
  const lc = levelColor(aml.level);
  draw(page, 'AML / KYT досье', MARGIN, y, 21, bold, C_WHITE); y += 26;
  draw(page, `Сформировано: ${fmtDate(rep.createdAt)}`, MARGIN, y, 9, sans, C_MUTED); y += 16;
  draw(page, `Оценка риска: ${aml.score}/100 — ${(LEVEL_RU[aml.level] ?? aml.level).toUpperCase()}`, MARGIN, y, 13, bold, lc); y += 16;
  riskScale(aml.score);
  textBlock(`Адрес: ${cr.account.addr}`, 10, C_WHITE, 2, mono);
  textBlock(`Сеть: ${cr.chain.toUpperCase()} · входной запрос: ${rep.input}`, 8.5, C_MUTED, 2);
  textBlock(`Статус в выборке: транзакций ${cr.txs.length}${cr.partial ? ' · ЧАСТИЧНЫЕ ДАННЫЕ ИСТОЧНИКА' : ''}`, 8.5, cr.partial ? C_WARNING : C_MUTED, 4);

  // ---------- РЕЗЮМЕ ----------
  section('Резюме для принятия решения');
  const k = cr.kpi;
  const dirtyCnt = aml.hits.length;
  const directCnt = aml.hits.filter((h) => h.hops === 0).length;
  const frozen = aml.hits.some((h) => /freeze/.test(h.source));
  const topExp = aml.exposure[0];
  const summaryLines = [
    `Кошелёк обработал входящих ${k ? fmtUsd(k.received) : '—'} от ${k ? k.counterpartiesIn : '—'} адресов, исходящих ${k ? fmtUsd(k.sent) : '—'} к ${k ? k.counterpartiesOut : '—'} получателям.`,
    `Совпадений с источниками загрязнения: ${dirtyCnt}${dirtyCnt && directCnt ? `, из них ПРЯМЫХ контактов: ${directCnt}` : ''}.`,
  ];
  if (topExp) summaryLines.push(`Основная категория происхождения средств: ${topExp.ru} — ${topExp.pct.toString().replace('.', ',')}% входящего объёма.`);
  if (frozen) summaryLines.push('ВНИМАНИЕ: ОБНАРУЖЕН FREEZE-СТАТУС — адрес или его контрагент заблокирован эмитентом стейблкоина; переводы с таких адресов эмитент может заморозить.');
  if (aml.exchangeExit.length) summaryLines.push(`Выход на сервисы с KYC: ${aml.exchangeExit.length} — при выводе на биржу возможна деанонимизация владельца.`);
  for (const l of summaryLines) textBlock(l, 8.5, C_WHITE, 2);
  y += 3;
  const verdictLine = aml.level === 'critical' || aml.level === 'high'
    ? 'Вывод: операции с этим адресом сопряжены с повышенным риском по подключённым источникам. Рекомендации — в соответствующем разделе ниже.'
    : aml.level === 'medium'
      ? 'Вывод: умеренный риск. При крупных суммах запросите подтверждение происхождения средств.'
      : 'Вывод: признаков загрязнения по подключённым источникам не обнаружено. Это не гарантия: закрытые базы и приватные данные недоступны.';
  textBlock(verdictLine, 8.5, lc, 3);

  // ---------- EXPOSURE + ИСТОЧНИКИ ----------
  addPage();
  section('Происхождение средств · exposure');
  if (aml.exposure.length) {
    textBlock('Распределение входящего объёма по типам источников (вероятностно, по публичным меткам контрагентов):', 7.5, C_MUTED, 4);
    for (const e of aml.exposure) {
      barRow(e.ru, e.pct, e.tone === 'bad' ? C_BAD : e.tone === 'warn' ? C_WARNING : e.tone === 'blue' ? C_INFO : C_MUTED);
    }
  } else {
    textBlock('Разбивка exposure недоступна: в выборке нет размеченных контрагентов.', 8, C_MUTED, 2);
  }

  section(`Источники загрязнения · ${aml.hits.length}`);
  if (!aml.hits.length) {
    textBlock('Совпадений в подключённых источниках (OFAC SDN, скам-базы, freeze-листы эмитентов, GoPlus, индекс миксеров) в этой выборке НЕТ. Это не равно полной проверке всех санкционных и риск-баз.', 8, C_MUTED, 2);
  } else {
    textBlock('Совпадения с базами «грязи». Путь показывает цепочку до цели: чем меньше хопов — тем надёжнее сигнал.', 7.5, C_MUTED, 3);
    const widths = [0.22, 0.1, 0.09, 0.12, 0.13, 0.34];
    tableHead(['ИСТОЧНИК', 'СТАТУС', 'ХОПЫ', 'ДОЛЯ ОБЪЁМА', 'ВКЛАД', 'ПУТЬ / ПОЯСНЕНИЕ'], widths);
    for (const h of aml.hits.slice(0, 20)) {
      tableRow(
        [h.source, h.severity, h.hops === 0 ? 'прямой' : `${h.hops} хоп`, `${Math.round(h.volumeShare * 100)}%`, `${Math.round(h.score)}/100`,
          [h.path?.length ? h.path.map((p) => short(p, 8, 6)).join(' → ') : '', h.ref].filter(Boolean).join(' · ') || '—'],
        widths,
        [sevColor(h.severity), sevColor(h.severity), C_WHITE, C_WHITE, C_WARNING, C_MUTED],
      );
    }
    y += 4;
  }

  // ---------- КУДА УХОДЯТ + KYC + ПРОФИЛЬ ----------
  addPage();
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
  if (aml.exchangeExit.length) {
    section('Выход на сервисы с KYC');
    for (const e of aml.exchangeExit) textBlock(`${e.addr} · ${e.label}`, 7.5, C_INFO, 1, mono);
    textBlock('Вывод на биржу/сервис с KYC означает: владелец может быть деанонимизирован через данные сервиса (при комплаенс-запросе или расследовании).', 7.5, C_MUTED, 3);
  }
  if (k) {
    section('Профиль кошелька');
    const lines = [
      `Получено: ${fmtUsd(k.received)} (${k.receivedCount} оп.) · отправлено: ${fmtUsd(k.sent)} (${k.sentCount} оп.)`,
      `Осело на адресе: ${k.settledPct.toFixed(2).replace('.', ',')}% входящего · оборот: ${fmtUsd(k.turnover)}`,
      `Средний перевод: ${fmtUsd(k.avgTx)} · медиана: ${fmtUsd(k.medianTx)} · крупнейший: ${fmtUsd(k.maxTx)}`,
      `Активных дней: ${k.activeDays}${k.ageDays !== null ? ` · возраст адреса: ${k.ageDays} дн.` : ''}`,
      `Баланс: ${fmtToken(cr.account.balanceNative, 6)} ${cr.chain.toUpperCase()}${cr.account.tokens.length ? ` · токенов: ${cr.account.tokens.length}` : ''}`,
    ];
    for (const l of lines) textBlock(l, 8, C_WHITE, 2);
    y += 2;
  }

  // ---------- МЕТОДОЛОГИЯ + РЕКОМЕНДАЦИИ ----------
  addPage();
  section('Методология и ограничения');
  textBlock('Каждый источник «грязи» оценивается: base × доля входящего объёма × затухание по времени контакта. Base: прямой контакт 100, 1 хоп 70, 2 хопа 45, 3 хопа 20. Затухание 0,5^лет. Итог объединяет источники вероятностно: 100 × (1 − Π(1 − score/100)).', 7.5, C_WHITE, 3);
  textBlock('Источники: санкционный список OFAC SDN; скам/фишинг-базы (ScamSniffer, модерация жалоб); freeze-листы эмитентов USDT/USDC (ончейн isBlackListed); GoPlus Security (EVM); индекс депозитов миксеров; публичные реестры меток бирж и сервисов; курсы CoinGecko.', 7.5, C_MUTED, 3);
  textBlock('Ограничения: анализируется выборка последних транзакций, не вся история; exposure — вероятностное разнесение по меткам; отсутствие совпадений не является гарантией чистоты. Документ — вероятностная интерпретация публичных данных, не юридическое заключение и не финансовый совет.', 7.5, C_WARNING, 3);
  section('Рекомендации');
  for (const r of RECS[aml.level] ?? RECS.low) textBlock(r, 7.5, C_WHITE, 1);

  // ---------- ФУТЕР НА ВСЕХ СТРАНИЦАХ ----------
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    p.drawLine({ start: { x: MARGIN, y: 34 }, end: { x: A4_W - MARGIN, y: 34 }, thickness: 0.5, color: C_BORDER });
    draw(p, 'AML/KYT-скоринг по публичным данным · вероятностная оценка · не заменяет регулируемый комплаенс', MARGIN, A4_H - 28, 6.5, sans, C_MUTED);
    drawRight(p, `${i + 1}/${pages.length}`, A4_W - MARGIN, A4_H - 28, 6.5, bold, C_MUTED);
  });

  return doc.save();
}
