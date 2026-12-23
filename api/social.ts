import { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateUser } from '../utils/supabase';
import { db } from '../utils/astra';
import { z } from 'zod';
import { STORE_CATALOG, type StoreSlot } from '../utils/economy';
import { applyTicketTransaction, equipStoreItem, getTicketWallet, getWalletHistory } from '../utils/ticketWallet';

const economyPurchaseSchema = z.object({
  action: z.literal('purchase'),
  item_id: z.string().min(1).max(80),
  idempotency_key: z.string().regex(/^[a-zA-Z0-9:_-]{16,128}$/),
});

const economyEquipSchema = z.object({
  action: z.literal('equip'),
  item_id: z.string().min(1).max(80).nullable(),
  slot: z.enum(['frame', 'background', 'accent', 'animation', 'title']),
});

function economyStatus(reason?: string) {
  if (reason === 'insufficient_tickets' || reason === 'already_owned' || reason === 'idempotency_conflict') return 409;
  if (reason === 'item_not_owned') return 403;
  if (reason === 'item_unavailable') return 404;
  return 400;
}

const createClubSchema = z.object({
  name: z.string().min(3).max(50),
  description: z.string().optional()
});

const joinClubSchema = z.object({
  joinCode: z.string().length(6)
});


async function sendPushNotification(expoPushToken: string, title: string, body: string) {
  if (!expoPushToken) return;
  try {
    await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: expoPushToken,
        sound: 'default',
        title: title,
        body: body,
      }),
    });
  } catch (err) {
    console.error('Erro ao enviar push notification:', err);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  try {
    const user = await authenticateUser(req);
    const { route } = req.query; // ?route=clubs ou ?route=swipes

    if (route === 'economy') {
      if (req.method === 'GET') {
        const [wallet, history] = await Promise.all([getTicketWallet(user.id), getWalletHistory(user.id)]);
        return res.status(200).json({ success: true, data: { ...wallet, history, catalog: STORE_CATALOG, ads: { enabled: false, reason: 'provider_not_configured' } } });
      }
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
      if (req.body?.action === 'purchase') {
        const parsed = economyPurchaseSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: 'Dados de compra inválidos.' });
        const item = STORE_CATALOG.find((candidate) => candidate.id === parsed.data.item_id);
        if (!item) return res.status(404).json({ error: 'Item indisponível.' });
        const result = await applyTicketTransaction({ userId: user.id, source: 'store_purchase', sourceId: parsed.data.idempotency_key, amount: -item.price, itemId: item.id, metadata: { item_id: item.id } });
        if ('reason' in result && result.reason) return res.status(economyStatus(result.reason)).json({ error: result.reason, data: result.wallet });
        return res.status(200).json({ success: true, duplicate: result.duplicate, data: result.wallet });
      }
      if (req.body?.action === 'equip') {
        const parsed = economyEquipSchema.safeParse(req.body);
        if (!parsed.success) return res.status(400).json({ error: 'Dados de personalização inválidos.' });
        const result = await equipStoreItem(user.id, parsed.data.item_id, parsed.data.slot as StoreSlot);
        if (!result.ok) return res.status(economyStatus(result.reason)).json({ error: result.reason });
        await db.collection('users').updateOne(
          { supabase_id: user.id },
          { $set: { equipped_cosmetics: result.wallet.equipped, updated_at: new Date().toISOString() } },
        );
        return res.status(200).json({ success: true, data: result.wallet });
      }
      return res.status(400).json({ error: 'Ação de economia inválida.' });
    }

    // =====================================
    // ROTA: SWIPES (MATCH DE FILMES)
    // =====================================
    if (route === 'swipes') {
      const collections = await db.listCollections();
      if (!collections.some((col: any) => col.name === 'movie_swipes')) {
        await db.createCollection('movie_swipes');
      }

      const swipesCollection = db.collection('movie_swipes');

      if (req.method === 'POST') {
        const { friendId, movieId, action } = req.body;
        
        if (!friendId || !movieId || !action) {
          return res.status(400).json({ error: 'friendId, movieId e action são obrigatórios.' });
        }

        const existingSwipe = await swipesCollection.findOne({
          user_id: user.id,
          friend_id: friendId,
          movie_id: movieId
        });

        if (existingSwipe) {
          await swipesCollection.updateOne(
            { _id: existingSwipe._id },
            { $set: { action, updated_at: new Date().toISOString() } }
          );
        } else {
          await swipesCollection.insertOne({
            user_id: user.id,
            friend_id: friendId,
            movie_id: movieId,
            action: action,
            created_at: new Date().toISOString()
          });
        }

        let isMatch = false;

        if (action === 'liked') {
          const friendMatch = await swipesCollection.findOne({
            user_id: friendId,
            friend_id: user.id,
            movie_id: movieId,
            action: 'liked'
          });

          if (friendMatch) {
            isMatch = true;
            // Busca o amigo para enviar push
            const usersCollection = db.collection('users');
            const friendProfile = await usersCollection.findOne({ supabase_id: friendId });
            if (friendProfile && friendProfile.expo_push_token && friendProfile.notifications_enabled !== false) {
              await sendPushNotification(
                friendProfile.expo_push_token,
                '🎬 Novo Match!',
                'Alguém curtiu o mesmo filme que você. Hora de combinar a pipoca!'
              );
            }
          }
        }

        return res.status(200).json({ success: true, isMatch });
      }

      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    // =====================================
    // ROTA: CLUBS (GRUPOS PRIVADOS)
    // =====================================
    if (route === 'clubs') {
      const collections = await db.listCollections();
      if (!collections.some((col: any) => col.name === 'clubs')) {
        await db.createCollection('clubs');
      }

      const clubsCollection = db.collection('clubs');

      if (req.method === 'GET') {
        const cursor = await clubsCollection.find({ members: user.id });
        const myClubs = await cursor.toArray();
        return res.status(200).json({ success: true, data: myClubs });
      }

      if (req.method === 'POST') {
        const { action } = req.query;

        if (action === 'join') {
          try {
            const { joinCode } = joinClubSchema.parse(req.body);
            const club = await clubsCollection.findOne({ joinCode: joinCode.toUpperCase() });
            
            if (!club) return res.status(404).json({ error: 'Clube não encontrado ou código inválido.' });
            
            if (club.members.includes(user.id)) {
              return res.status(400).json({ error: 'Você já está neste clube.' });
            }

            club.members.push(user.id);
            await clubsCollection.updateOne({ _id: club._id }, { $set: { members: club.members } });
            
            
            // Envia push para o dono do clube
            const usersCollection = db.collection('users');
            const ownerProfile = await usersCollection.findOne({ supabase_id: club.owner_id });
            const myProfile = await usersCollection.findOne({ supabase_id: user.id });
            if (ownerProfile && ownerProfile.expo_push_token && ownerProfile.notifications_enabled !== false && club.owner_id !== user.id) {
              const memberName = myProfile?.name || 'Um amigo';
              await sendPushNotification(
                ownerProfile.expo_push_token,
                '🍿 Novo membro no Clube',
                `${memberName} entrou no seu clube: ${club.name}!`
              );
            }
            
            return res.status(200).json({ success: true, message: 'Bem-vindo ao clube!', data: club });
          } catch (validationError: any) {
            return res.status(400).json({ error: 'Código inválido', details: validationError.errors });
          }
        } 
        else {
          try {
            const { name, description } = createClubSchema.parse(req.body);
            
            const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
            let joinCode = '';
            for (let i = 0; i < 6; i++) {
              joinCode += characters.charAt(Math.floor(Math.random() * characters.length));
            }

            const newClub = {
              name,
              description: description || '',
              owner_id: user.id,
              members: [user.id],
              movie_of_the_week: null,
              joinCode,
              created_at: new Date().toISOString()
            };

            const result = await clubsCollection.insertOne(newClub);
            return res.status(200).json({ success: true, message: 'Clube criado com sucesso!', data: { _id: result.insertedId, ...newClub } });
          } catch (validationError: any) {
            return res.status(400).json({ error: 'Dados inválidos', details: validationError.errors });
          }
        }
      }
      return res.status(405).json({ error: 'Method Not Allowed' });
    }

    return res.status(400).json({ error: 'Rota não especificada. Use ?route=swipes, ?route=clubs ou ?route=economy' });

  } catch (error: any) {
    console.error('Erro na API /social:', error);
    const authErrors = new Set(['Cabeçalho Authorization ausente', 'Token inválido ou expirado']);
    const isAuthError = authErrors.has(error?.message);
    return res.status(isAuthError ? 401 : 500).json({
      error: isAuthError ? error.message : 'Não foi possível concluir a operação. Tente novamente mais tarde.',
    });
  }
}
