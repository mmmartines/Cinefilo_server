import { createHash } from 'node:crypto';
import { db } from './astra';
import { type StoreSlot, type TicketSource, type WalletState, STORE_CATALOG } from './economy';

type AnyRecord = Record<string, any>;

let collectionsReady: Promise<void> | undefined;

async function ensureCollections() {
  if (!collectionsReady) {
    collectionsReady = (async () => {
      const existing = await db.listCollections();
      const names = new Set(existing.map((collection: AnyRecord) => collection.name));
      for (const name of ['ticket_wallets', 'ticket_ledger']) {
        if (names.has(name)) continue;
        try {
          await db.createCollection(name);
        } catch (error) {
          // Serverless instances can race while creating a collection. Astra may
          // report the existing auto-index name instead of the collection name.
          const latest = await db.listCollections();
          if (!latest.some((collection: AnyRecord) => collection.name === name)) throw error;
        }
      }
    })().catch((error) => {
      collectionsReady = undefined;
      throw error;
    });
  }
  return collectionsReady;
}

function transactionId(userId: string, source: TicketSource, sourceId: string) {
  return createHash('sha256').update(`${source}:${userId}:${sourceId}`).digest('hex');
}

function normalizeWallet(wallet?: AnyRecord | null): WalletState {
  return {
    balance: Math.max(0, Number(wallet?.balance || 0)),
    ownedItems: Array.isArray(wallet?.owned_items) ? wallet.owned_items : [],
    equipped: wallet?.equipped || {},
    processedTransactionIds: Array.isArray(wallet?.processed_transaction_ids) ? wallet.processed_transaction_ids : [],
  };
}

export async function getWallet(userId: string) {
  await ensureCollections();
  const wallets = db.collection('ticket_wallets');
  let wallet = await wallets.findOne({ user_id: userId });
  if (!wallet) {
    try {
      await wallets.insertOne({
        _id: userId,
        user_id: userId,
        balance: 0,
        owned_items: [],
        equipped: {},
        processed_transaction_ids: [],
        daily_ad_claims: {},
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    } catch {
      // Another request may have created this account's wallet concurrently.
    }
    wallet = await wallets.findOne({ user_id: userId });
  }
  return normalizeWallet(wallet);
}

export async function getWalletHistory(userId: string, limit = 25) {
  await ensureCollections();
  const rows = await db.collection('ticket_ledger').find({ user_id: userId }).toArray();
  return rows
    .filter((entry: AnyRecord) => entry.status === 'applied')
    .sort((a: AnyRecord, b: AnyRecord) => String(b.created_at).localeCompare(String(a.created_at)))
    .slice(0, limit)
    .map((entry: AnyRecord) => ({
      id: entry._id,
      amount: entry.amount,
      source: entry.source,
      source_id: entry.source_id,
      item_id: entry.item_id,
      created_at: entry.created_at,
    }));
}

export async function applyTicketTransaction(input: {
  userId: string;
  source: TicketSource;
  sourceId: string;
  amount: number;
  itemId?: string;
  metadata?: Record<string, string | number | boolean>;
}) {
  if (!Number.isSafeInteger(input.amount) || input.amount === 0) throw new Error('Montante de tickets inválido.');
  const id = transactionId(input.userId, input.source, input.sourceId);
  await ensureCollections();
  const ledger = db.collection('ticket_ledger');
  const wallets = db.collection('ticket_wallets');
  await getWallet(input.userId);

  let entry = await ledger.findOne({ _id: id });
  if (entry?.status === 'applied') {
    return { duplicate: true, wallet: await getWallet(input.userId) };
  }
  if (entry?.status === 'rejected') {
    return { duplicate: true, reason: entry.reason || 'transaction_rejected', wallet: await getWallet(input.userId) };
  }
  if (!entry) {
    const now = new Date().toISOString();
    try {
      await ledger.insertOne({
        _id: id,
        user_id: input.userId,
        amount: input.amount,
        source: input.source,
        source_id: input.sourceId,
        item_id: input.itemId,
        metadata: input.metadata || {},
        status: 'pending',
        created_at: now,
        updated_at: now,
      });
    } catch {
      // Deterministic _id provides idempotency under concurrent requests.
    }
    entry = await ledger.findOne({ _id: id });
  }
  if (!entry) throw new Error('Não foi possível iniciar a transação de tickets.');
  if (entry.user_id !== input.userId || entry.amount !== input.amount || entry.source !== input.source || entry.item_id !== input.itemId) {
    return { duplicate: true, reason: 'idempotency_conflict', wallet: await getWallet(input.userId) };
  }

  const walletBefore = await wallets.findOne({ user_id: input.userId });
  const walletState = normalizeWallet(walletBefore);
  if (walletState.processedTransactionIds.includes(id)) {
    await ledger.updateOne({ _id: id }, { $set: { status: 'applied', updated_at: new Date().toISOString() } });
    return { duplicate: true, wallet: walletState };
  }
  if (input.itemId && walletState.ownedItems.includes(input.itemId)) {
    await ledger.updateOne({ _id: id }, { $set: { status: 'rejected', reason: 'already_owned', updated_at: new Date().toISOString() } });
    return { duplicate: false, reason: 'already_owned', wallet: walletState };
  }

  const filter: AnyRecord = {
    user_id: input.userId,
    processed_transaction_ids: { $ne: id },
  };
  if (input.amount < 0) filter.balance = { $gte: Math.abs(input.amount) };
  if (input.itemId) filter.owned_items = { $ne: input.itemId };
  const update: AnyRecord = {
    $inc: { balance: input.amount },
    $addToSet: { processed_transaction_ids: id },
    $set: { updated_at: new Date().toISOString() },
  };
  if (input.itemId) update.$addToSet.owned_items = input.itemId;

  const result = await wallets.updateOne(filter, update);
  if (!result.matchedCount) {
    const current = normalizeWallet(await wallets.findOne({ user_id: input.userId }));
    if (current.processedTransactionIds.includes(id)) {
      await ledger.updateOne({ _id: id }, { $set: { status: 'applied', updated_at: new Date().toISOString() } });
      return { duplicate: true, wallet: current };
    }
    const reason = input.amount < 0 && current.balance < Math.abs(input.amount) ? 'insufficient_tickets' : 'wallet_conflict';
    await ledger.updateOne({ _id: id }, { $set: { status: 'rejected', reason, updated_at: new Date().toISOString() } });
    return { duplicate: false, reason, wallet: current };
  }

  await ledger.updateOne({ _id: id }, { $set: { status: 'applied', updated_at: new Date().toISOString() } });
  return { duplicate: false, wallet: await getWallet(input.userId) };
}

export async function equipStoreItem(userId: string, itemId: string | null, slot: StoreSlot) {
  await ensureCollections();
  const item = itemId ? STORE_CATALOG.find((candidate) => candidate.id === itemId) : null;
  if (itemId && (!item || item.slot !== slot)) return { ok: false as const, reason: 'item_unavailable' };
  const wallet = await getWallet(userId);
  if (itemId && !wallet.ownedItems.includes(itemId)) return { ok: false as const, reason: 'item_not_owned' };
  const update: AnyRecord = itemId
    ? { $set: { [`equipped.${slot}`]: itemId, updated_at: new Date().toISOString() } }
    : { $unset: { [`equipped.${slot}`]: '' }, $set: { updated_at: new Date().toISOString() } };
  await db.collection('ticket_wallets').updateOne({ user_id: userId }, update);
  return { ok: true as const, wallet: await getWallet(userId) };
}

export async function getTicketWallet(userId: string) {
  const wallet = await getWallet(userId);
  return {
    balance: wallet.balance,
    owned_items: wallet.ownedItems,
    equipped: wallet.equipped,
  };
}
