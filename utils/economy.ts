export type TicketSource = 'rating_reward' | 'level_reward' | 'achievement_reward' | 'ad_reward' | 'store_purchase' | 'admin_adjustment';
export type StoreSlot = 'frame' | 'background' | 'accent' | 'animation' | 'title';

export interface StoreItem {
  id: string;
  name: string;
  description: string;
  slot: StoreSlot;
  rarity: 'common' | 'uncommon' | 'rare' | 'epic';
  price: number;
  preview: { color: string; secondaryColor: string; effect?: 'glow' | 'film' | 'sparkle' };
}

export const TICKET_REWARDS = {
  firstRating: 5,
  levelUp: 25,
  achievement: { common: 10, rare: 25, epic: 50 },
  ad: 10,
  dailyAdLimit: 5,
} as const;

export const STORE_CATALOG: StoreItem[] = [
  { id: 'frame_filmstrip', name: 'Película Clássica', description: 'Moldura inspirada em uma tira de filme.', slot: 'frame', rarity: 'common', price: 50, preview: { color: '#e7b84b', secondaryColor: '#251c12', effect: 'film' } },
  { id: 'frame_neon', name: 'Letreiro Neon', description: 'Uma moldura com brilho de estreia.', slot: 'frame', rarity: 'rare', price: 180, preview: { color: '#ff4b8b', secondaryColor: '#421545', effect: 'glow' } },
  { id: 'frame_redcarpet', name: 'Tapete Vermelho', description: 'Borda de gala para seu perfil.', slot: 'frame', rarity: 'uncommon', price: 100, preview: { color: '#e50920', secondaryColor: '#421218' } },
  { id: 'background_theater', name: 'Sala de Cinema', description: 'Cortinas e luzes de uma sala clássica.', slot: 'background', rarity: 'common', price: 60, preview: { color: '#43151c', secondaryColor: '#120d12' } },
  { id: 'background_stars', name: 'Noite Estrelada', description: 'Um fundo cósmico para o cinéfilo.', slot: 'background', rarity: 'uncommon', price: 100, preview: { color: '#234c83', secondaryColor: '#11192f', effect: 'sparkle' } },
  { id: 'background_vhs', name: 'Locadora VHS', description: 'Visual nostálgico de fita e locadora.', slot: 'background', rarity: 'rare', price: 180, preview: { color: '#38bb91', secondaryColor: '#172b2e', effect: 'film' } },
  { id: 'accent_gold', name: 'Dourado de Festival', description: 'Acentos dourados com contraste legível.', slot: 'accent', rarity: 'uncommon', price: 90, preview: { color: '#f5cb5c', secondaryColor: '#342812' } },
  { id: 'accent_cyan', name: 'Neon Sci-fi', description: 'Acentos ciano de ficção científica.', slot: 'accent', rarity: 'uncommon', price: 90, preview: { color: '#3ed9ed', secondaryColor: '#102d37' } },
  { id: 'animation_projector', name: 'Feixe de Projetor', description: 'Brilho sutil ao abrir o perfil.', slot: 'animation', rarity: 'rare', price: 200, preview: { color: '#f5d78e', secondaryColor: '#352718', effect: 'glow' } },
  { id: 'animation_popcorn', name: 'Estreia com Pipoca', description: 'Pipocas discretas na entrada do perfil.', slot: 'animation', rarity: 'epic', price: 320, preview: { color: '#ffb84d', secondaryColor: '#63300b', effect: 'sparkle' } },
  { id: 'title_classic', name: 'Colecionador de Clássicos', description: 'Título para quem celebra a história do cinema.', slot: 'title', rarity: 'common', price: 50, preview: { color: '#d8d0c2', secondaryColor: '#27231e' } },
  { id: 'title_marathon', name: 'Mestre da Maratona', description: 'Título de perfil para sessões épicas.', slot: 'title', rarity: 'rare', price: 160, preview: { color: '#ffd166', secondaryColor: '#423010' } },
];

export interface WalletState {
  balance: number;
  ownedItems: string[];
  equipped: Partial<Record<StoreSlot, string>>;
  processedTransactionIds: string[];
}

export interface TicketLedgerEntry {
  id: string;
  userId: string;
  amount: number;
  source: TicketSource;
  sourceId: string;
  createdAt: string;
  status: 'pending' | 'applied' | 'rejected';
}

export interface ProgressMovie {
  movieId?: string | number;
  id?: string | number;
  status?: string;
  rating?: number;
  runtime?: number;
}

export interface TicketRewardEvent {
  source: 'rating_reward' | 'level_reward' | 'achievement_reward';
  sourceId: string;
  amount: number;
}

export function getAchievementRarity(achievementId: string): 'common' | 'rare' | 'epic' {
  const threshold = Number(achievementId.split('_').at(-1));
  if (achievementId.startsWith('movies_')) return threshold >= 200 ? 'epic' : threshold >= 50 ? 'rare' : 'common';
  if (achievementId.startsWith('time_')) return threshold >= 30000 ? 'epic' : threshold >= 6000 ? 'rare' : 'common';
  return 'common';
}

export function getAchievementReward(achievementId: string): number {
  return TICKET_REWARDS.achievement[getAchievementRarity(achievementId)];
}

export function getLevelFromXp(xp: number): number {
  return Math.max(1, Math.floor(Math.max(0, xp) / 100) + 1);
}

export function getAchievementIds(totalMovies: number, totalMinutes: number): string[] {
  const movieMilestones = [1, 5, 10, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1000];
  const minuteMilestones = [120, 300, 600, 1440, 3000, 6000, 9000, 12000, 18000, 24000, 30000, 42000, 60000, 90000, 120000];
  return [
    ...movieMilestones.filter((threshold) => totalMovies >= threshold).map((threshold) => `movies_${threshold}`),
    ...minuteMilestones.filter((threshold) => totalMinutes >= threshold).map((threshold) => `time_${threshold}`),
  ];
}

export function deriveProgressRewards(previousMovies: ProgressMovie[], nextMovies: ProgressMovie[], previousXp: number, nextXp: number): TicketRewardEvent[] {
  const events: TicketRewardEvent[] = [];
  const previousById = new Map(previousMovies.map((movie) => [String(movie.movieId ?? movie.id ?? ''), movie]));
  for (const movie of nextMovies) {
    const movieId = String(movie.movieId ?? movie.id ?? '');
    const rating = Number(movie.rating);
    if (!movieId || movie.status !== 'watched' || !Number.isFinite(rating) || rating < 1 || rating > 5) continue;
    const previous = previousById.get(movieId);
    if (previous?.status === 'watched' && Number(previous.rating) >= 1) continue;
    events.push({ source: 'rating_reward', sourceId: movieId, amount: TICKET_REWARDS.firstRating });
  }

  const previousLevel = getLevelFromXp(previousXp);
  const nextLevel = getLevelFromXp(nextXp);
  for (let level = previousLevel + 1; level <= nextLevel; level += 1) {
    events.push({ source: 'level_reward', sourceId: String(level), amount: TICKET_REWARDS.levelUp });
  }

  const progress = (movies: ProgressMovie[]) => {
    const watched = movies.filter((movie) => movie.status === 'watched');
    return { count: watched.length, minutes: watched.reduce((sum, movie) => sum + Math.max(0, Number(movie.runtime) || 0), 0) };
  };
  const oldProgress = progress(previousMovies);
  const newProgress = progress(nextMovies);
  const previousAchievements = new Set(getAchievementIds(oldProgress.count, oldProgress.minutes));
  for (const achievementId of getAchievementIds(newProgress.count, newProgress.minutes)) {
    if (!previousAchievements.has(achievementId)) {
      events.push({ source: 'achievement_reward', sourceId: achievementId, amount: getAchievementReward(achievementId) });
    }
  }
  return events;
}

export function createTransactionId(userId: string, source: TicketSource, sourceId: string): string {
  return `${source}:${userId}:${sourceId}`;
}

export type WalletEventResult = { ok: true; duplicate: boolean; balance: number } | { ok: false; reason: 'insufficient_tickets' };

export function applyWalletEvent(wallet: WalletState, entry: TicketLedgerEntry): WalletEventResult {
  if (wallet.processedTransactionIds.includes(entry.id)) return { ok: true, duplicate: true, balance: wallet.balance };
  if (wallet.balance + entry.amount < 0) return { ok: false, reason: 'insufficient_tickets' };
  wallet.balance += entry.amount;
  wallet.processedTransactionIds.push(entry.id);
  return { ok: true, duplicate: false, balance: wallet.balance };
}
