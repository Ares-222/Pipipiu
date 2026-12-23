// TRON adapter. Primary: TronGrid API (key), fallback: Tronscan public API.
// Verified live 2026-11-14: both respond; trc20 endpoint returns token_info with decimals.

import type { ChainAdapter, Tx, TxPage, Page, Account, TokenBalance } from '../core/types.ts';
import type { AppCtx } from '../core/ctx.ts';
import { fetchJson } from '../core/http.ts';
import { hexToTronBase58, tronBase58ToHex, toNum, lower } from '../core/util.ts';
import { b58decode } from '../core/util.ts';

const TG = 'https://api.trongrid.io';
const TS = 'https://apilist.tronscanapi.com';

function tgHeaders(ctx: AppCtx): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json' };
  if (ctx.cfg.trongridKey) h['TRON-PRO-API-KEY'] = ctx.cfg.trongridKey;
  return h;
}

export function detectTronAddr(s: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) return false;
  const dec = b58decode(s);
  return !!dec && dec.length === 25 && dec[0] === 0x41;
}

interface TronGridTxRaw {
  txID: string;
  block_timestamp: number;
  ret?: { contractRet?: string; fee?: number }[];
  raw_data: {
    contract: {
      type: string;
      parameter: {
        value: { amount?: number; owner_address?: string; to_address?: string; data?: string; contract_address?: string };
      };
    }[];
  };
}

interface Trc20Raw {
  transaction_id: string;
  token_info: { symbol: string; address: string; decimals: number; name: string };
  block_timestamp: number;
  from: string;
  to: string;
  type: string;
  value: string;
}

interface TronScanAccount {
  address?: string;
  balance?: number;
  create_time?: number;
  totalTransactionCount?: number;
  totalFrozenBalanceForAddress?: number;
  is_contract?: boolean;
  accountType?: string | number;   // measured: 2 (number) for contracts
  trc20token_balances?: { tokenId: string; balance: string; tokenAbbr: string; tokenDecimal: number }[];
  tags?: { name?: string; tagType?: string }[];
  identity?: { name?: string } | null;
}

export class TronAdapter implements ChainAdapter {
  chain = 'tron' as const;
  private ctx: AppCtx;

  constructor(ctx: AppCtx) {
    this.ctx = ctx;
  }

  detect(addr: string): boolean {
    return detectTronAddr(addr.trim());
  }

  // Light probe: walletsolidity/getaccount with visible:true + base58 returns a tiny
  // object even for huge contracts (full /v1/accounts payload can exceed 3s budget).
  // Measured: returns {} for unactivated addresses, type:"Contract" for contracts.
  async probe(addr: string): Promise<boolean> {
    const r = await fetchJson<{ address?: string; balance?: number; type?: string }>(
      `${TG}/walletsolidity/getaccount`,
      {
        provider: 'trongrid',
        breaker: this.ctx.breaker,
        method: 'POST',
        headers: { ...tgHeaders(this.ctx), 'content-type': 'application/json' },
        body: JSON.stringify({ address: addr, visible: true }),
        timeoutMs: 2800,
        retries: 0,
      },
    );
    return !!r && (r.address !== undefined || r.balance !== undefined || r.type !== undefined);
  }

  async account(addr: string): Promise<Account> {
    const acc = await fetchJson<{ data: Record<string, unknown>[]; success?: boolean }>(
      `${TG}/v1/accounts/${addr}`,
      { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
    );
    const d = acc.data?.[0] as Record<string, unknown> | undefined;
    const balanceSun = toNum(d?.balance as number | undefined);
    const createdAtMs = d?.create_time as number | undefined;

    // Enrich with Tronscan: contract flag, tx count, provider tags (official API fields).
    let scan: TronScanAccount | null = null;
    try {
      scan = await fetchJson<TronScanAccount>(
        `${TS}/api/account?address=${addr}`,
        { provider: 'tronscan', breaker: this.ctx.breaker, timeoutMs: 6000, retries: 0 },
      );
    } catch { /* enrichment optional */ }

    return {
      chain: 'tron',
      addr,
      balanceNative: balanceSun / 1e6,
      tokens: await this.mapTokens(d?.trc20 as Record<string, unknown>[] | undefined, scan),
      txCount: scan?.totalTransactionCount ?? undefined,
      createdAt: createdAtMs ? Math.floor(createdAtMs / 1000) : undefined,
      // measured: Tronscan accountType === 2 (number) or 'ContractAccount' for contracts;
      // TronGrid exposes data[0].type === 'Contract'
      isContract: scan?.is_contract === true
        || scan?.accountType === 2
        || scan?.accountType === 'ContractAccount'
        || d?.type === 'Contract'
        || false,
      provider: scan ? 'trongrid+tronscan' : 'trongrid',
      partial: !scan,
      providers: ['trongrid', 'tronscan'],
    };
  }

  // v8.4 (заказчик: «показывает trx только»): полный список токенов. Раньше tokens()
  // ходил только на tronscan (trc20token_balances) — из CF он часто недоступен и список
  // приходил пустым. Теперь TronGrid первично (/v1/accounts → поле trc20), tronscan —
  // слияние символов и фолбэк.
  private async mapTokens(grid?: Record<string, unknown>[], scan?: TronScanAccount | null): Promise<TokenBalance[]> {
    type GridTok = { contract?: string; balance?: string | number; decimals?: number; symbol?: string; name?: string };
    const scanMap = new Map((scan?.trc20token_balances ?? []).map((t) => [t.tokenId, t]));
    const out: TokenBalance[] = [];
    for (const raw of (grid ?? []) as GridTok[]) {
      const amount = toNum(raw.balance) / 10 ** (raw.decimals ?? 6);
      if (!(amount > 0)) continue;
      const contract = raw.contract ? await hexToTronBase58(raw.contract) : null;
      const s = contract ? scanMap.get(contract) : undefined;
      out.push({
        symbol: raw.symbol || raw.name || s?.tokenAbbr || 'TRC20',
        contract: contract ?? undefined,
        amount,
        decimals: raw.decimals ?? (s?.tokenDecimal || 6),
      });
    }
    if (!out.length && scan?.trc20token_balances?.length) {
      for (const t of scan.trc20token_balances) {
        const amount = toNum(t.balance) / 10 ** (t.tokenDecimal || 6);
        if (amount > 0) out.push({ symbol: t.tokenAbbr || t.tokenId, contract: t.tokenId, amount, decimals: t.tokenDecimal || 6 });
      }
    }
    return out.sort((a, b) => b.amount - a.amount);
  }

  async tokens(addr: string): Promise<TokenBalance[]> {
    const acc = await fetchJson<{ data?: { trc20?: Record<string, unknown>[] }[] }>(
      `${TG}/v1/accounts/${addr}`,
      { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
    ).catch(() => null);
    let scan: TronScanAccount | null = null;
    try {
      scan = await fetchJson<TronScanAccount>(
        `${TS}/api/account?address=${addr}`,
        { provider: 'tronscan', breaker: this.ctx.breaker, timeoutMs: 6000, retries: 0 },
      );
    } catch { /* enrichment optional */ }
    return this.mapTokens(acc?.data?.[0]?.trc20, scan);
  }

  async transactions(addr: string, page?: Page): Promise<TxPage> {
    const limit = Math.min(page?.limit ?? 200, 200);
    const providers: string[] = [];
    const txs: Tx[] = [];
    const n = await this.fetchNative(addr, limit);
    const t = await this.fetchTrc20(addr, limit);
    if (!n.failed) providers.push('trongrid');
    if (!t.failed) providers.push('trongrid');
    txs.push(...n.txs, ...t.txs);
    let partial = n.failed || t.failed;

    // Fallback if TronGrid failed completely: Tronscan transfers API.
    if (txs.length === 0 && partial) {
      try {
        const r = await fetchJson<{ data: { transaction_id: string; block_ts: number; from: string; to: string; amount: number; tokenInfo?: { symbol: string; tokenId: string; decimals: number }; tokenName?: string; contract_type?: number; confirmed?: boolean }[]; total?: number }>(
          `${TS}/api/transfer?limit=${Math.min(limit, 50)}&start=0&sort=-timestamp&count=true&address=${addr}`,
          { provider: 'tronscan', breaker: this.ctx.breaker },
        );
        providers.push('tronscan');
        for (const raw of r.data ?? []) {
          const isToken = !!raw.tokenInfo;
          txs.push({
            hash: raw.transaction_id,
            chain: 'tron',
            ts: Math.floor(raw.block_ts / 1000),
            from: raw.from,
            to: raw.to,
            amount: isToken ? raw.amount / 10 ** (raw.tokenInfo?.decimals ?? 6) : raw.amount / 1e6,
            asset: isToken ? (raw.tokenInfo?.symbol ?? 'TRC20') : 'TRX',
            contract: isToken ? raw.tokenInfo?.tokenId : undefined,
            fee: 0,
            direction: raw.to === addr && raw.from === addr ? 'self' : raw.to === addr ? 'in' : 'out',
            kind: isToken ? 'token' : 'tx',
          });
        }
        partial = false;
      } catch { /* stay partial */ }
    }

    txs.sort((a, b) => b.ts - a.ts);
    return { txs, partial, providers };
  }

  // v8: полная история для PDF-выгрузки (/transh → «все транзакции»). transactions()
  // отдаёт одну страницу без курсора, поэтому fingerprint-пагинация обоих потоков
  // TronGrid (native + TRC-20) живёт здесь, внутри адаптера (tgHeaders + breaker).
  async transactionsDeep(addr: string, cap = 500): Promise<Tx[]> {
    const acc: Tx[] = [];
    const fp: { native?: string; trc20?: string } = {};
    for (let round = 0; round < 8 && acc.length < cap * 2; round++) {
      const [n, t] = await Promise.all([
        this.fetchNative(addr, 200, fp.native),
        this.fetchTrc20(addr, 200, fp.trc20),
      ]);
      fp.native = n.fingerprint;
      fp.trc20 = t.fingerprint;
      acc.push(...n.txs, ...t.txs);
      if (!fp.native && !fp.trc20) break; // оба потока исчерпаны
    }
    acc.sort((a, b) => b.ts - a.ts);
    return acc.slice(0, cap);
  }

  private async fetchNative(addr: string, limit: number, fingerprint?: string): Promise<{ txs: Tx[]; failed: boolean; fingerprint?: string }> {
    try {
      const url = `${TG}/v1/accounts/${addr}/transactions?limit=${limit}${fingerprint ? `&fingerprint=${encodeURIComponent(fingerprint)}` : ''}`;
      const r = await fetchJson<{ data: TronGridTxRaw[]; success?: boolean; meta?: { fingerprint?: string } }>(
        url,
        { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
      );
      const txs: Tx[] = [];
      for (const raw of r.data ?? []) {
        const c = raw.raw_data?.contract?.[0];
        if (!c || c.type !== 'TransferContract') continue;
        const from = await hexToTronBase58(c.parameter.value.owner_address ?? '');
        const to = await hexToTronBase58(c.parameter.value.to_address ?? '');
        if (!from || !to) continue;
        const dir = to === addr && from === addr ? 'self' : to === addr ? 'in' : from === addr ? 'out' : 'self';
        txs.push({
          hash: raw.txID,
          chain: 'tron',
          ts: Math.floor(raw.block_timestamp / 1000),
          from, to,
          amount: (c.parameter.value.amount ?? 0) / 1e6,
          asset: 'TRX',
          fee: 0,
          direction: dir,
          kind: 'tx',
        });
      }
      return { txs, failed: false, fingerprint: r.meta?.fingerprint };
    } catch {
      return { txs: [], failed: true };
    }
  }

  private async fetchTrc20(addr: string, limit: number, fingerprint?: string): Promise<{ txs: Tx[]; failed: boolean; fingerprint?: string }> {
    try {
      const url = `${TG}/v1/accounts/${addr}/transactions/trc20?limit=${limit}${fingerprint ? `&fingerprint=${encodeURIComponent(fingerprint)}` : ''}`;
      const r = await fetchJson<{ data: Trc20Raw[]; success?: boolean; meta?: { fingerprint?: string } }>(
        url,
        { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
      );
      const txs: Tx[] = [];
      for (const raw of r.data ?? []) {
        const dir = raw.to === addr && raw.from === addr ? 'self' : raw.to === addr ? 'in' : raw.from === addr ? 'out' : 'self';
        txs.push({
          hash: raw.transaction_id,
          chain: 'tron',
          ts: Math.floor(raw.block_timestamp / 1000),
          from: raw.from,
          to: raw.to,
          amount: toNum(raw.value) / 10 ** (raw.token_info.decimals || 6),
          asset: raw.token_info.symbol || 'TRC20',
          contract: raw.token_info.address,
          fee: 0,
          direction: dir,
          kind: 'token',
        });
      }
      return { txs, failed: false, fingerprint: r.meta?.fingerprint };
    } catch {
      return { txs: [], failed: true };
    }
  }

  async tx(hash: string): Promise<Tx | null> {
    // v8.4 (баг: «транзакция не найдена» при живом хэше): раньше только tronscan
    // transaction-info — из CF он часто отдаёт ошибку/обрыв, а для TRC-20-переводов
    // (TriggerSmartContract) amount/tokenInfo там null и парсилось как 0 TRX.
    // Теперь: TronGrid full-node gettransactionbyid (+ события для TRC-20), tronscan — фолбэк.
    return (await this.txByGrid(hash)) ?? (await this.txByTronscan(hash));
  }

  private async txByGrid(hash: string): Promise<Tx | null> {
    try {
      const raw = await fetchJson<TronGridTxRaw>(
        `${TG}/wallet/gettransactionbyid?value=${hash}`,
        { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
      );
      const c = raw?.raw_data?.contract?.[0];
      if (!raw?.txID || !c) return null;
      const ret = raw.ret?.[0]?.contractRet;
      const status: 'success' | 'failed' | undefined = ret === 'SUCCESS' ? 'success' : ret ? 'failed' : undefined;
      const val = c.parameter?.value ?? {};
      const from = await hexToTronBase58(val.owner_address ?? '');
      if (!from) return null;
      const ts = Math.floor((raw.block_timestamp ?? 0) / 1000);
      if (c.type === 'TransferContract') {
        const to = await hexToTronBase58(val.to_address ?? '');
        if (!to) return null;
        return { hash, chain: 'tron', ts, from, to, amount: (val.amount ?? 0) / 1e6, asset: 'TRX', fee: toNum(raw.ret?.[0]?.fee) / 1e6, direction: 'in', kind: 'tx', status };
      }
      // TriggerSmartContract и прочие вызовы контрактов: TRC-20 Transfer живёт в событиях.
      const ev = await fetchJson<{ data?: { event_name?: string; contract_address?: string; result?: Record<string, string> }[]; success?: boolean }>(
        `${TG}/v1/transactions/${hash}/events`,
        { provider: 'trongrid', breaker: this.ctx.breaker, headers: tgHeaders(this.ctx) },
      ).catch(() => null);
      const transfer = (ev?.data ?? []).find((e) => e.event_name === 'Transfer' && e.result?.value);
      if (transfer) {
        const to = await hexToTronBase58(transfer.result?.to ?? '');
        const meta = await this.tokenMeta(String(transfer.contract_address ?? ''));
        return {
          hash, chain: 'tron', ts, from, to: to ?? String(transfer.contract_address ?? ''),
          amount: toNum(transfer.result?.value) / 10 ** (meta.decimals || 6),
          asset: meta.symbol || 'TRC20',
          contract: transfer.contract_address || undefined,
          fee: toNum(raw.ret?.[0]?.fee) / 1e6,
          direction: 'in', kind: 'token', status,
        };
      }
      // вызов контракта без TRC-20-перевода (swap и т.п.) — честно показываем сам вызов
      return { hash, chain: 'tron', ts, from, to: await hexToTronBase58(val.contract_address ?? '') ?? '', amount: 0, asset: 'TRX', fee: toNum(raw.ret?.[0]?.fee) / 1e6, direction: 'in', kind: 'tx', status };
    } catch { return null; }
  }

  private async tokenMeta(contract: string): Promise<{ symbol?: string; decimals?: number }> {
    // (заказчик, фикс «Сумма: 5 TRC20») каноничные стейблы — без запросов; остальное —
    // tronscan token_trc20 (фильтр по contract=; trongrid /v1/tokens не существует — 404).
    const known: Record<string, { symbol: string; decimals: number }> = {
      [USDT_TRON]: { symbol: 'USDT', decimals: 6 },
    };
    if (known[contract]) return known[contract];
    const r = await fetchJson<{ trc20_tokens?: { symbol?: string; decimals?: number }[] }>(
      `${TS}/api/token_trc20?contract=${encodeURIComponent(contract)}&limit=1`,
      { provider: 'tronscan', breaker: this.ctx.breaker, timeoutMs: 6000, retries: 0 },
    ).catch(() => null);
    const t = r?.trc20_tokens?.[0];
    return t?.symbol ? { symbol: t.symbol, decimals: t.decimals ?? 6 } : {};
  }

  private async txByTronscan(hash: string): Promise<Tx | null> {
    try {
      const r = await fetchJson<Record<string, unknown>>(
        `${TS}/api/transaction-info?hash=${hash}`,
        { provider: 'tronscan', breaker: this.ctx.breaker },
      );
      if (!r || !r.hash) return null;
      const tokenInfo = r.tokenInfo as { symbol?: string; tokenId?: string; decimals?: number } | undefined;
      const from = String(r.ownerAddress ?? '');
      const to = String(r.toAddress ?? '');
      const cost = r.cost as { fee?: number; net_fee?: number; energy_fee?: number } | undefined;
      const fee = (toNum(cost?.net_fee) + toNum(cost?.energy_fee) || toNum(cost?.fee)) / 1e6;
      const status = String(r.contractRet ?? '') === 'SUCCESS' ? 'success' as const : r.contractRet ? 'failed' as const : undefined;
      // TRC-20: сумма живёт в netTransferList (amountStr — сырые единицы, decimals рядом);
      // tokenInfo/amount наверху бывают null именно для TriggerSmartContract.
      const ntl = (Array.isArray(r.netTransferList) ? r.netTransferList : []) as { tokenType?: string; amountStr?: string; decimals?: number; symbol?: string; contractAddress?: string }[];
      const tr20 = ntl.find((t) => t.tokenType === 'trc20' && t.amountStr);
      if (tr20) {
        return {
          hash, chain: 'tron',
          ts: Math.floor(toNum(r.timestamp as number | undefined) / 1000),
          from, to, amount: toNum(tr20.amountStr) / 10 ** (tr20.decimals || 6),
          asset: tr20.symbol || 'TRC20', contract: tr20.contractAddress,
          fee, direction: 'in', kind: 'token', status,
        };
      }
      const amount = toNum(r.amount as number | string | undefined);
      const isToken = !!tokenInfo;
      return {
        hash, chain: 'tron',
        ts: Math.floor(toNum(r.timestamp as number | undefined) / 1000),
        from, to,
        amount: isToken ? amount / 10 ** (tokenInfo?.decimals ?? 6) : amount / 1e6,
        asset: isToken ? (tokenInfo?.symbol ?? 'TRC20') : 'TRX',
        contract: isToken ? tokenInfo?.tokenId : undefined,
        fee, direction: 'in', kind: isToken ? 'token' : 'tx', status,
      };
    } catch { return null; }
  }

  async priceUsd(): Promise<number | undefined> {
    return this.ctx.prices.priceBySymbol('TRX');
  }
}

// USDT TRC-20 contract (canonical, verified on-chain):
export const USDT_TRON = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
export function lowerA(a: string): string { return lower(a); }
