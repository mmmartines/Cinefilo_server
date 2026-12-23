import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWalletEvent,
  deriveProgressRewards,
  getAchievementIds,
  getAchievementReward,
  getLevelFromXp,
  TICKET_REWARDS,
  type WalletState,
} from '../utils/economy.ts';

const wallet = (): WalletState => ({ balance: 100, ownedItems: [], equipped: {}, processedTransactionIds: [] });

test('recompensas base ficam configuradas conforme o beta', () => {
  assert.equal(TICKET_REWARDS.firstRating, 5);
  assert.equal(TICKET_REWARDS.levelUp, 25);
  assert.equal(TICKET_REWARDS.ad, 10);
  assert.equal(TICKET_REWARDS.dailyAdLimit, 5);
});

test('nível respeita a regra atual de 100 XP por nível e nunca cai abaixo de 1', () => {
  assert.equal(getLevelFromXp(-10), 1);
  assert.equal(getLevelFromXp(99), 1);
  assert.equal(getLevelFromXp(100), 2);
  assert.equal(getLevelFromXp(350), 4);
});

test('IDs de conquistas desbloqueiam uma vez nos marcos de filmes e minutos existentes', () => {
  assert.deepEqual(getAchievementIds(1, 120), ['movies_1', 'time_120']);
  assert.ok(getAchievementIds(50, 6000).includes('movies_50'));
  assert.ok(getAchievementIds(50, 6000).includes('time_6000'));
  assert.equal(getAchievementIds(0, 0).length, 0);
});

test('raridade de conquista mapeia recompensas comum, rara e épica', () => {
  assert.equal(getAchievementReward('movies_10'), 10);
  assert.equal(getAchievementReward('movies_50'), 25);
  assert.equal(getAchievementReward('movies_500'), 50);
});

test('transação acrescenta tickets e a repetição idempotente não credita novamente', () => {
  const state = wallet();
  const entry = { id: 'rating:u1:100', userId: 'u1', amount: 5, source: 'rating_reward' as const, sourceId: '100', createdAt: '2026-01-01', status: 'applied' as const };
  assert.deepEqual(applyWalletEvent(state, entry), { ok: true, duplicate: false, balance: 105 });
  assert.deepEqual(applyWalletEvent(state, entry), { ok: true, duplicate: true, balance: 105 });
});

test('compra que excede saldo é recusada sem saldo negativo', () => {
  const state = wallet();
  const result = applyWalletEvent(state, { id: 'purchase:u1:one', userId: 'u1', amount: -120, source: 'store_purchase', sourceId: 'one', createdAt: '2026-01-01', status: 'applied' });
  assert.deepEqual(result, { ok: false, reason: 'insufficient_tickets' });
  assert.equal(state.balance, 100);
});

test('avaliação nova, nível e conquista recompensam cada origem com valor correto', () => {
  const events = deriveProgressRewards([], [{ movieId: 55, status: 'watched', rating: 4, runtime: 130 }], 0, 100);
  assert.deepEqual(events.map(({ source, sourceId, amount }) => ({ source, sourceId, amount })), [
    { source: 'rating_reward', sourceId: '55', amount: 5 },
    { source: 'level_reward', sourceId: '2', amount: 25 },
    { source: 'achievement_reward', sourceId: 'movies_1', amount: 10 },
    { source: 'achievement_reward', sourceId: 'time_120', amount: 10 },
  ]);
});

test('editar uma nota já concedida e avaliar watchlist ou valor inválido não gera ticket', () => {
  const previous = [{ movieId: 55, status: 'watched', rating: 3, runtime: 130 }];
  const next = [
    { movieId: 55, status: 'watched', rating: 5, runtime: 130 },
    { movieId: 56, status: 'watchlist', rating: 4, runtime: 100 },
    { movieId: 57, status: 'watched', rating: 6, runtime: 100 },
  ];
  const events = deriveProgressRewards(previous, next, 100, 100);
  assert.equal(events.some((event) => event.source === 'rating_reward'), false);
});
