// E2E v8.4: реальный роутер + реальные провайдеры (TronGrid/Tronscan/CoinGecko),
// api.telegram.org перехвачен стабом — весь исходящий контент проверяется автоматически.
// Сценарии (заказчик 23.12): меню v8.4 без Мониторинга/AI + кнопка Баланс; pending-стейт
// («нажал транзакции — вышел анализ»); TRON-хэш 564eb… (был «не найден»); полные балансы
// в обычной проверке; txpdf с полными адресами; fullpdf с реестром операций; bal-ref.
// Запуск: set -a; . /home/z/my-project/.env; set +a; node scripts/test-v84.ts

import { makeSandbox } from './sandbox.ts';
import { handleUpdate } from '../worker/src/tg/router.ts';
import type { RouterDeps } from '../worker/src/tg/router.ts';
import { BotApi } from '../worker/src/tg/bot.ts';
import type { TgUpdate } from '../worker/src/tg/bot-types.ts';
import { writeFileSync, mkdirSync } from 'node:fs';

// ---------- capture-стаб Telegram ----------
interface Sent {
  method: string;
  text?: string;
  kbTexts: string[];
  cbData: string[];
  doc?: { name: string; bytes: Uint8Array };
  caption?: string;
  t: number;
}
const sent: Sent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('https://api.telegram.org/')) {
    const method = url.split('/').pop() ?? '';
    const rec: Sent = { method, kbTexts: [], cbData: [], t: Date.now() };
    try {
      if (method === 'sendMessage' && typeof init?.body === 'string') {
        const p = JSON.parse(init.body) as { text?: string; reply_markup?: { inline_keyboard?: { text: string; callback_data?: string }[][] } };
        rec.text = p.text;
        rec.kbTexts = (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
        rec.cbData = (p.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? '');
      } else if (method === 'sendDocument' && init?.body instanceof FormData) {
        const doc = init.body.get('document') as File | null;
        const cap = init.body.get('caption');
        rec.doc = doc ? { name: doc.name, bytes: new Uint8Array(await doc.arrayBuffer()) } : undefined;
        rec.caption = typeof cap === 'string' ? cap : undefined;
      } else if (method === 'editMessageText' && typeof init?.body === 'string') {
        const p = JSON.parse(init.body) as { text?: string };
        rec.text = p.text;
      }
    } catch { /* capture best-effort */ }
    sent.push(rec);
    return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input as Request, init);
}) as typeof fetch;

// ---------- сценарии ----------
let failed = 0;
const t0 = Date.now();
const since = () => `${((Date.now() - t0) / 1000).toFixed(1)}с`;
function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) console.log(`  PASS ${name} ${detail ? `(${detail})` : ''}`);
  else { console.log(`  FAIL ${name} ${detail ? `— ${detail}` : ''}`); failed++; }
}
function lastByMethod(method: string): Sent | undefined {
  for (let i = sent.length - 1; i >= 0; i--) if (sent[i].method === method) return sent[i];
  return undefined;
}
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  const a = Date.now();
  try {
    await fn();
    console.log(`[${name}] готово за ${((Date.now() - a) / 1000).toFixed(1)}с`);
  } catch (e) {
    console.log(`[${name}] ИСКЛЮЧЕНИЕ: ${(e as Error).message}`);
    failed++;
  }
}

async function main(): Promise<void> {
  const { ctx, registry } = makeSandbox();
  const chatId = ctx.cfg.adminId;
  const api = new BotApi(ctx);
  const deps: RouterDeps = { ctx, registry, api };
  const upd = (id: number, text: string): TgUpdate => ({
    update_id: id,
    message: {
      message_id: id, from: { id: chatId, is_bot: false, first_name: 'QA', username: 'qa_tester' },
      chat: { id: chatId, type: 'private', first_name: 'QA' }, date: Math.floor(Date.now() / 1000), text,
    },
  } as unknown as TgUpdate);
  const cb = (id: number, data: string): TgUpdate => ({
    update_id: id,
    callback_query: {
      id: `cb${id}`, from: { id: chatId, is_bot: false, first_name: 'QA', username: 'qa_tester' },
      message: { message_id: 500 + id, chat: { id: chatId, type: 'private', first_name: 'QA' }, date: Math.floor(Date.now() / 1000), text: 'панель' },
      chat_instance: 'qa', data,
    },
  } as unknown as TgUpdate);

  const ADDR = 'TK2xgkMBsUp6Hk1R5PjLQUb7mZaASw3AiB'; // реальный TRON-кошелёк (186 tx, USDT-heavy)
  const HASH = '564eb45363cf0abaeb394cf3e8fc725cef0c36ca75ffcde4e394a83581f5a650'; // баг-хэш заказчика

  // 1. /menu — панель v8.4
  await step('1 /menu', async () => {
    await handleUpdate(deps, upd(1, '/menu'));
    const m = lastByMethod('sendMessage');
    ok('меню v8.4', m?.text?.includes('ARES CRYPTO — МЕНЮ') === true && m?.text?.includes('v8.4') === true);
    ok('нет Мониторинг', !m?.kbTexts.some((t) => t.includes('Мониторинг')));
    ok('нет AI', !m?.kbTexts.some((t) => t.includes('AI')));
    ok('есть Баланс', m?.kbTexts.includes('💰 Баланс') === true, `кнопок: ${m?.kbTexts.length}`);
    ok(' есть Мониторинг-строка убрана', !(m?.text?.includes('мониторинг, жалоба') ?? false));
  });

  // 2. pending: m-tx → адрес → ТРАНЗАКЦИИ (раньше уходило в анализ)
  await step('2 m-tx → адрес → transh', async () => {
    await handleUpdate(deps, cb(2, 'm-tx'));
    const p = lastByMethod('sendMessage');
    ok('промпт транзакций', p?.text?.includes('последние 30 транзакций') === true);
    const start = p?.t ?? 0;
    await handleUpdate(deps, upd(3, ADDR));
    const win = sent.filter((s) => s.t > start);
    ok('ушло в ТРАНЗАКЦИИ (не анализ)', win.some((s) => /ТРАНЗАКЦИ/i.test(s.text ?? '')) && !win.some((s) => /ОТЧЁТ ПО КОШЕЛЬКУ/i.test(s.text ?? '')), `сообщений: ${win.length}`);
    ok('кнопка PDF в чат', win.some((s) => s.cbData.some((d) => d.startsWith('txpdf:'))));
    console.log(`    фрагмент: ${(win.find((s) => /ТРАНЗАКЦИ/i.test(s.text ?? ''))?.text ?? '').slice(0, 160).replace(/\n/g, ' | ')}`);
  });

  // 3. TRON-хэш заказчика (был «не найдена»)
  await step('3 хэш 564eb… → карточка', async () => {
    await handleUpdate(deps, cb(4, 'm-hash'));
    const start = lastByMethod('sendMessage')?.t ?? 0;
    await handleUpdate(deps, upd(5, HASH));
    const win = sent.filter((s) => s.t > start);
    ok('карточка не «не найдена»', !win.some((s) => s.text?.includes('не найдена') ?? false));
    const card = win.find((s) => s.text?.includes('ТРАНЗАКЦИЯ'));
    ok('сумма/токен распознаны', /USDT/.test(card?.text ?? '') && !/TRC20\b/.test(card?.text ?? ''), card?.text?.split('\n').slice(1, 6).join(' | '));
    ok('статус success', card?.text?.includes('успеш') === true);
    ok('полные адреса в карточке', (card?.text ?? '').includes('TV9VW38eGo3dq3nfSrCu3i8gQSAtbNFp1U'));
  });

  // 4. m-bal → адрес → полный баланс + Tronscan + Обновить
  await step('4 m-bal → баланс', async () => {
    await handleUpdate(deps, cb(6, 'm-bal'));
    const p = lastByMethod('sendMessage');
    ok('промпт баланса', p?.text?.includes('полный баланс всех монет') === true);
    await handleUpdate(deps, upd(7, ADDR));
    const m = lastByMethod('sendMessage');
    ok('заголовок полного баланса', m?.text?.includes('ПОЛНЫЙ БАЛАНС') === true);
    ok('нативная TRX', m?.text?.includes('TRX') === true);
    ok('токены перечислены', m?.text?.includes('USDT') === true);
    ok('ссылка Tronscan', m?.text?.includes('tronscan.org') === true);
    ok('кнопка Обновить', m?.cbData.includes('bal-ref') === true, `kb: ${m?.kbTexts.join(',')}`);
    const st = JSON.parse((await ctx.db.getUser(chatId)).settingsJson ?? '{}') as { lastBalAddr?: string };
    ok('lastBalAddr сохранён', st.lastBalAddr === ADDR, st.lastBalAddr ?? 'нет');
  });

  // 5. bal-ref — обновление в один тап
  await step('5 bal-ref', async () => {
    const before = sent.filter((s) => s.method === 'sendMessage').length;
    await handleUpdate(deps, cb(8, 'bal-ref'));
    const bal = sent.filter((s) => s.method === 'sendMessage').slice(before);
    ok('баланс обновился', bal.some((s) => s.text?.includes('ПОЛНЫЙ БАЛАНС') === true));
  });

  // 6. bal-check — полный отчёт по адресу из кнопки
  await step('6 bal-check → быстрый отчёт', async () => {
    const start = lastByMethod('sendMessage')?.t ?? 0;
    await handleUpdate(deps, cb(9, 'bal-check'));
    const win = sent.filter((s) => s.t > start);
    const rep = win.find((s) => s.text?.includes('ОТЧЁТ ПО КОШЕЛЬКУ'));
    ok('отчёт по кошельку', !!rep);
    ok('Токены (N) в отчёте', /Токены \(\d+\)/.test(rep?.text ?? ''), (rep?.text ?? '').match(/🪙[^\n]*/)?.[0]?.slice(0, 80) ?? 'нет строки токенов');
    ok('Tronscan в отчёте', rep?.text?.includes('Tronscan') === true);
  });

  // 7. txpdf — полный адрес в колонке контрагента
  await step('7 txpdf → PDF', async () => {
    const docsBefore = sent.filter((s) => s.method === 'sendDocument').length;
    await handleUpdate(deps, cb(10, `txpdf:tron:${ADDR}`));
    const docMsg = sent.filter((s) => s.method === 'sendDocument').slice(docsBefore)[0];
    ok('документ ушёл', !!docMsg?.doc?.bytes?.length, `${docMsg?.doc?.bytes?.length ?? 0} Б`);
    if (docMsg?.doc?.bytes?.length) {
      mkdirSync('/tmp/v84', { recursive: true });
      writeFileSync('/tmp/v84/txpdf.pdf', docMsg.doc.bytes);
      console.log('    → /tmp/v84/txpdf.pdf');
    }
  });

  // 8. fullpdf — реестр операций в полном отчёте
  await step('8 fullpdf → PDF', async () => {
    const docsBefore = sent.filter((s) => s.method === 'sendDocument').length;
    await handleUpdate(deps, cb(11, `fullpdf:tron:${ADDR}`));
    const docMsg = sent.filter((s) => s.method === 'sendDocument').slice(docsBefore)[0];
    ok('документ ушёл', !!docMsg?.doc?.bytes?.length, `${docMsg?.doc?.bytes?.length ?? 0} Б`);
    ok('caption с риском', docMsg?.caption?.includes('Полный отчёт') === true);
    if (docMsg?.doc?.bytes?.length) {
      writeFileSync('/tmp/v84/fullpdf.pdf', docMsg.doc.bytes);
      console.log('    → /tmp/v84/fullpdf.pdf');
    }
  });

  // 9. m-aml → адрес → AML-досье PDF (pending)
  await step('9 m-aml → AML PDF', async () => {
    await handleUpdate(deps, cb(12, 'm-aml'));
    const p = lastByMethod('sendMessage');
    ok('промпт AML', p?.text?.includes('AML') === true);
    const start = p?.t ?? 0;
    const docsBefore = sent.filter((s) => s.method === 'sendDocument').length;
    await handleUpdate(deps, upd(13, ADDR));
    const docMsg = sent.filter((s) => s.method === 'sendDocument').slice(docsBefore)[0];
    ok('досье документом', !!docMsg?.doc?.name?.startsWith('aml-'), docMsg?.doc?.name);
  });

  // 10. unknown-текст → подсказка с меню-панелью
  await step('10 unknown → панель', async () => {
    await handleUpdate(deps, upd(14, 'приветик'));
    const m = lastByMethod('sendMessage');
    ok('меню снова', /Не понял ввод|ARES CRYPTO — МЕНЮ/.test(m?.text ?? ''), (m?.text ?? '').slice(0, 120));
  });

  console.log(`\n=== ИТОГ: ${failed === 0 ? 'ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ' : `ПРОВАЛОВ: ${failed}`} (${since()}) ===`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => { console.error('harness crashed:', e); process.exit(1); });
