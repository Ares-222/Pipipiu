// Workers KV implementation of KVLike (production).

// v7.2.2 (19.11): КРАСНЫЙ РУБИЛЬНИК записей KV. Free-квота KV (1000 записей/день)
// выжигалась автоматикой: чекпоинты mixindex-крона (3 цепи × 288 прогонов/сутки ≈ 900
// записей), кэши отчётов/страниц транзакций/меток/цен. Записи отключены в ЕДИНСТВЕННОЙ
// точке — WorkerKV.put(): вызов становится no-op. ЧТЕНИЯ работают как раньше —
// существующий кэш отдаётся до истечения TTL, затем источники читаются напрямую
// (KV — оптимизация, не зависимость, все loaders это уже учитывают). Исключение —
// префикс share: (1-2 записи/день), иначе ломается кнопка «поделиться».
// Вернуть обычный режим: поставить false и задеплоить.
export const KV_WRITES_OFF = true;

export interface KVNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export class WorkerKV {
  constructor(private ns: KVNamespaceLike) {}

  async get(key: string): Promise<string | null> {
    return this.ns.get(key);
  }
  async put(key: string, value: string, ttlSec?: number): Promise<void> {
    if (KV_WRITES_OFF && !key.startsWith('share:')) return; // рубильник: no-op вместо ns.put
    // KV minimum TTL is 60 s
    const ttl = Math.max(60, ttlSec ?? 600);
    await this.ns.put(key, value, { expirationTtl: ttl });
  }
  async delete(key: string): Promise<void> {
    await this.ns.delete(key);
  }
}
