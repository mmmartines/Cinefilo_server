import { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateUser } from '../utils/supabase';
import { db } from '../utils/astra';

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
    
    // Garante as coleções
    const collections = await db.listCollections();
    if (!collections.some((col: any) => col.name === 'feed')) await db.createCollection('feed');
    if (!collections.some((col: any) => col.name === 'notifications')) await db.createCollection('notifications');

    const feedCollection = db.collection('feed');
    const usersCollection = db.collection('users');
    const notificationsCollection = db.collection('notifications');

    const userProfile = await usersCollection.findOne({ supabase_id: user.id });
    if (!userProfile) return res.status(404).json({ error: 'Perfil não encontrado' });

    if (req.method === 'GET') {
      const tab = req.query.tab as string || 'social';
      const page = Number.parseInt(req.query.page as string || '1', 10);
      const limit = 10;
      
      let query: any = {};
      
      if (tab === 'me') {
        query = { user_id: user.id };
      } else {
        const friendsIds = userProfile.friends || [];
        if (friendsIds.length > 0) {
          query = { user_id: { $in: friendsIds } };
        } else {
          // Sem amigos, retorna array vazio rapidamente
          return res.status(200).json({ success: true, data: [] });
        }
      }

      // AstraDB Data API uses options for sort and limit
      // $skip is supported for pagination, but it's expensive.
      // We will fetch up to limit * page, then slice it in memory since Data API handles small sets fast.
      let activities: any[] = [];
      try {
        const cursor = await feedCollection.find(
          query,
          { sort: { created_at: -1 }, limit: page * limit }
        );
        activities = await cursor.toArray();
      } catch (feedError) {
        if (tab !== 'me') throw feedError;
        console.error('Não foi possível ler posts; usando histórico assistido do perfil.', feedError);
      }

      if (tab === 'me') {
        const representedMovieIds = new Set(
          activities
            .filter((activity: any) => activity.movie_id != null)
            .map((activity: any) => String(activity.movie_id))
        );
        const watchedMovies = Array.isArray(userProfile.watched_movies) ? userProfile.watched_movies : [];
        const historyActivities = watchedMovies
          .filter((movie: any) => movie?.status === 'watched' && (movie.movieId ?? movie.id) != null)
          .filter((movie: any) => !representedMovieIds.has(String(movie.movieId ?? movie.id)))
          .map((movie: any) => ({
            _id: `history-${movie.movieId ?? movie.id}`,
            user_id: user.id,
            user_name: userProfile.name || 'Usuário',
            user_avatar: userProfile.avatar_url || null,
            movie_id: movie.movieId ?? movie.id,
            movie_title: movie.title || 'Filme assistido',
            movie_poster: movie.poster_path || movie.poster || null,
            action: Number(movie.rating) > 0 || movie.review ? 'rated' : 'watched',
            rating: movie.rating || null,
            review: movie.review || null,
            has_spoiler: Boolean(movie.has_spoiler),
            reactions: [],
            created_at: movie.addedAt || movie.watched_at || movie.updated_at || userProfile.created_at || new Date(0).toISOString(),
          }));
        activities = [...activities, ...historyActivities].sort(
          (a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      }

      // Emulação de skip após unir posts do feed ao histórico do perfil.
      activities = activities.slice((page - 1) * limit, page * limit);
      
      const userIds = [...new Set(activities.map((a: any) => a.user_id))];
      const latestProfiles = await usersCollection.find({ supabase_id: { $in: userIds } }).toArray();
      const avatarMap: Record<string, string> = {};
      const cosmeticsMap: Record<string, any> = {};
      latestProfiles.forEach((p: any) => {
        if (p.avatar_url) avatarMap[p.supabase_id] = p.avatar_url;
        cosmeticsMap[p.supabase_id] = p.equipped_cosmetics || {};
      });

      const updatedActivities = activities.map((act: any) => ({
        ...act,
        user_avatar: avatarMap[act.user_id] || act.user_avatar || null,
        user_cosmetics: cosmeticsMap[act.user_id] || {},
      }));

      return res.status(200).json({ success: true, data: updatedActivities });
    }

    if (req.method === 'POST') {
      const { movie, action, rating, review, has_spoiler, badge, challenge_title, challenge_xp } = req.body;
      if (!action) return res.status(400).json({ error: 'action é obrigatório' });

      const newActivity = {
        user_id: user.id,
        user_name: userProfile?.name || 'Usuário',
        user_avatar: userProfile?.avatar_url || null,
        movie_id: movie?.movieId || null,
        movie_title: movie?.title || null,
        movie_poster: movie?.poster_path || null,
        action, 
        rating: rating || null,
        review: review || null,
        has_spoiler: has_spoiler || false,
        badge: badge || null,
        challenge_title: challenge_title || null,
        challenge_xp: challenge_xp || null,
        reactions: [],
        likes: [], // deprecated, mantendo p/ compatibilidade temporária
        created_at: new Date().toISOString()
      };

      const result = await feedCollection.insertOne(newActivity);
      return res.status(200).json({ success: true, data: { _id: result.insertedId, ...newActivity } });
    }

    if (req.method === 'PUT') {
      // Reagir a um post
      const { activity_id, reaction_type } = req.body;
      if (!activity_id || !reaction_type) return res.status(400).json({ error: 'activity_id e reaction_type são obrigatórios' });

      const activity = await feedCollection.findOne({ _id: activity_id });
      if (!activity) return res.status(404).json({ error: 'Atividade não encontrada' });

      let reactions = activity.reactions || [];
      // Se era antigo (likes array), converte
      if (activity.likes && activity.likes.length > 0 && reactions.length === 0) {
        reactions = activity.likes.map((id: string) => ({ user_id: id, type: 'like', created_at: activity.created_at }));
      }

      const existingIndex = reactions.findIndex((r: any) => r.user_id === user.id);
      let isNew = false;

      if (existingIndex > -1) {
        if (reactions[existingIndex].type === reaction_type) {
           reactions.splice(existingIndex, 1);
        } else {
           reactions[existingIndex].type = reaction_type;
           reactions[existingIndex].created_at = new Date().toISOString();
        }
      } else {
         reactions.push({
           user_id: user.id,
           user_name: userProfile?.name || 'Usuário',
           user_avatar: userProfile?.avatar_url || null,
           type: reaction_type,
           created_at: new Date().toISOString()
         });
         isNew = true;
      }

      await feedCollection.updateOne({ _id: activity_id }, { $set: { reactions } });

      // Notificação
      if (isNew && activity.user_id !== user.id) {
         await notificationsCollection.insertOne({
            target_user_id: activity.user_id,
            actor_id: user.id,
            actor_name: userProfile?.name || 'Usuário',
            actor_avatar: userProfile?.avatar_url || null,
            type: 'reaction',
            reaction_type,
            activity_id: activity._id,
            activity_action: activity.action,
            movie_title: activity.movie_title || '',
            created_at: new Date().toISOString(),
            read: false
         });
         
         // Enviar Push Notification
         const targetProfile = await usersCollection.findOne({ supabase_id: activity.user_id });
         if (targetProfile && targetProfile.expo_push_token && targetProfile.notifications_enabled !== false) {
           const actionLabel = reaction_type === 'love' ? 'amei' : reaction_type === 'funny' ? 'haha' : reaction_type === 'sad' ? 'triste' : 'curtiu';
           await fetch('https://exp.host/--/api/v2/push/send', {
             method: 'POST',
             headers: {
               Accept: 'application/json',
               'Accept-encoding': 'gzip, deflate',
               'Content-Type': 'application/json',
             },
             body: JSON.stringify([{
               to: targetProfile.expo_push_token,
               sound: 'default',
               title: `Nova reação no seu post!`,
               body: `${userProfile?.name || 'Alguém'} reagiu com ${actionLabel} ao seu post de ${activity.movie_title || 'um filme'}.`,
               data: { type: 'reaction', activity_id: activity._id },
             }]),
           });
         }
      }

      return res.status(200).json({ success: true, reactions });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (error: any) {
    console.error('Erro na API /feed:', error);
    return res.status(401).json({ error: error.message || 'Erro interno' });
  }
}
