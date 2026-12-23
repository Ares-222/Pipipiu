// Command router (spec §14). Free text -> detect() -> automatic /check.

import type { AppCtx } from '../core/ctx.ts';
import type { AdapterRegistry } from '../adapters/registry.ts';
import type { TgUpdate } from './bot-types.ts';
import { BotApi } from './bot.ts';
import { buildWalletReport, buildTxCard } from '../service/report.ts';
import { renderReport, renderTxCard, renderTraceProgress, renderTraceResult, esc, renderAml } from './formatter.ts';
import type { WalletReport } from '../core/types.ts';
import { reportKb, txKb, historyKb, p2pKb, watchAlertKb, transhKb, menuPanel, menuMessage, balanceKb } from './keyboards.ts';
import { buildTxHistoryPdf, explorerTxUrl, CHAIN_NAMES } from './txpdf.ts';
import { buildAmlPdf } from './amlpdf.ts';
import { buildFullReportPdf } from './fullpdf.ts';
import type { ChainId } from '../core/types.ts';
import { resolveInput, suggestFixes } from '../core/detect.ts';
import { runTrace } from '../engine/tracer.ts';
import { monitorCycle, addWatch } from '../engine/monitor.ts';
import { checkQuota, incQuota, getUser, updateSettings, getSettings, quotaText, setPendingCmd, takePendingCmd } from '../engine/quota.ts';
import { telegramLinks, resolveTelegram, resolveTonDomain } from '../engine/tonosint.ts';
import { syncOfac, syncScamSniffer, downloadOfac, downloadScamSniffer } from '../engine/feeds.ts';
import { aiComment } from '../engine/ai.ts';
import { LabelEngine } from '../engine/labels.ts';
import { compareAddresses } from '../engine/compare.ts';
import { searchTonTransfers } from '../engine/tonsearch.ts';
import { detectFormat } from '../core/detect.ts';
import { DISCLAIMER } from '../core/types.ts';
import { CHAINS } from '../core/types.ts';
import { fmtDate, fmtAmount } from '../core/util.ts';

export interface RouterDeps {
  ctx: AppCtx;
  registry: AdapterRegistry;
  api: BotApi;
  botUsername?: string;
}

export async function handleUpdate(deps: RouterDeps, update: TgUpdate): Promise<void> {
  const { ctx, api } = deps;
  try {
    if (update.callback_query) {
      await handleCallback(deps, update.callback_query.data ?? '', update.callback_query.from.id, update.callback_query.id);
      return;
    }
    const msg = update.message ?? update.edited_message;
    if (!msg?.text) return;
    const chatId = msg.chat.id;
    const username = msg.from?.username;
    await getUser(ctx, chatId, username); // ensure user row exists (onboarding stats)

    const text = msg.text.trim();
    if (text.startsWith('/')) {
      const [cmdRaw, ...rest] = text.slice(1).split(/\s+/);
      const cmd = cmdRaw.split('@')[0].toLowerCase();
      const args = rest.join(' ');
      await handleCommand(deps, cmd, args, chatId);
    } else {
      await freeText(deps, chatId, text);
    }
  } catch (e) {
    const chatId = update.message?.chat.id ?? update.callback_query?.from.id;
    await ctx.db.addErrorLog('router', String((e as Error).message));
    if (chatId) {
      await api.sendMessage(chatId, friendlyError(e)).catch(() => { /* ignore */ });
    }
  }
}

function friendlyError(e: unknown): string {
  const m = String((e as Error).message ?? e);
  if (/429|rate/i.test(m)) return '⏳ Источники данных перегружены (лимит запросов). Повтори через минуту — обычно помогает.';
  if (/circuit-open/.test(m)) return '🛠 Провайдер временно отключён (авто-предохранитель), идёт работа через резервные источники. Повтори через пару минут.';
  if (/HTTP 5\d\d/.test(m)) return '☁️ Сеть блокчейнов отвечает с ошибками. Повтори через минуту.';
  return '⚠️ Что-то сломалось на нашей стороне, но данные других сетей не затронуты. Повтори запрос или проверь формат ввода.';
}

// ---------- commands ----------

async function handleCommand(deps: RouterDeps, cmd: string, args: string, chatId: number): Promise<void> {
  const { ctx, api } = deps;
  const isAdmin = ctx.isOwner(chatId);

  switch (cmd) {
    case 'start': {
      // v8.1 (заказчик, скрин ARES GYM): /start = меню-сообщение с панелью кнопок.
      await api.sendMessage(chatId, menuMessage(), menuPanel(ctx.cfg.miniappUrl, isAdmin));
      return;
    }
    case 'help': {
      await api.sendMessage(chatId, [
        `<b>Команды Ares Crypto</b>`,
        `/check &lt;адрес&gt; — быстрый отчёт (или просто пришли адрес)`,
        `/balance &lt;адрес&gt; — полный баланс всех монет + Tronscan + кнопка «Обновить» (в меню — 💰 Баланс)`,
        `/trace &lt;адрес&gt; — расследование: граф потоков, «куда утекло», распутывание миксеров`,
        `/tx &lt;hash&gt; — разбор транзакции + переход к кошелькам`,
        `/transh &lt;адрес&gt; — последние 30 транзакций + кнопка «📄 Все транзакции (PDF в чат)»`,
        `/menu — закрепить кнопки меню (замена команд)`,
        `/aml &lt;адрес&gt; — AML-скоринг с разбивкой · полное AML/KYT-досье PDF: кнопка «🛡 AML-отчёт (PDF в чат)» под отчётом`,
        `/ai &lt;адрес&gt; — AI-комментарий к отчёту (OpenRouter, модель бесплатная)`,
        `/profile &lt;адрес&gt; — поведенческий профиль целиком`,
        `/ton &lt;@user|.ton|адрес&gt; — связи с Telegram по публичным NFT/DNS данным`,
        `/tonsearch &lt;TON-адрес&gt; memo=комментарий amount=150 days=30 — найти перевод по memo/сумме`,
        `/compare &lt;addr1&gt; &lt;addr2&gt; — общие контрагенты и общий источник двух кошельков`,
        `/multichain &lt;0x-адрес&gt; — сводка по Ethereum · BSC · Polygon одной кнопкой`,
        `/quota — остатки дневных лимитов`,
        `/watch, /watchlist, /unwatch — мониторинг каждые 5 минут (freeze-алерты включены)`,
        `/p2p &lt;адрес&gt; — карточка «можно ли отдавать контрагенту»`,
        `/history — последние проверки · /settings — настройки`,
        isAdmin ? `/admin addlabel|labels|syncofac|stats|broadcast|export` : '',
        ``,
        `<i>${DISCLAIMER}</i>`,
      ].filter(Boolean).join('\n'));
      return;
    }
    case 'check': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес после команды: <code>/check TR7NHq…</code>'); return; }
      await quickCheck(deps, chatId, args);
      return;
    }
    case 'trace': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/trace TR7NHq…</code>'); return; }
      await traceCmd(deps, chatId, args);
      return;
    }
    case 'tx': {
      if (!args) { await api.sendMessage(chatId, 'Пришли хэш: <code>/tx 0xabc…</code>'); return; }
      await txCmd(deps, chatId, args);
      return;
    }
    // v8.4 (заказчик): полный баланс всех монет + эксплорер + «Обновить»
    case 'balance': {
      await balanceCmd(deps, chatId, args);
      return;
    }
    // v8 (заказчик 23.12): последние 30 транзакций кошелька + PDF-выгрузка по кнопке.
    case 'transh':
    case 'txs': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/transh TR7NHq…</code> — покажу последние 30 транзакций.'); return; }
      await transhCmd(deps, chatId, args);
      return;
    }
    case 'menu': {
      await api.sendMessage(chatId, menuMessage(), menuPanel(ctx.cfg.miniappUrl, isAdmin));
      return;
    }
    case 'aml': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/aml …</code>'); return; }
      const q = await checkQuota(ctx, chatId, 'aml');
      if (!q.ok) { await api.sendMessage(chatId, quotaText('aml', q.left, q.resetLocal)); return; }
      const rep = await buildWalletReport(ctx, deps.registry, args, { withAml: true });
      const aml = rep.chains[0]?.aml;
      await incQuota(ctx, chatId, 'aml');
      if (!aml) { await api.sendMessage(chatId, 'AML-оценка недоступна для этого ввода.'); return; }
      await api.sendMessage(chatId, renderAml(aml));
      return;
    }
    case 'profile': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/profile …</code>'); return; }
      await quickCheck(deps, chatId, args, true);
      return;
    }
    case 'ai': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/ai TR7NHq…</code> — соберу отчёт и добавлю AI-комментарий.'); return; }
      await aiFlow(deps, chatId, args);
      return;
    }
    case 'ton': {
      await tonCmd(deps, chatId, args);
      return;
    }
    case 'watch': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/watch TR7NHq…</code> (проверка каждые 5 минут)'); return; }
      await watchCmd(deps, chatId, args);
      return;
    }
    case 'watchlist': {
      await watchlistCmd(deps, chatId);
      return;
    }
    case 'unwatch': {
      const w = args.trim();
      if (!w) { await api.sendMessage(chatId, '<code>/unwatch &lt;адрес&gt;</code> или <code>/unwatch all</code>'); return; }
      const mine = await ctx.db.listWatches(chatId);
      let removed = 0;
      for (const row of mine) {
        if (w.toLowerCase() === 'all' || row.addr.toLowerCase() === w.toLowerCase()) {
          await ctx.db.updateWatchState(row.id, row.lastStateJson ?? '{}', row.lastCheck ?? 0, false);
          removed++;
        }
      }
      await api.sendMessage(chatId, removed ? `Снял с мониторинга: ${removed}` : 'Не нашёл такой адрес в списке.');
      return;
    }
    case 'p2p': {
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес контрагента: <code>/p2p …</code>'); return; }
      const rep = await buildWalletReport(ctx, deps.registry, args);
      const cr = rep.chains[0];
      if (!cr) { await api.sendMessage(chatId, esc(rep.warnings.join(' ')) || 'Контрагент не найден.'); return; }
      const k = cr.kpi;
      const top = cr.findings.slice(0, 3).map((f) => `${SEV(f.severity)} ${esc(f.title)}`).join('\n');
      const verdictRu = verdictText(rep.verdict.level);
      await api.sendMessage(chatId, [
        `🤝 <b>ПРОВЕРКА КОНТРАГЕНТА</b>`,
        `<code>${esc(args)}</code>`,
        `${verdictRu} риск ${rep.verdict.score}/100`,
        cr.classification ? `Тип: <b>${esc(cr.classification.title)}</b> (${cr.classification.confidence})` : '',
        cr.account.createdAt ? `Возраст: ${Math.floor((ctx.now() - cr.account.createdAt) / 86400)} дн.` : '',
        k ? `Оборот: ${Math.round(k.turnover)}$ · контрагентов ${k.counterpartiesIn + k.counterpartiesOut}` : '',
        top ? `Топ-риски:\n${top}` : 'Явных признаков риска не найдено (эвристика).',
        ``,
        `💬 Вердикт: ${p2pAdvice(rep.verdict.level, cr.classification?.title)}`,
        ``,
        `<i>${DISCLAIMER}</i>`,
      ].filter(Boolean).join('\n'), p2pKb(cr.chain, cr.account.addr, ctx.cfg.miniappUrl));
      return;
    }
    case 'history': {
      const checks = await ctx.db.listChecks(chatId, 10);
      if (!checks.length) { await api.sendMessage(chatId, 'Пока пусто. Пришли адрес — история появится здесь.'); return; }
      await api.sendMessage(chatId, '🕘 Последние проверки (нажми, чтобы повторить):', historyKb(checks.map((c) => ({ input: c.input, chain: c.chain, verdict: c.verdict }))));
      return;
    }
    case 'settings': {
      const s = await getSettings(ctx, chatId);
      const m = args.match(/min\s*=?\s*([\d.]+)/i);
      const d = args.match(/depth\s*=?\s*([1-4])/i);
      if (m) await updateSettings(ctx, chatId, { minAlertUsd: parseFloat(m[1]) });
      if (d) await updateSettings(ctx, chatId, { traceDepth: parseInt(d[1], 10) });
      const s2 = m || d ? await getSettings(ctx, chatId) : s;
      await api.sendMessage(chatId, [
        `⚙️ <b>Настройки</b>`,
        `· Минимальная сумма алертов: ${s2.minAlertUsd}$`,
        `· Глубина трассировки по умолчанию: ${s2.traceDepth}`,
        `· Квоты в сутки: 40 быстрых · 5 расследований · 40 AML · 5 адресов мониторинга`,
        ``,
        `Изменить: <code>/settings min=20</code> · <code>/settings depth=3</code>`,
      ].join('\n'));
      return;
    }
    case 'report': {
      // user scam flag (K2): goes to moderation queue (admin), low confidence
      if (!args) { await api.sendMessage(chatId, 'Пришли адрес: <code>/report 0x…</code> — пометить как скам (пойдёт на модерацию)'); return; }
      const l = new LabelEngine(ctx);
      await l.addLabel({ chain: '*', addr: args.trim(), category: 'scam', name: 'Скам (жалоба юзера, на модерации)', source: 'user-report', confidence: 'low', addedBy: String(chatId) });
      await api.sendMessage(chatId, '✅ Жалоба принята и ушла на модерацию админу. Метка появится в отчётах после проверки.');
      await api.sendMessage(ctx.cfg.adminId, `⚠️ <b>Жалоба на скам</b>\nот ${chatId}\nадрес: <code>${esc(args.trim())}</code>\n\nПодтвердить: /admin addlabel ${args.trim()} scam <имя>\nОтклонить: /admin rmlabel ${args.trim()} scam`).catch(() => { /* admin chat not started */ });
      return;
    }
    case 'pdf': {
      await pdfCmd(deps, chatId, args);
      return;
    }
    case 'tonsearch': {
      await tonSearchCmd(deps, chatId, args);
      return;
    }
    case 'compare': {
      await compareCmd(deps, chatId, args);
      return;
    }
    case 'multichain': {
      await multichainCmd(deps, chatId, args);
      return;
    }
    case 'quota': {
      const u = await getUser(ctx, chatId);
      const owner = ctx.isOwner(chatId);
      const left = (used: number, lim: number) => (owner ? '∞ (админ)' : `${Math.max(0, lim - used)} из ${lim}`);
      await api.sendMessage(chatId, [
        `📊 <b>Лимиты на сегодня</b> (обновление в 00:00 UTC)`,
        `· Быстрых отчётов: ${left(u.quickUsed, ctx.cfg.quotaQuick)}`,
        `· Расследований: ${left(u.deepUsed, ctx.cfg.quotaDeep)}`,
        `· AML-проверок: ${left(u.amlUsed, ctx.cfg.quotaAml)}`,
        `· Адресов мониторинга: ${owner ? '∞ (админ)' : ctx.cfg.quotaWatches}`,
        ``,
        `<i>Квоты — защита free-лимитов провайдеров. Повторная проверка того же адреса в течение 15 минут не списывает лимит (кэш).</i>`,
      ].join('\n'));
      return;
    }
    case 'admin': {
      if (!isAdmin) { await api.sendMessage(chatId, 'Команда только для админа.'); return; }
      await adminCmd(deps, chatId, args);
      return;
    }
    default:
      await api.sendMessage(chatId, `Не знаю команду /${esc(cmd)}. Пришли адрес или хэш — разберусь сам. /help — список.`);
  }
}

const SEV = (s: string) => (s === 'red' ? '🔴' : s === 'yellow' ? '🟡' : s === 'blue' ? '🔵' : '⚪');
const verdictText = (l: string) => ({ clean: '🟢 ЧИСТЫЙ', low: '🟢 НИЗКИЙ', medium: '🟡 СРЕДНИЙ', high: '🟠 ВЫСОКИЙ', critical: '🔴 КРИТИЧЕСКИЙ' }[l] ?? '⚪');

function p2pAdvice(level: string, classification?: string): string {
  if (level === 'critical') return 'Не отдавай крипту. Есть санкционные/скам-связи — риск блокировки и потери.';
  if (level === 'high') return 'Отдавать опасно. Свежесть профиля и связи с грязными источниками выше нормы.';
  if (level === 'medium') {
    return classification && /биржа|сервис/i.test(classification)
      ? 'Похоже на сервисный/биржевой кошелёк — допустимо с обычными предосторожностями (проверь сумму и memo).'
      : 'Осторожно: есть подозрительные признаки. Предпочитай короткие сделки и проверку после первого перевода.';
  }
  return 'Признаков риска мало. Как всегда: не отправляй всё сразу одним переводом.';
}

// ---------- flows ----------

// /ai: полный отчёт (withAml) → компактный дайджест → OpenRouter → блок «AI-КОММЕНТАРИЙ».
// Квота — как у расследований ('deep', 5/день): за AI стоит полноценный сбор отчёта.
async function aiFlow(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api } = deps;
  const q = await checkQuota(ctx, chatId, 'deep');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('deep', q.left, q.resetLocal)); return; }
  await api.sendMessage(chatId, '🤖 Собираю отчёт и передаю модели (до 30 сек)…').catch(() => { /* ignore */ });
  try {
    const rep = await buildWalletReport(ctx, deps.registry, input, { withAml: true });
    await incQuota(ctx, chatId, 'deep');
    const cr = rep.chains[0];
    const res = await aiComment(ctx, rep, cr?.chain ?? 'tron', cr?.account.addr ?? input.trim());
    const body = res.ok ? res.text : `⚠️ ${res.reason}`;
    const foot = res.ok
      ? `\n\n<i>Модель: ${esc(res.model)}. AI только пересказывает данные отчёта и может ошибаться — проверяй по деталям (${esc('кнопка AML-детали')}).</i>`
      : '';
    await api.sendMessage(chatId, [
      `🤖 <b>AI-КОММЕНТАРИЙ</b>`,
      `<code>${esc(input.trim())}</code>`,
      `${verdictText(rep.verdict.level)} риск ${rep.verdict.score}/100`,
      ``,
      body,
      foot,
      ``,
      `<i>${DISCLAIMER}</i>`,
    ].filter(Boolean).join('\n'), cr ? reportKb({ addr: cr.account.addr, chain: cr.chain, miniappUrl: ctx.cfg.miniappUrl }) : undefined);
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

async function quickCheck(deps: RouterDeps, chatId: number, input: string, fullProfile = false): Promise<void> {
  const { ctx, api } = deps;
  const q = await checkQuota(ctx, chatId, 'quick');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('quick', q.left, q.resetLocal)); return; }
  const started = Date.now();
  const rep = await buildWalletReport(ctx, deps.registry, input);
  await incQuota(ctx, chatId, 'quick');
  const parts = renderReport(rep);
  const cr = rep.chains[0];
  if (cr) {
    await ctx.db.addCheck({ chatId, input, chain: cr.chain, verdict: `${rep.verdict.score}/100 ${rep.verdict.level}`, summaryJson: JSON.stringify({ chains: rep.chains.map((c) => c.chain) }), createdTs: ctx.now() });
  }
  await api.sendMessage(chatId, parts.join('\n'), reportKb({
    addr: cr?.account.addr ?? input,
    chain: cr?.chain ?? 'tron',
    miniappUrl: ctx.cfg.miniappUrl,
  }));
  await api.sendMessage(chatId, `⏱ Готово за ${(Date.now() - started) / 1000} сек. Что дальше: 🔍 расследование · 📸 фотокарточка · 🔔 мониторинг.`, undefined).catch(() => { /* optional */ });
  void fullProfile;
}

async function traceCmd(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api } = deps;
  const q = await checkQuota(ctx, chatId, 'deep');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('deep', q.left, q.resetLocal)); return; }
  const resolved = await resolveInput(input, deps.registry, 3000);
  const chain = resolved.candidates[0]?.chains[0];
  const addr = resolved.clean ?? '';
  if (!chain || !addr) { await api.sendMessage(chatId, 'Не распознал адрес.'); return; }
  await incQuota(ctx, chatId, 'deep');
  const s = await getSettings(ctx, chatId);
  const traceId = await ctx.db.saveTrace({ root: addr, chain, depth: s.traceDepth, status: 'running', chatId, createdTs: ctx.now(), stateJson: '{}' });

  const started = Date.now();
  const res = await runTrace(ctx, deps.registry, chain, addr, {
    depth: s.traceDepth,
    onProgress: (step, total, expanded, note) => {
      api.sendMessage(chatId, renderTraceProgress(step, total, expanded, `${note} · ${(Date.now() - started) / 1000}с`)).catch(() => { /* ignore */ });
    },
  });
  await ctx.db.updateTrace(traceId, { status: res.truncated ? 'partial' : 'done', resultJson: JSON.stringify(res) });
  const parts = renderTraceResult(res);
  await api.sendMessage(chatId, parts.join('\n'), reportKb({ addr, chain, miniappUrl: ctx.cfg.miniappUrl }));
  await api.sendMessage(chatId, `📤 Экспорт графа: /history → JSON-дамп доступен в Mini App (кнопка ⬇ JSON). Fetch-бюджет: ${res.fetchesUsed}/30.`, undefined).catch(() => { /* ignore */ });
}

async function txCmd(deps: RouterDeps, chatId: number, hash: string): Promise<void> {
  const { api, registry } = deps;
  // probe chains for the hash (§6: eth -> tron -> ton)
  for (const chain of ['eth', 'tron', 'ton'] as const) {
    const card = await buildTxCard(deps.ctx, registry, chain, hash).catch(() => null);
    if (card && card.from) {
      await api.sendMessage(chatId, renderTxCard(card), txKb(card));
      return;
    }
  }
  await api.sendMessage(chatId, 'Транзакция не найдена ни в одном источнике (ETH/TRON/TON). Проверь хэш или укажи сеть вручную позже.');
}

// v8.4 (заказчик): кнопка «Баланс» / /balance <адрес> — полный баланс всех монет
// (нативная + токены), ссылка на эксплорер и кнопка «Обновить» (следить за пополнением).
// Адрес запоминается в settingsJson.lastBalAddr — bal-ref/bal-check работают без повторного ввода.
async function balanceCmd(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api, registry } = deps;
  const addr = (input ?? '').trim();
  if (!addr) {
    await api.sendMessage(chatId, 'Пришли адрес одним сообщением: <code>TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t</code> — покажу полный баланс всех монет.');
    return;
  }
  const resolved = await resolveInput(addr, registry, 1500);
  const fmt = resolved.candidates[0];
  if (!fmt || fmt.kind === 'tx-hash') {
    await api.sendMessage(chatId, 'Это не похоже на адрес кошелька. Пришли адрес (TRON/TON/ETH/BTC/Solana) одним сообщением.');
    return;
  }
  const chain = (fmt.chains[0] ?? 'tron') as ChainId;
  const adapter = registry.get(chain);
  if (!adapter) { await api.sendMessage(chatId, 'Сеть этого адреса пока не поддерживается.'); return; }
  await api.sendMessage(chatId, '💰 Считаю балансы (нативная монета + все токены)…').catch(() => { /* ignore */ });
  try {
    const acc = await adapter.account(addr);
    const toks = acc.tokens.length ? acc.tokens : (await registry.tokens(chain, addr).catch(() => []));
    const info = CHAINS[chain];
    const lines: string[] = [
      `💰 <b>ПОЛНЫЙ БАЛАНС · ${esc(info.name).toUpperCase()}</b>`,
      `<code>${esc(acc.addr)}</code>`,
      ``,
      `· <b>${fmtAmount(acc.balanceNative)} ${info.native}</b> — нативная монета`,
    ];
    for (const t of toks.slice(0, 14)) lines.push(`· ${esc(t.symbol)}: <b>${fmtAmount(t.amount)}</b>`);
    if (toks.length > 14) lines.push(`… и ещё ${toks.length - 14} токенов`);
    if (!toks.length) lines.push(`· токены: не найдены`);
    lines.push(
      ``,
      `🔗 <a href="${esc(info.explorerAddr(acc.addr))}">${chain === 'tron' ? 'Открыть в Tronscan' : 'Открыть в эксплорере'}</a>`,
      `Обновлено: ${new Date(ctx.now() * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC · нажми «🔄 Обновить», чтобы проверить пополнения.`,
      ``,
      `<i>${DISCLAIMER}</i>`,
    );
    await updateSettings(ctx, chatId, { lastBalAddr: acc.addr });
    await api.sendMessage(chatId, lines.join('\n'), balanceKb());
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

// v8 (заказчик 23.12): /transh <адрес> — последние 30 транзакций списком + инлайн-кнопка
// «📄 Все транзакции (PDF в чат)» (callback txpdf) и ссылка на эксплорер для TRON/ETH/TON/BTC/SOL.
const fmtNum = (v: number) => v.toLocaleString('ru-RU', { maximumFractionDigits: 6 });
const shortCp = (a: string) => (a.length > 14 ? `${a.slice(0, 10)}…${a.slice(-4)}` : a);

async function transhCmd(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api, registry } = deps;
  const q = await checkQuota(ctx, chatId, 'quick');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('quick', q.left, q.resetLocal)); return; }
  const resolved = await resolveInput(input, registry, 3000);
  const chain = resolved.candidates[0]?.chains[0] as ChainId | undefined;
  const addr = resolved.clean ?? '';
  if (!chain || !addr) { await api.sendMessage(chatId, 'Не распознал адрес кошелька. Пример: <code>/transh TR7NHq…</code>'); return; }
  const adapter = registry.get(chain);
  if (!adapter) { await api.sendMessage(chatId, `Сеть ${esc(chain)} пока без поддержки истории.`); return; }
  const page = await adapter.transactions(addr, { limit: 40 });
  const txs = [...page.txs].sort((a, b) => b.ts - a.ts).slice(0, 30);
  await incQuota(ctx, chatId, 'quick');
  await ctx.db.addCheck({ chatId, input: addr, chain, verdict: 'tx-history', summaryJson: JSON.stringify({ from: 'transh' }), createdTs: ctx.now() }).catch(() => { /* история не критична */ });
  if (!txs.length) {
    await api.sendMessage(chatId, [
      `🧭 По адресу <code>${esc(addr)}</code> (${esc(CHAIN_NAMES[chain] ?? chain)}) транзакций не найдено.`,
      `<i>Либо кошелёк пуст и неактивен, либо источники данных отдают пустую страницу — повтори позже.</i>`,
    ].join('\n'), transhKb(chain, addr, null));
    return;
  }
  const lines = [`🧭 <b>ПОСЛЕДНИЕ ТРАНЗАКЦИИ · ${esc((CHAIN_NAMES[chain] ?? chain).toUpperCase())}</b>`, `<code>${esc(addr)}</code>`, ``];
  for (let i = 0; i < txs.length; i++) {
    const t = txs[i];
    const dt = new Date(t.ts * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
    const arrow = t.direction === 'in' ? '▼ +' : t.direction === 'out' ? '▲ −' : '↺';
    const cp = t.direction === 'in' ? (t.labelFrom?.name ?? t.from) : (t.labelTo?.name ?? t.to);
    const dirWord = t.direction === 'in' ? 'от' : t.direction === 'out' ? '→' : '·';
    const link = t.hash && explorerTxUrl(t.chain, t.hash) ? `<a href="${explorerTxUrl(t.chain, t.hash)}">🔗</a>` : '';
    lines.push(`#${i + 1} ${dt} ${arrow}<b>${fmtNum(t.amount)}</b> ${esc(t.asset)} ${dirWord} ${esc(shortCp(cp))} ${link}`);
  }
  lines.push('', `<i>Показаны последние ${txs.length} операций по адресу. Кнопка ниже — выгрузка всей истории в PDF (до 500 операций) с ссылками на эксплорер. Все времена UTC.</i>`);
  const lastUrl = txs[0]?.hash ? explorerTxUrl(chain, txs[0].hash) : null;
  await api.sendMessage(chatId, lines.join('\n'), transhKb(chain, addr, lastUrl));
}

async function tonCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api } = deps;
  if (!arg) { await api.sendMessage(chatId, 'Пришли @username, .ton-домен или TON-адрес.'); return; }
  const a = arg.trim();
  if (a.startsWith('@') || a.includes('.ton')) {
    const found = a.includes('.ton') ? await resolveTonDomain(ctx, a) : await resolveTelegram(ctx, a);
    if (!found?.addr) {
      await api.sendMessage(chatId, a.includes('.ton')
        ? `Домен ${esc(a)} не найден в TON DNS.`
        : `@${a.replace('@', '')} не привязан к TON-кошельку через TON DNS.`);
      return;
    }
    const links = await telegramLinks(ctx, found.addr).catch(() => undefined);
    await api.sendMessage(chatId, [
      `📨 <b>TON OSINT</b>`,
      `${a} → <code>${esc(found.addr)}</code>`,
      links ? '' : '(публичных NFT/доменных связей не найдено)',
      links?.usernames.length ? `Usernames: ${links.usernames.map((u) => `${u.username} (${u.confidence})`).join(', ')}` : '',
      links?.numbers.length ? `Номера: ${links.numbers.map((n) => `${n.number} (${n.confidence})`).join(', ')}` : '',
      links?.domains.length ? `Домены: ${links.domains.map((d) => `${d.domain} (${d.confidence})`).join(', ')}` : '',
      links?.note ? `<i>${esc(links.note)}</i>` : '',
      ``,
      `Полный отчёт по кошельку: пришли адрес <code>${esc(found.addr)}</code>`,
      `<i>${DISCLAIMER}</i>`,
    ].filter(Boolean).join('\n'));
    return;
  }
  const links = await telegramLinks(ctx, a).catch(() => undefined);
  await api.sendMessage(chatId, links && (links.usernames.length || links.numbers.length || links.domains.length)
    ? [
      `📨 <b>Связи с Telegram для</b> <code>${esc(a)}</code>`,
      ...links.usernames.map((u) => `· ${esc(u.username)} (${u.confidence}) → t.me/${u.username.replace('@', '')}`),
      ...links.numbers.map((n) => `· номер ${esc(n.number)} (${n.confidence})`),
      ...links.domains.map((d) => `· ${esc(d.domain)} (${d.confidence})`),
      links.note ? `<i>${esc(links.note)}</i>` : '',
    ].filter(Boolean).join('\n')
    : 'Публичных связей с Telegram не найдено (NFT usernames/номера/домены).');
}

async function watchCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api } = deps;
  const resolved = await resolveInput(arg, deps.registry, 3000);
  const chain = resolved.candidates[0]?.chains[0] ?? 'tron';
  const addr = resolved.clean ?? arg.trim();
  try {
    const w = await addWatch(ctx, chatId, chain, addr, (await getSettings(ctx, chatId)).minAlertUsd);
    await api.sendMessage(chatId, [
      `🔔 <b>Мониторинг включён</b>`,
      `<code>${esc(w.addr)}</code> (${esc(CHAINS[chain as keyof typeof CHAINS]?.name ?? chain)})`,
      `Проверка каждые 5 минут · фильтр сумм: от ${w.minUsd}$`,
      `Придёт пуш: «сколько и чего пришло, откуда; куда и сколько ушло» с метками контрагентов.`,
      ``,
      `Список: /watchlist · Отписать: /unwatch`,
    ].join('\n'));
  } catch (e) {
    await api.sendMessage(chatId, esc(String((e as Error).message)));
  }
}

async function watchlistCmd(deps: RouterDeps, chatId: number): Promise<void> {
  const { ctx, api } = deps;
  const mine = (await ctx.db.listWatches(chatId)).filter((w) => w.active);
  if (!mine.length) { await api.sendMessage(chatId, 'Список пуст. Добавь: <code>/watch &lt;адрес&gt;</code>'); return; }
  const ids = mine.map((w) => w.id);
  const events = await ctx.db.listWatchEvents(ids, 10);
  const lines = mine.map((w) => `· <code>${esc(w.addr)}</code> (${esc(w.chain)})${w.lastCheck ? ` · обновлён ${fmtDate(w.lastCheck)}` : ''}`);
  const evLines = events.map((e) => `  ${e.direction === 'in' ? '🔻' : '🔺'} ${e.amount} ${esc(e.asset)} ${e.direction === 'in' ? 'от' : '→'} <code>${esc(e.counterparty.slice(0, 10))}…</code>${e.label ? ` ${esc(e.label)}` : ''}`);
  await api.sendMessage(chatId, [`🔔 <b>Мониторинг (${mine.length})</b>`, ...lines, evLines.length ? `\nПоследние события:` : '', ...evLines].filter(Boolean).join('\n'));
}

// v7 (№4): поиск TON-перевода по memo/сумме/окну — «найди мой перевод».
async function tonSearchCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api } = deps;
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) {
    await api.sendMessage(chatId, [
      `<b>Поиск перевода в TON</b>`,
      `<code>/tonsearch &lt;TON-адрес&gt; memo=комментарий amount=150 days=30</code>`,
      `Порядок флагов любой; вместо флагов можно просто перечислить: сумма — число, остальное — считается memo.`,
      `Пример: <code>/tonsearch EQA…TQr memo=за услугу amount=150 days=14</code>`,
    ].join('\n'));
    return;
  }
  const addr = parts[0];
  let memo: string | undefined, amount: number | undefined, days: number | undefined;
  for (const p of parts.slice(1)) {
    const m = p.match(/^(memo|amount|days)=(.+)$/i);
    if (m) {
      if (m[1].toLowerCase() === 'memo') memo = m[2];
      if (m[1].toLowerCase() === 'amount') amount = parseFloat(m[2].replace(',', '.')) || undefined;
      if (m[1].toLowerCase() === 'days') days = parseInt(m[2], 10) || undefined;
      continue;
    }
    if (/^[\d.,]+$/.test(p)) amount = parseFloat(p.replace(',', '.')) || undefined;
    else memo = [memo, p].filter(Boolean).join(' ');
  }
  if (!memo && !amount) { await api.sendMessage(chatId, 'Укажи хотя бы одно: memo=… или amount=…'); return; }
  await api.sendMessage(chatId, '🔎 Ищу по истории TON (до 30 сек)…').catch(() => { /* ignore */ });
  try {
    const r = await searchTonTransfers(ctx, deps.registry, addr, { memo, amount, days });
    const lines = [`🔎 <b>ПОИСК ПЕРЕВОДА · TON</b>`, `<code>${addr}</code>`, r.note, ``];
    if (!r.matches.length) lines.push('Совпадений нет. Проверь комментарий (регистр не важен) и окно времени; увеличь days при необходимости.');
    for (const m of r.matches.slice(0, 12)) {
      const dt = new Date(m.ts * 1000).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
      const dir = m.direction === 'in' ? '▼ вход' : m.direction === 'out' ? '▲ вывод' : '↻ себе';
      lines.push(`${dir} <b>${m.amount} ${m.asset}</b> · ${dt} UTC`);
      lines.push(`   совпало: ${m.reason}${m.memo ? ` · memo: ${m.memo.slice(0, 40)}` : ''}`);
      lines.push(`   <code>${m.hash.slice(0, 46)}${m.hash.length > 46 ? '…' : ''}</code>`);
    }
    lines.push('', `<i>${DISCLAIMER}</i>`);
    await api.sendMessage(chatId, lines.join('\n'));
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

// v7 (№14): пересечение двух кошельков одной сети.
async function compareCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api } = deps;
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) {
    await api.sendMessage(chatId, 'Сравнение двух кошельков: <code>/compare &lt;addr1&gt; &lt;addr2&gt;</code> — общие контрагенты и общий источник финансирования.');
    return;
  }
  const [a, b] = parts;
  const fmtA = detectFormat(a)[0];
  const chain = fmtA?.chains[0] ?? 'tron';
  if (!fmtA || fmtA.kind === 'tx-hash') { await api.sendMessage(chatId, 'Первый аргумент не похож на адрес кошелька.'); return; }
  await api.sendMessage(chatId, '⚖️ Сравниваю кошельки (до 30 сек)…').catch(() => { /* ignore */ });
  try {
    const r = await compareAddresses(ctx, deps.registry, chain, a, b);
    const lines = [`⚖️ <b>СРАВНЕНИЕ КОШЕЛЬКОВ · ${chain.toUpperCase()}</b>`, `<code>${a}</code>`, `<code>${b}</code>`, '', r.note, ``];
    if (r.funders.length) lines.push(`🔗 Общий источник финансирования (отправлял обоим): ${r.funders.map((f) => `<code>${f}</code>`).join(', ')} — косвенная связь кошельков.`);
    if (r.receivers.length) lines.push(`↔ Общие получатели (оба переводили им): ${r.receivers.map((f) => `<code>${f}</code>`).join(', ')}`);
    if (!r.common.length && !r.funders.length && !r.receivers.length) lines.push('Прямых пересечений в выборке не найдено: общих контрагентов нет.');
    if (r.common.length) {
      lines.push('', `<b>Общие контрагенты (${r.common.length}):</b>`);
      for (const c of r.common.slice(0, 10)) {
        lines.push(`· <code>${c.addr.slice(0, 12)}…</code>${c.label ? ` ${c.label}` : ''} · A ${c.volA.toFixed(2)} / B ${c.volB.toFixed(2)} ${c.asset}`);
      }
    }
    lines.push('', `<i>${DISCLAIMER}</i>`);
    await api.sendMessage(chatId, lines.join('\n'));
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

// v7 (№8): мультичейн-сводка EVM-адреса.
async function multichainCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api, registry } = deps;
  const addr = arg.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) {
    await api.sendMessage(chatId, 'Мультичейн-сводка для EVM-адресов: <code>/multichain 0x…</code> — Ethereum · BSC · Polygon.');
    return;
  }
  const chains = ['eth', 'bsc', 'polygon'] as const;
  const names: Record<string, string> = { eth: 'Ethereum', bsc: 'BNB Chain', polygon: 'Polygon' };
  const rows = await Promise.allSettled(chains.map(async (c) => {
    const adapter = registry.get(c);
    if (!adapter) throw new Error('нет адаптера');
    const acc = await adapter.account(addr);
    return { c, acc };
  }));
  const lines = [`🌐 <b>МУЛЬТИЧЕЙН · один адрес, три сети</b>`, `<code>${addr}</code>`, ``];
  let any = false;
  for (const [i, r] of rows.entries()) {
    if (r.status === 'fulfilled') {
      const { c, acc } = r.value;
      any = any || acc.balanceNative > 0;
      lines.push(`· ${names[c]}: ${acc.balanceNative > 0 ? `<b>${acc.balanceNative}</b> ${c === 'eth' ? 'ETH' : c === 'bsc' ? 'BNB' : 'POL'}` : 'пусто'}${acc.isContract ? ' · смарт-контракт' : ''}${acc.partial ? ' · частичные данные' : ''}`);
    } else {
      lines.push(`· ${names[chains[i]]}: источник недоступен (${String((r.reason as Error).message).slice(0, 60)})`);
    }
  }
  lines.push(any ? '' : 'Балансов нет ни в одной из трёх сетей: адрес либо новый, либо активен в других сетях (TRON/TON/BTC/SOL — пришли адрес отдельно).');
  lines.push('', `Полный отчёт с историей: пришли адрес как обычно — <code>/check ${addr}</code>`);
  lines.push(`<i>${DISCLAIMER}</i>`);
  await api.sendMessage(chatId, lines.join('\n'));
}

async function pdfCmd(deps: RouterDeps, chatId: number, arg: string): Promise<void> {
  const { ctx, api } = deps;
  if (!arg) {
    await api.sendMessage(chatId, 'Пришли адрес: <code>/pdf TR7NHq…</code> — полный отчёт документом.');
    return;
  }
  const rep = await buildWalletReport(ctx, deps.registry, arg);
  const txt = renderPdfText(rep);
  const bytes = new TextEncoder().encode(txt);
  await api.sendDocument(chatId, bytes, `ares-report-${Date.now()}.txt`, 'Полный отчёт (текст). PDF-версия: кнопка PDF в Mini App.');
  await api.sendMessage(chatId, 'Документ отправлен. PDF с таблицами и графом доступен в Mini App — кнопка [PDF] на экране отчёта.');
}

async function adminCmd(deps: RouterDeps, chatId: number, args: string): Promise<void> {
  const { ctx, api } = deps;
  const [sub, ...rest] = args.trim().split(/\s+/);
  const l = new LabelEngine(ctx);
  switch (sub) {
    case 'addlabel': {
      const [addr, category, ...nameParts] = rest;
      if (!addr || !category) { await api.sendMessage(chatId, '/admin addlabel &lt;addr&gt; &lt;category&gt; &lt;name&gt;'); return; }
      await l.addLabel({ chain: chainFor(addr), addr: addr.toLowerCase(), category, name: nameParts.join(' ') || 'unnamed', source: 'admin', confidence: 'high', addedBy: String(chatId) });
      await api.sendMessage(chatId, `✅ Метка добавлена: ${category} «${esc(nameParts.join(' '))}» для <code>${esc(addr)}</code>`);
      return;
    }
    case 'rmlabel': {
      const [addr, category] = rest;
      if (!addr || !category) { await api.sendMessage(chatId, '/admin rmlabel &lt;addr&gt; &lt;category&gt;'); return; }
      const n = await ctx.db.deleteLabel(chainFor(addr), addr.toLowerCase(), category);
      await api.sendMessage(chatId, `Удалено меток: ${n}`);
      return;
    }
    case 'labels': {
      const rows = await ctx.db.listLabels(30);
      await api.sendMessage(chatId, ['🏷 <b>Метки (первые 30)</b>', ...rows.map((r) => `· ${esc(r.category)} ${esc(r.name)} → <code>${esc(r.addr.slice(0, 12))}…</code> (${esc(r.source)})`)].join('\n'));
      return;
    }
    case 'syncofac': {
      const csv = await downloadOfac();
      const r = await syncOfac(ctx.db, csv);
      const scam = await downloadScamSniffer();
      const s = await syncScamSniffer(ctx.db, scam);
      await api.sendMessage(chatId, `✅ Синк: OFAC +${r.inserted}, ScamSniffer +${s}`);
      return;
    }
    case 'stats': {
      const users = await ctx.db.listUsers();
      const watches = await ctx.db.listWatches();
      const errors = await ctx.db.listErrorLogs(5);
      await api.sendMessage(chatId, [
        `📊 <b>Статистика</b>`,
        `Юзеров: ${users.length} · мониторинг: ${watches.filter((w) => w.active).length}/${watches.length}`,
        `Метки: ${await ctx.db.labelCount()} · AML-источники: ${await ctx.db.amlSourceCount()}`,
        `Депозитов миксера в индексе: ${await ctx.db.mixerDepositCount()}`,
        errors.length ? `\nПоследние ошибки:\n${errors.map((e) => `· ${esc(e.where)}: ${esc(e.message.slice(0, 60))}`).join('\n')}` : '',
        `\nПредохранители: ${deps.ctx.breaker.status().filter((b) => b.fails > 0).map((b) => `${b.provider}(${b.fails})`).join(', ') || 'все в норме'}`,
      ].filter(Boolean).join('\n'));
      return;
    }
    case 'broadcast': {
      const msg = rest.join(' ');
      if (!msg) { await api.sendMessage(chatId, '/admin broadcast &lt;текст&gt;'); return; }
      const users = await ctx.db.listUsers();
      let sent = 0;
      for (const u of users) {
        await deps.api.sendMessage(u.chatId, `📢 ${esc(msg)}`).then(() => sent++).catch(() => { /* skip */ });
      }
      await api.sendMessage(chatId, `Отправлено: ${sent}/${users.length}`);
      return;
    }
    case 'export': {
      const rows = await ctx.db.listLabels(10000);
      const bytes = new TextEncoder().encode(JSON.stringify({ labels: rows, exportedAt: new Date().toISOString() }, null, 2));
      await deps.api.sendDocument(chatId, bytes, 'ares-labels-export.json', 'Экспорт меток (JSON)');
      return;
    }
    default:
      await api.sendMessage(chatId, '/admin addlabel|rmlabel|labels|syncofac|stats|broadcast|export');
  }
}

function chainFor(addr: string): string {
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return 'tron';
  if (/^(EQ|UQ)/.test(addr)) return 'ton';
  if (/^0x/.test(addr)) return 'eth';
  if (/^(bc1|[13])/.test(addr)) return 'btc';
  return '*';
}

// ---------- callbacks ----------

async function handleCallback(deps: RouterDeps, data: string, chatId: number, cbId: string): Promise<void> {
  const { ctx, api } = deps;
  await deps.api.answerCallback(cbId).catch(() => { /* ignore */ });
  const [act, chain, arg] = data.split(':');
  // v8.1: кнопки меню-панели (стиль ARES GYM). Ввод-нуждающиеся → промпт, остальные — сразу.
  if (act.startsWith('m-')) {
    // v8.4: промпт кнопки запоминает pending-команду — следующий ввод уйдёт в неё,
    // а не в быстрый отчёт (баг «нажал транзакции — вышел анализ»).
    const prompt = async (msg: string, pending?: string) => {
      await api.sendMessage(chatId, msg);
      if (pending) await setPendingCmd(ctx, chatId, pending);
    };
    switch (act) {
      case 'm-check': await prompt('🔍 Пришли адрес одним сообщением (TRON/TON/ETH/BTC/Solana) — сделаю быстрый отчёт с рисками и кнопками.'); return;
      case 'm-bal': await prompt('💰 Пришли адрес одним сообщением — покажу полный баланс всех монет, ссылку на Tronscan и кнопку «Обновить».', 'balance'); return;
      case 'm-hash': await prompt('🧾 Пришли хэш транзакции одним сообщением — разберу: откуда, куда, сумма, метки контрагентов.', 'tx'); return;
      case 'm-aml': await prompt('🛡 Пришли адрес одним сообщением — соберу AML/KYT-досье PDF в чат с разбивкой источников риска.', 'aml'); return;
      case 'm-trace': await prompt('🕵️ Пришли адрес одним сообщением — запущу расследование: граф потоков, «куда утекло», распутывание миксеров.', 'trace'); return;
      case 'm-cmp': await prompt('⚖️ Пришли два адреса через пробел одним сообщением — сравню профили, объёмы и риски.', 'compare'); return;
      case 'm-multi': await prompt('🧩 Пришли адреса через пробел (2–5) одним сообщением — соберу мультичейн-сводку по всем сетям.', 'multichain'); return;
      case 'm-fullpdf': await prompt('📄 Пришли адрес одним сообщением — соберу полный аналитический отчёт PDF в чат: вердикт, профиль, признаки, AML, реестр операций.', 'fullpdf'); return;
      case 'm-tx': await prompt('🧭 Пришли адрес одним сообщением — покажу последние 30 транзакций и кнопку «📄 Все транзакции (PDF в чат)».', 'transh'); return;
      case 'm-ton': await prompt('📨 Пришли @username, номер телефона или .ton-домен — соберу TON OSINT: связи, NFT, DNS.', 'ton'); return;
      case 'm-tonsearch': await prompt('🔎 Пришли адрес или username — найду упоминания и переводы в TON.', 'tonsearch'); return;
      case 'm-p2p': await handleCommand(deps, 'p2p', '', chatId); return;
      case 'm-watchlist': await handleCommand(deps, 'watchlist', '', chatId); return;
      case 'm-report': await prompt('🚨 Пришли адрес скама — уйдет жалоба на модерацию админу (/report).', 'report'); return;
      case 'm-hist': await handleCommand(deps, 'history', '', chatId); return;
      case 'm-quota': await handleCommand(deps, 'quota', '', chatId); return;
      case 'm-set': await handleCommand(deps, 'settings', '', chatId); return;
      case 'm-help': await handleCommand(deps, 'help', '', chatId); return;
      case 'm-admin': {
        if (!ctx.isOwner(chatId)) { await prompt('🛡 Раздел только для владельца.'); return; }
        await adminCmd(deps, chatId, 'stats');
        return;
      }
      default: await prompt('Неизвестное действие меню.'); return;
    }
  }
  switch (act) {
    case 'cp': {
      await quickCheck(deps, chatId, arg ?? '');
      return;
    }
    // v8.4 (заказчик): «Обновить баланс» под сообщением полного баланса — следить за пополнением
    case 'bal-ref': {
      const u = await getUser(ctx, chatId);
      const s = JSON.parse(u.settingsJson ?? '{}') as { lastBalAddr?: string };
      if (!s.lastBalAddr) { await api.sendMessage(chatId, 'Сначала пришли адрес — покажу баланс.'); return; }
      await deps.api.answerCallback(cbId, 'Обновляю…').catch(() => { /* ignore */ });
      await balanceCmd(deps, chatId, s.lastBalAddr);
      return;
    }
    case 'bal-check': {
      const u = await getUser(ctx, chatId);
      const s = JSON.parse(u.settingsJson ?? '{}') as { lastBalAddr?: string };
      if (!s.lastBalAddr) { await api.sendMessage(chatId, 'Сначала пришли адрес — покажу баланс.'); return; }
      await quickCheck(deps, chatId, s.lastBalAddr);
      return;
    }
    case 'trace': {
      await traceCmd(deps, chatId, arg ?? '');
      return;
    }
    case 'tracedeep': {
      const s = await getSettings(ctx, chatId);
      await updateSettings(ctx, chatId, { traceDepth: Math.min(4, s.traceDepth + 1) });
      await traceCmd(deps, chatId, arg ?? '');
      return;
    }
    case 'aml': {
      const q = await checkQuota(ctx, chatId, 'aml');
      if (!q.ok) { await api.sendMessage(chatId, quotaText('aml', q.left, q.resetLocal)); return; }
      const rep = await buildWalletReport(ctx, deps.registry, arg ?? '');
      const aml = rep.chains[0]?.aml;
      await incQuota(ctx, chatId, 'aml');
      await api.sendMessage(chatId, aml ? renderAml(aml) : 'AML недоступен.');
      return;
    }
    case 'ai': {
      await aiFlow(deps, chatId, arg ?? '');
      return;
    }
    case 'watch': {
      await watchCmd(deps, chatId, arg ?? '');
      return;
    }
    case 'pause':
    case 'unwatch': {
      const mine = await ctx.db.listWatches(chatId);
      const row = mine.find((w) => w.addr.toLowerCase() === (arg ?? '').toLowerCase());
      if (row) {
        await ctx.db.updateWatchState(row.id, row.lastStateJson ?? '{}', row.lastCheck ?? 0, act === 'pause' ? false : false);
        await api.sendMessage(chatId, act === 'pause' ? '⏸ Мониторинг поставлен на паузу. /watchlist' : '❌ Отписал.');
      } else await api.sendMessage(chatId, 'Адрес не найден в твоём списке.');
      return;
    }
    case 'txpdf': {
      // v8: кнопка «📄 Все транзакции (PDF в чат)» под выдачей /transh. Квота — deep
      // (пагинация до 500 операций = несколько запросов к провайдерам).
      const q = await checkQuota(ctx, chatId, 'deep');
      if (!q.ok) { await api.sendMessage(chatId, quotaText('deep', q.left, q.resetLocal)); return; }
      const adapter = deps.registry.get(chain as ChainId);
      if (!adapter || !arg) { await api.sendMessage(chatId, 'Не распознал адрес для выгрузки.'); return; }
      await api.sendMessage(chatId, '📄 Собираю полную историю в PDF (до 500 последних операций)…');
      try {
        const r = await deps.registry.transactionsAll(chain as ChainId, arg, 500);
        if (!r.txs.length) { await api.sendMessage(chatId, 'Транзакций по этому адресу не найдено.'); return; }
        await incQuota(ctx, chatId, 'deep');
        const pdf = await buildTxHistoryPdf(r.txs, { addr: arg, chain, deep: r.deep, cap: r.txs.length >= 500 ? 500 : undefined });
        const fname = `tx-${chain}-${arg.slice(0, 7)}-${new Date().toISOString().slice(0, 10)}.pdf`;
        const capNote = r.deep ? '' : ` Сеть ${esc(CHAIN_NAMES[chain] ?? chain)} отдаёт историю одной страницей.`;
        await api.sendDocument(chatId, pdf, fname, `Все транзакции: ${r.txs.length} шт · ${CHAIN_NAMES[chain] ?? chain}${capNote}. Клик по txid открывает эксплорер.`);
      } catch (e) {
        await api.sendMessage(chatId, friendlyError(e));
      }
      return;
    }
    case 'amlpdf': {
      if (!arg) { await api.sendMessage(chatId, 'Не распознал адрес для AML-досье.'); return; }
      await amlpdfFlow(deps, chatId, arg);
      return;
    }
    case 'fullpdf': {
      if (!arg) { await api.sendMessage(chatId, 'Не распознал адрес для полного отчёта.'); return; }
      await fullpdfFlow(deps, chatId, arg);
      return;
    }
    case 'canceltrace': {
      await api.sendMessage(chatId, '🛑 Расследование отменено (частичный результат выше).');
      return;
    }
    default:
      await api.sendMessage(chatId, 'Неизвестное действие.');
  }
}

// v8.4: маршрутизация ввода после промпта кнопки меню. Если ввод не подошёл под
// команду — false, и дальше обычный роутинг (адрес → отчёт, хэш → карточка).
async function routePending(deps: RouterDeps, chatId: number, cmd: string, text: string): Promise<boolean> {
  const resolved = await resolveInput(text, deps.registry, 3000);
  const isAddr = !!resolved.kind && resolved.kind !== 'tx-hash' && resolved.kind !== 'telegram' && resolved.kind !== 'ton-dns';
  switch (cmd) {
    case 'tx': if (resolved.kind === 'tx-hash') { await txCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'transh': if (isAddr) { await transhCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'balance': if (isAddr) { await balanceCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'aml': if (isAddr) { await amlpdfFlow(deps, chatId, resolved.clean!); return true; } return false;
    case 'trace': if (isAddr) { await traceCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'watch': if (isAddr) { await watchCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'fullpdf': if (isAddr) { await fullpdfFlow(deps, chatId, resolved.clean!); return true; } return false;
    case 'ton':
      if (resolved.kind === 'telegram' || resolved.kind === 'ton-dns') {
        await tonCmd(deps, chatId, resolved.clean!.startsWith('@') ? resolved.clean! : (resolved.kind === 'ton-dns' ? resolved.clean! : '@' + resolved.clean!));
        return true;
      }
      return false;
    case 'tonsearch': if (resolved.kind) { await tonSearchCmd(deps, chatId, resolved.clean!); return true; } return false;
    case 'report': if (isAddr) { await handleCommand(deps, 'report', resolved.clean!, chatId); return true; } return false;
    // сравнение/мультичейн: свои ошибки «нужно 2 адреса» — нормальный UX, отдаём любой ввод
    case 'compare': await compareCmd(deps, chatId, text); return true;
    case 'multichain': await multichainCmd(deps, chatId, text); return true;
    default: return false;
  }
}

// v8.4: AML/KYT-досье PDF в чат (кнопка в карточке + pending из меню). Квота — как у /aml.
async function amlpdfFlow(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api } = deps;
  const q = await checkQuota(ctx, chatId, 'aml');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('aml', q.left, q.resetLocal)); return; }
  await api.sendMessage(chatId, '🛡 Собираю AML/KYT-досье в PDF: скоринг, exposure, источники риска…');
  try {
    const rep = await buildWalletReport(ctx, deps.registry, input, { withAml: true });
    const aml = rep.chains[0]?.aml;
    await incQuota(ctx, chatId, 'aml');
    if (!aml) { await api.sendMessage(chatId, 'AML-оценка недоступна для этого ввода.'); return; }
    const pdf = await buildAmlPdf(rep);
    const fname = `aml-${rep.chains[0].chain}-${input.slice(0, 7)}-${new Date().toISOString().slice(0, 10)}.pdf`;
    await api.sendDocument(chatId, pdf, fname, `AML/KYT-досье: риск ${aml.score}/100 · ${rep.chains[0].chain.toUpperCase()} · собрано в чате, без входа в mini-app.`);
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

// v8.4: полный аналитический отчёт PDF в чат (кнопка в карточке отчёта + pending из меню).
// Квота deep — как у тяжёлых артефактов (trace/transh).
async function fullpdfFlow(deps: RouterDeps, chatId: number, input: string): Promise<void> {
  const { ctx, api } = deps;
  const q = await checkQuota(ctx, chatId, 'deep');
  if (!q.ok) { await api.sendMessage(chatId, quotaText('deep', q.left, q.resetLocal)); return; }
  await api.sendMessage(chatId, '📄 Собираю полный аналитический отчёт PDF: вердикт, профиль, признаки, AML, реестр операций…');
  try {
    const rep = await buildWalletReport(ctx, deps.registry, input, { withAml: true });
    if (!rep.chains.length) { await api.sendMessage(chatId, 'Отчёт недоступен для этого ввода.'); return; }
    await incQuota(ctx, chatId, 'deep');
    const pdf = await buildFullReportPdf(rep);
    const cr = rep.chains[0];
    const fname = `report-${cr.chain}-${input.slice(0, 7)}-${new Date().toISOString().slice(0, 10)}.pdf`;
    await api.sendDocument(chatId, pdf, fname, `Полный отчёт: риск ${rep.verdict.score}/100 · ${CHAIN_NAMES[cr.chain] ?? cr.chain} · собран в чате, без mini-app.`);
  } catch (e) {
    await api.sendMessage(chatId, friendlyError(e));
  }
}

// ---------- free text ----------

// v8.1 (стиль ARES GYM): «пришли боту любой символ — меню откроется снова» — кнопки панели
// шлют callback m-*, нераспознанный ввод заново открывает меню-сообщение.
async function freeText(deps: RouterDeps, chatId: number, text: string): Promise<void> {
  const { ctx } = deps;
  // v8.4: промпт кнопки меню ждёт ввод — свободный текст уходит в выбранную команду
  // (фикс «нажал транзакции, а вышел анализ»). Одноразовый, TTL 10 минут.
  const pending = await takePendingCmd(ctx, chatId);
  if (pending && await routePending(deps, chatId, pending, text)) return;
  const resolved = await resolveInput(text, deps.registry, 3000);
  if (resolved.kind === 'telegram' || resolved.kind === 'ton-dns') {
    await tonCmd(deps, chatId, resolved.clean!.startsWith('@') ? resolved.clean! : (resolved.kind === 'ton-dns' ? resolved.clean! : '@' + resolved.clean!));
    return;
  }
  if (resolved.kind === 'tx-hash') {
    await txCmd(deps, chatId, resolved.clean!);
    return;
  }
  if (resolved.kind) {
    await quickCheck(deps, chatId, text);
    return;
  }
  const fixes = suggestFixes(text);
  await deps.api.sendMessage(chatId, [
    '🤔 Не понял ввод. Адрес или хэш пришли отдельно — а меню вот, пользуйся:',
    ``,
    ...fixes.map((f) => `· ${esc(f)}`),
    ``,
    `Пример: <code>TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t</code>`,
  ].join('\n'), menuPanel(ctx.cfg.miniappUrl, ctx.isOwner(chatId)));
}

// PDF text fallback (K7: full client-side PDF lives in Mini App; here — honest text doc)
function renderPdfText(rep: WalletReport): string {
  const strip = (s: string) => s.replace(/<[^>]+>/g, '');
  const head = [
    'ARES CRYPTO-ANALYTICS — полный отчёт',
    `Объект: ${rep.input}`,
    `Сформирован: ${new Date(rep.createdAt * 1000).toISOString()}`,
    'Данные: публичные блокчейны. Вероятностные оценки. Не финансовый совет.',
    '='.repeat(64),
    '',
  ];
  const body = renderReport(rep).join('\n').split('\n').map(strip).join('\n');
  return head.join('\n') + body + '\n';
}

export { watchAlertKb, monitorCycle };
