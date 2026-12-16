// One ordered deadline per retained record. Existing records are indexed once
// when their player first wakes after deployment.
type Row = { expiresAt: number; writes?: { save?: string } };
const prefix = 'expiry:';
const indexKey = (key: string, at: number) => prefix + String(at).padStart(14,'0') + ':' + key;

export async function indexExpiry(tx: DurableObjectTransaction, key: string, row: Row, old?: Row) {
  if (old?.expiresAt === row.expiresAt) return;
  if (old) await tx.delete(indexKey(key,old.expiresAt));
  await tx.put(indexKey(key,row.expiresAt),key);
  const alarm = await tx.getAlarm();
  if (alarm === null || alarm > row.expiresAt) await tx.setAlarm(row.expiresAt);
}

export async function ensureIndex(storage: DurableObjectStorage) {
  if (await storage.get('expiryVersion') === 1) return;
  await storage.transaction(async tx => {
    if (await tx.get('expiryVersion') === 1) return;
    for (const prefix of ['plan:', 'receipt:', 'loot:', 'evidence:']) {
      for (const [key,row] of await tx.list<Row>({prefix})) {
        await indexExpiry(tx,key,row);
        if (row.writes?.save) await tx.put('reserved:'+key,key);
      }
    }
    await tx.put('expiryVersion',1);
  });
}

export async function collectExpired(storage: DurableObjectStorage, now: number) {
  await ensureIndex(storage);
  const due = await storage.list<string>({prefix, limit: 32});
  if (!due.size) return Infinity;
  const next = (index: string) => Number(index.slice(prefix.length,prefix.length+14));
  const first = next(due.keys().next().value!);
  if (first > now) return first;
  return storage.transaction(async tx => {
    for (const [index,key] of due) {
      if (next(index) > now) return next(index);
      const row = await tx.get<Row>(key);
      if (row && row.expiresAt <= now) {
        await tx.delete(key);
        if (key.startsWith('plan:')) await tx.delete('reserved:'+key);
      }
      await tx.delete(index);
    }
    return due.size === 32 ? now : Infinity;
  });
}
