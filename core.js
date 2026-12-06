'use strict';
/**
 * Логика сервера SENS: та же модель данных, что у mock-backend.js в лаунчере, но без ботов
 * и с настоящей защитой паролей. Все данные лежат в одном объекте db в памяти, хранилище
 * (MongoDB или JSON-файл, см. store.js) сохраняет его после каждого изменения.
 *
 * Онлайн-статус (presence, lastSeen) живёт только в памяти и в базу не пишется.
 */
const crypto = require('crypto');

const DAILY_BASE = 50;
const DAILY_STREAK_STEP = 10;
const LAUNCH_REWARD = 10;
const REGISTER_BONUS = 100;
const ONLINE_TTL = 45_000;
const CHAT_CAP = { global: 300, dm: 500 };

const clone = (o) => JSON.parse(JSON.stringify(o));
const nowIso = () => new Date().toISOString();
const uid = (prefix = '') => prefix + crypto.randomBytes(9).toString('base64url');
const today = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toLocaleDateString('sv-SE'); // YYYY-MM-DD в зоне process.env.TZ
};
const cmpVer = (a, b) => {
  const pa = String(a || '0').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
};
const fail = (message, status = 400) => {
  const e = new Error(message);
  e.status = status;
  throw e;
};
const convId = (a, b) => (a < b ? `${a}__${b}` : `${b}__${a}`);

// ------------------------------------------------------------------ пароли (scrypt + соль)
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(password), salt, 64);
  const ref = Buffer.from(hash, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}

function emptyDb(seed) {
  return {
    users: [],
    games: clone(seed.games || []),
    rewards: clone(seed.rewards || []),
    announcements: clone(seed.announcements || []),
    sessions: {},
    chats: {
      global: [{ id: uid('m_'), conv: 'global', from: 'system', fromName: 'SENS', text: 'Добро пожаловать в общий чат SENS! Будьте вежливы 💙', type: 'system', ts: nowIso() }],
    },
    reads: {},
    stats: { launches: {}, playtime: {}, redeemed: 0 },
  };
}

/**
 * @param db       загруженная база (или null — тогда создаётся из seed)
 * @param opts     { seed, admins: [{username,password}], onChange() }
 */
function createCore(db, { seed, admins = [], onChange = () => {} }) {
  db = db || emptyDb(seed);
  for (const k of ['users', 'games', 'rewards', 'announcements']) db[k] = db[k] || [];
  for (const k of ['sessions', 'chats', 'reads']) db[k] = db[k] || {};
  db.stats = db.stats || { launches: {}, playtime: {}, redeemed: 0 };
  db.chats.global = db.chats.global || [];
  db.launcher = db.launcher || null;

  const live = new Map(); // userId -> { presence, lastSeen }
  const save = () => onChange();
  const userById = (id) => db.users.find((u) => u.id === id);
  const userByName = (name) => db.users.find((u) => u.username.toLowerCase() === String(name || '').trim().toLowerCase());
  const gameTitle = (id) => db.games.find((g) => g.id === id)?.title || id;
  const ownerNames = new Set(admins.map((a) => a.username.toLowerCase()));
  const isOwner = (u) => ownerNames.has(u.username.toLowerCase());

  function mkUser(u) {
    return {
      role: 'user', points: 0, streak: 0, lastDaily: null, launches: {}, inventory: [], history: [],
      friends: [], requestsIn: [], requestsOut: [], playtime: {}, banned: false, bio: '', createdAt: nowIso(),
      avatar: null, banner: null, about: '', accent: null, favoriteGame: null,
      ...u,
    };
  }

  /** Картинка профиля: только http(s)-ссылка (обычно /api/files/… этого же сервера). */
  const cleanImageUrl = (v) => {
    if (v === null || v === '') return null;
    const s = String(v).trim().slice(0, 500);
    if (!/^https?:\/\/[^\s]+$/i.test(s)) fail('Некорректная ссылка на картинку');
    return s;
  };

  // Аккаунты владельцев из переменной ADMIN_USERS: создаются при первом запуске, роль admin закрепляется.
  for (const a of admins) {
    let u = userByName(a.username);
    if (!u) {
      u = mkUser({ id: uid('u_'), username: a.username, passwordHash: hashPassword(a.password), role: 'admin', bio: 'Команда SENS Studio' });
      db.users.push(u);
      console.log(`[sens] создан админ-аккаунт ${a.username}`);
    }
    u.role = 'admin';
    u.banned = false;
  }
  save();

  // ------------------------------------------------------------------ presence
  const touch = (u) => {
    const l = live.get(u.id) || { presence: { status: 'online', since: nowIso() } };
    l.lastSeen = Date.now();
    live.set(u.id, l);
    return l;
  };
  function presenceOf(u) {
    const l = live.get(u.id);
    if (!l || Date.now() - l.lastSeen > ONLINE_TTL) return { status: 'offline' };
    return l.presence || { status: 'online' };
  }
  const lastSeenIso = (u) => {
    const l = live.get(u.id);
    return l ? new Date(l.lastSeen).toISOString() : u.lastSeenAt || null;
  };

  const publicUser = (u) => ({
    id: u.id, username: u.username, role: u.role, points: u.points, streak: u.streak || 0,
    lastDaily: u.lastDaily, avatar: u.avatar || null, bio: u.bio || '', createdAt: u.createdAt,
    banner: u.banner || null, about: u.about || '', accent: u.accent || null, favoriteGame: u.favoriteGame || null,
  });
  function userCard(u) {
    const p = presenceOf(u);
    return {
      id: u.id, username: u.username, bio: u.bio || '', bot: false, role: u.role, avatar: u.avatar || null,
      presence: { ...p, gameTitle: p.gameId ? gameTitle(p.gameId) : null },
      lastSeen: lastSeenIso(u),
    };
  }

  function auth(token, role) {
    const id = token && db.sessions[token];
    const u = id && userById(id);
    if (!u) fail('Сессия истекла, войдите снова', 401);
    if (u.banned) fail('Аккаунт заблокирован администратором', 403);
    if (role && u.role !== role) fail('Недостаточно прав', 403);
    return u;
  }
  const optionalUser = (token) => {
    const id = token && db.sessions[token];
    return id ? userById(id) : null;
  };

  function addPoints(u, amount, reason) {
    u.points += amount;
    u.history.unshift({ ts: nowIso(), amount, reason });
    u.history = u.history.slice(0, 80);
  }

  function newSession(u) {
    const token = uid('sens_') + uid();
    db.sessions[token] = u.id;
    touch(u).presence = { status: 'online', since: nowIso() };
    save();
    return { token, user: publicUser(u) };
  }

  function makeFriends(a, b) {
    a.requestsIn = a.requestsIn.filter((x) => x !== b.id);
    a.requestsOut = a.requestsOut.filter((x) => x !== b.id);
    b.requestsIn = b.requestsIn.filter((x) => x !== a.id);
    b.requestsOut = b.requestsOut.filter((x) => x !== a.id);
    if (!a.friends.includes(b.id)) a.friends.push(b.id);
    if (!b.friends.includes(a.id)) b.friends.push(a.id);
  }

  function pushMessage(conv, from, text, extra = {}) {
    const fromUser = userById(from);
    const m = { id: uid('m_'), conv, from, fromName: fromUser?.username || 'SENS', text, type: 'text', ts: nowIso(), ...extra };
    const list = (db.chats[conv] = db.chats[conv] || []);
    list.push(m);
    const cap = conv === 'global' ? CHAT_CAP.global : CHAT_CAP.dm;
    if (list.length > cap) db.chats[conv] = list.slice(-cap);
    return m;
  }

  function canAccessConv(u, conv) {
    if (conv === 'global') return true;
    const [a, b] = String(conv).split('__');
    if (a !== u.id && b !== u.id) return false;
    return u.friends.includes(a === u.id ? b : a);
  }

  function unreadFor(u) {
    const reads = (db.reads[u.id] = db.reads[u.id] || {});
    if (!reads.global) {
      reads.global = nowIso(); // новичку не показываем всю историю общего чата как непрочитанную
      save();
    }
    const unread = {};
    const last = {};
    for (const c of ['global', ...u.friends.map((f) => convId(u.id, f))]) {
      const list = db.chats[c] || [];
      const since = reads[c] || '';
      const n = list.filter((m) => m.from !== u.id && m.ts > since).length;
      if (n) unread[c] = n;
      const lm = list[list.length - 1];
      if (lm) last[c] = { text: lm.type === 'invite' ? `Приглашение в ${gameTitle(lm.gameId)}` : lm.text, ts: lm.ts, from: lm.from, fromName: lm.fromName };
    }
    return { unread, last };
  }

  function normalizeGame(g, existing = {}) {
    const out = { ...existing, ...g };
    out.tags = Array.isArray(out.tags) ? out.tags : String(out.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
    out.screenshots = Array.isArray(out.screenshots) ? out.screenshots.filter(Boolean) : [];
    out.patchnotes = Array.isArray(out.patchnotes) ? out.patchnotes : [];
    out.size_mb = Number(out.size_mb) || 0;
    out.hidden = !!out.hidden;
    out.featured = !!out.featured;
    if (!['web', 'godot'].includes(out.type)) fail('Тип игры должен быть web или godot');
    if (!out.title) fail('Укажите название');
    if (!out.version) fail('Укажите версию');
    if (out.type === 'web' && !out.web_url) fail('Для веб-игры нужен URL');
    if (out.type === 'godot' && !out.download_url) fail('Для godot-игры нужен download_url');
    return out;
  }

  // ================================================================== API
  return {
    // ---------- auth
    login(username, password) {
      const u = userByName(username);
      if (!u || !verifyPassword(password, u.passwordHash)) fail('Неверный логин или пароль', 401);
      if (u.banned) fail('Аккаунт заблокирован администратором', 403);
      return newSession(u);
    },

    register(username, password) {
      username = String(username || '').trim();
      if (!/^[a-zA-Z0-9_.-]{3,20}$/.test(username)) fail('Ник: 3–20 символов, латиница, цифры, _ . -');
      if (String(password || '').length < 6) fail('Пароль минимум 6 символов');
      if (userByName(username)) fail('Такой ник уже занят', 409);
      const u = mkUser({ id: uid('u_'), username, passwordHash: hashPassword(password) });
      addPoints(u, REGISTER_BONUS, 'Приветственный бонус');
      db.users.push(u);
      return newSession(u);
    },

    me(token) {
      const u = auth(token);
      touch(u);
      return { user: publicUser(u) };
    },

    logout(token) {
      const u = optionalUser(token);
      if (u) {
        live.delete(u.id);
        u.lastSeenAt = nowIso();
      }
      delete db.sessions[token];
      save();
      return {};
    },

    changePassword(token, { oldPassword, newPassword }) {
      const u = auth(token);
      if (!verifyPassword(oldPassword, u.passwordHash)) fail('Старый пароль неверный', 403);
      if (String(newPassword || '').length < 6) fail('Пароль минимум 6 символов');
      u.passwordHash = hashPassword(newPassword);
      // выкидываем остальные сессии этого аккаунта
      for (const [t, id] of Object.entries(db.sessions)) if (id === u.id && t !== token) delete db.sessions[t];
      save();
      return {};
    },

    /** Частичное обновление профиля: передаются только меняемые поля. Возвращает и прежние картинки — для очистки. */
    updateProfile(token, patch = {}) {
      const u = auth(token);
      const old = { avatar: u.avatar, banner: u.banner };
      if ('bio' in patch) u.bio = String(patch.bio || '').slice(0, 80);
      if ('about' in patch) u.about = String(patch.about || '').slice(0, 600);
      if ('avatar' in patch) u.avatar = cleanImageUrl(patch.avatar);
      if ('banner' in patch) u.banner = cleanImageUrl(patch.banner);
      if ('accent' in patch) u.accent = /^#[0-9a-f]{6}$/i.test(patch.accent || '') ? patch.accent : null;
      if ('favoriteGame' in patch) u.favoriteGame = db.games.some((g) => g.id === patch.favoriteGame) ? patch.favoriteGame : null;
      save();
      return { user: publicUser(u), replaced: [old.avatar !== u.avatar && old.avatar, old.banner !== u.banner && old.banner].filter(Boolean) };
    },

    /** Публичный профиль любого игрока — то, что видят другие. */
    getProfile(token, userId) {
      const me = auth(token);
      const u = userById(userId);
      if (!u || (u.banned && me.role !== 'admin')) fail('Игрок не найден', 404);
      const playtime = Object.entries(u.playtime || {})
        .filter(([id, sec]) => sec > 0 && db.games.some((g) => g.id === id))
        .sort((a, b) => b[1] - a[1]);
      return {
        profile: {
          ...userCard(u),
          banner: u.banner || null, about: u.about || '', accent: u.accent || null, favoriteGame: u.favoriteGame || null,
          points: u.points, streak: u.streak || 0, createdAt: u.createdAt, banned: !!u.banned,
          playtime: Object.fromEntries(playtime),
          playtimeTotal: playtime.reduce((a, [, s]) => a + s, 0),
          friendsCount: u.friends.length,
          friends: u.friends.map(userById).filter(Boolean).slice(0, 12).map(userCard),
          relation: u.id === me.id ? 'self' : me.friends.includes(u.id) ? 'friend' : me.requestsOut.includes(u.id) ? 'out' : me.requestsIn.includes(u.id) ? 'in' : 'none',
        },
      };
    },

    // ---------- обновление лаунчера
    getLauncherUpdate() {
      return { update: db.launcher || null };
    },

    adminSetLauncherUpdate(token, { version, url, notes, mandatory } = {}) {
      auth(token, 'admin');
      if (!version && !url) {
        db.launcher = null; // отменить обновление
        save();
        return { update: null };
      }
      if (!/^\d+\.\d+\.\d+$/.test(String(version || ''))) fail('Версия в формате 1.2.3');
      if (!/^https:\/\/[^\s]+\.exe(\?[^\s]*)?$/i.test(String(url || ''))) fail('Нужна https-ссылка на установщик .exe');
      db.launcher = { version, url: String(url).trim(), notes: String(notes || '').trim().slice(0, 1000), mandatory: !!mandatory, ts: nowIso() };
      save();
      return { update: db.launcher };
    },

    // ---------- catalog
    getGames(token) {
      const isAdmin = optionalUser(token)?.role === 'admin';
      return { games: clone(db.games.filter((g) => isAdmin || !g.hidden)) };
    },

    getAnnouncements() {
      return { announcements: clone(db.announcements.filter((a) => a.active).sort((a, b) => (a.ts < b.ts ? 1 : -1))) };
    },

    // ---------- bonuses & stats
    claimDaily(token) {
      const u = auth(token);
      const t = today();
      if (u.lastDaily === t) return { granted: false, amount: 0, user: publicUser(u) };
      u.streak = u.lastDaily === today(-1) ? (u.streak || 0) + 1 : 1;
      const amount = DAILY_BASE + Math.min(u.streak - 1, 6) * DAILY_STREAK_STEP;
      u.lastDaily = t;
      addPoints(u, amount, `Ежедневный вход · серия ${u.streak} дн.`);
      save();
      return { granted: true, amount, streak: u.streak, user: publicUser(u) };
    },

    reportLaunch(token, gameId) {
      const u = auth(token);
      const g = db.games.find((x) => x.id === gameId);
      if (!g) fail('Игра не найдена', 404);
      db.stats.launches[gameId] = (db.stats.launches[gameId] || 0) + 1;
      u.launches = u.launches || {};
      if (u.launches[gameId] === today()) {
        save();
        return { granted: false, amount: 0, user: publicUser(u) };
      }
      u.launches[gameId] = today();
      addPoints(u, LAUNCH_REWARD, `Запуск ${g.title}`);
      save();
      return { granted: true, amount: LAUNCH_REWARD, user: publicUser(u) };
    },

    reportPlaytime(token, gameId, seconds) {
      const u = auth(token);
      if (!db.games.some((g) => g.id === gameId)) fail('Игра не найдена', 404);
      const s = Math.max(0, Math.min(86400, Math.round(Number(seconds) || 0)));
      if (!s) return {};
      u.playtime[gameId] = (u.playtime[gameId] || 0) + s;
      db.stats.playtime[gameId] = (db.stats.playtime[gameId] || 0) + s;
      save();
      return { playtime: u.playtime[gameId] };
    },

    getRewards(token) {
      const isAdmin = optionalUser(token)?.role === 'admin';
      return { rewards: clone(db.rewards.filter((r) => isAdmin || r.active !== false)) };
    },

    redeem(token, rewardId) {
      const u = auth(token);
      const r = db.rewards.find((x) => x.id === rewardId && x.active !== false);
      if (!r) fail('Награда не найдена', 404);
      if (u.points < r.cost) fail('Недостаточно SENS Points');
      const part = () => crypto.randomBytes(3).toString('hex').slice(0, 4).toUpperCase();
      const item = { id: uid('inv_'), rewardId: r.id, title: r.title, gameId: r.gameId, code: `${r.codePrefix || 'SENS'}-${part()}-${part()}`, ts: nowIso() };
      addPoints(u, -r.cost, `Обмен: ${r.title}`);
      u.inventory.unshift(item);
      db.stats.redeemed += 1;
      save();
      return { item, user: publicUser(u) };
    },

    getProfileData(token) {
      const u = auth(token);
      return { inventory: clone(u.inventory || []), history: clone(u.history || []), playtime: clone(u.playtime || {}) };
    },

    // ---------- social
    setPresence(token, { status, gameId }) {
      const u = auth(token);
      const ingame = status === 'ingame' && db.games.some((g) => g.id === gameId);
      touch(u).presence = { status: ingame ? 'ingame' : 'online', gameId: ingame ? gameId : null, since: nowIso() };
      return {};
    },

    poll(token) {
      const u = auth(token);
      touch(u);
      const { unread, last } = unreadFor(u);
      return {
        user: publicUser(u),
        friends: u.friends.map(userById).filter(Boolean).map(userCard),
        requestsIn: u.requestsIn.map(userById).filter(Boolean).map(userCard),
        requestsOut: u.requestsOut.map(userById).filter(Boolean).map(userCard),
        unread,
        last,
      };
    },

    searchUsers(token, q) {
      const u = auth(token);
      q = String(q || '').trim().toLowerCase();
      return {
        users: db.users
          .filter((x) => x.id !== u.id && !x.banned && (!q || x.username.toLowerCase().includes(q)))
          .sort((a, b) => (presenceOf(b).status !== 'offline') - (presenceOf(a).status !== 'offline'))
          .slice(0, 25)
          .map((x) => ({
            ...userCard(x),
            relation: u.friends.includes(x.id) ? 'friend' : u.requestsOut.includes(x.id) ? 'out' : u.requestsIn.includes(x.id) ? 'in' : 'none',
          })),
      };
    },

    sendFriendRequest(token, userId) {
      const u = auth(token);
      const t = userById(userId);
      if (!t || t.id === u.id || t.banned) fail('Пользователь не найден', 404);
      if (u.friends.includes(t.id)) fail('Уже в друзьях');
      if (u.requestsIn.includes(t.id)) {
        makeFriends(u, t);
        save();
        return { status: 'friends' };
      }
      if (u.requestsOut.length >= 100) fail('Слишком много исходящих заявок');
      if (!u.requestsOut.includes(t.id)) {
        u.requestsOut.push(t.id);
        t.requestsIn.push(u.id);
      }
      save();
      return { status: 'sent' };
    },

    acceptFriend(token, userId) {
      const u = auth(token);
      const t = userById(userId);
      if (!t || !u.requestsIn.includes(t.id)) fail('Заявка не найдена', 404);
      makeFriends(u, t);
      save();
      return {};
    },

    declineFriend(token, userId) {
      const u = auth(token);
      const t = userById(userId);
      u.requestsIn = u.requestsIn.filter((x) => x !== userId);
      u.requestsOut = u.requestsOut.filter((x) => x !== userId);
      if (t) {
        t.requestsOut = t.requestsOut.filter((x) => x !== u.id);
        t.requestsIn = t.requestsIn.filter((x) => x !== u.id);
      }
      save();
      return {};
    },

    removeFriend(token, userId) {
      const u = auth(token);
      const t = userById(userId);
      u.friends = u.friends.filter((x) => x !== userId);
      if (t) t.friends = t.friends.filter((x) => x !== u.id);
      save();
      return {};
    },

    // ---------- chat
    getMessages(token, conv, after) {
      const u = auth(token);
      if (!canAccessConv(u, conv)) fail('Нет доступа к чату', 403);
      (db.reads[u.id] = db.reads[u.id] || {})[conv] = nowIso();
      save();
      const list = db.chats[conv] || [];
      const picked = after ? list.filter((m) => m.ts > after) : list.slice(-80);
      return { messages: picked.map((m) => ({ ...m, fromAvatar: userById(m.from)?.avatar || null })) };
    },

    sendMessage(token, conv, { text, type = 'text', gameId = null } = {}) {
      const u = auth(token);
      if (!canAccessConv(u, conv)) fail('Можно писать только друзьям', 403);
      text = String(text || '').trim().slice(0, 500);
      if (type === 'invite') {
        if (!db.games.some((g) => g.id === gameId)) fail('Игра не найдена');
        text = text || `Приглашение в ${gameTitle(gameId)}`;
      } else if (!text) fail('Пустое сообщение');
      const m = pushMessage(conv, u.id, text, type === 'invite' ? { type, gameId } : {});
      (db.reads[u.id] = db.reads[u.id] || {})[conv] = m.ts;
      save();
      return { message: clone(m) };
    },

    // ================================================================ admin
    adminCreateGame(token, game) {
      auth(token, 'admin');
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(game.id || '')) fail('id: латиница в нижнем регистре, цифры, - и _');
      if (db.games.some((g) => g.id === game.id)) fail('Игра с таким id уже есть', 409);
      const g = normalizeGame({ developer: 'SENS Studio', releaseDate: today(), accent: '#19f0d8', ...game });
      if (!g.patchnotes.length) g.patchnotes = [{ version: g.version, date: today(), notes: ['Первый релиз в SENS Launcher'] }];
      db.games.push(g);
      save();
      return { game: clone(g) };
    },

    adminUpdateGame(token, id, patch) {
      auth(token, 'admin');
      const i = db.games.findIndex((g) => g.id === id);
      if (i < 0) fail('Игра не найдена', 404);
      const { id: _ignored, ...rest } = patch || {};
      db.games[i] = normalizeGame(rest, db.games[i]);
      save();
      return { game: clone(db.games[i]) };
    },

    adminReorderGame(token, id, dir) {
      auth(token, 'admin');
      const i = db.games.findIndex((g) => g.id === id);
      const j = i + (dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= db.games.length) return {};
      [db.games[i], db.games[j]] = [db.games[j], db.games[i]];
      save();
      return {};
    },

    adminReleaseVersion(token, id, { version, notes, download_url, web_url, announce } = {}) {
      auth(token, 'admin');
      const g = db.games.find((x) => x.id === id);
      if (!g) fail('Игра не найдена', 404);
      if (!version) fail('Укажите номер версии');
      if (cmpVer(version, g.version) <= 0) fail(`Новая версия должна быть выше текущей (${g.version})`);
      g.version = version;
      if (download_url) g.download_url = download_url;
      if (web_url) g.web_url = web_url;
      const list = (Array.isArray(notes) ? notes : String(notes || '').split('\n')).map((s) => String(s).trim()).filter(Boolean);
      g.patchnotes.unshift({ version, date: today(), notes: list.length ? list : ['Улучшения и исправления'] });
      if (announce) {
        const a = { id: uid('an_'), title: `${g.title} обновлена до ${version}`, text: list.slice(0, 3).join(' · ') || 'Улучшения и исправления', kind: 'update', ts: nowIso(), active: true, gameId: g.id };
        db.announcements.push(a);
        pushMessage('global', 'system', `📦 ${a.title}`, { type: 'system', fromName: 'SENS' });
      }
      save();
      return { game: clone(g) };
    },

    adminDeleteGame(token, id) {
      auth(token, 'admin');
      db.games = db.games.filter((g) => g.id !== id);
      save();
      return {};
    },

    adminStats(token) {
      auth(token, 'admin');
      const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
      return {
        users: db.users.length,
        bots: 0,
        online: db.users.filter((u) => presenceOf(u).status !== 'offline').length,
        ingame: db.users.filter((u) => presenceOf(u).status === 'ingame').length,
        banned: db.users.filter((u) => u.banned).length,
        launches: sum(db.stats.launches),
        playtimeSec: sum(db.stats.playtime),
        pointsTotal: db.users.reduce((a, u) => a + u.points, 0),
        redeemed: db.stats.redeemed,
        messages: Object.values(db.chats).reduce((a, l) => a + l.length, 0),
        perGame: db.games.map((g) => ({ id: g.id, title: g.title, accent: g.accent, launches: db.stats.launches[g.id] || 0, playtimeSec: db.stats.playtime[g.id] || 0 })),
      };
    },

    adminListUsers(token) {
      auth(token, 'admin');
      return {
        users: db.users.map((u) => ({
          ...userCard(u), points: u.points, banned: !!u.banned, createdAt: u.createdAt, friendsCount: u.friends.length, streak: u.streak || 0,
        })),
      };
    },

    adminUpdateUser(token, id, { role, banned, pointsDelta, reason } = {}) {
      const me = auth(token, 'admin');
      const u = userById(id);
      if (!u) fail('Пользователь не найден', 404);
      if (u.id === me.id && (role === 'user' || banned)) fail('Нельзя понизить или заблокировать самого себя');
      if (isOwner(u) && (role === 'user' || banned)) fail('Это аккаунт владельца (ADMIN_USERS на сервере)');
      if (role && ['user', 'admin'].includes(role)) u.role = role;
      if (typeof banned === 'boolean') {
        u.banned = banned;
        if (banned) {
          for (const [t, owner] of Object.entries(db.sessions)) if (owner === u.id) delete db.sessions[t];
          live.delete(u.id);
        }
      }
      const d = Math.round(Number(pointsDelta) || 0);
      if (d) addPoints(u, Math.max(d, -u.points), reason || (d > 0 ? 'Начисление от администрации' : 'Списание администрацией'));
      save();
      return { user: { ...userCard(u), points: u.points, banned: u.banned } };
    },

    adminSaveReward(token, reward = {}) {
      auth(token, 'admin');
      if (!reward.title) fail('Укажите название награды');
      const cost = Math.round(Number(reward.cost));
      if (!(cost > 0)) fail('Стоимость должна быть больше нуля');
      const data = { ...reward, cost, gameId: reward.gameId || null, active: reward.active !== false, codePrefix: String(reward.codePrefix || 'SENS').toUpperCase().slice(0, 6) };
      const i = db.rewards.findIndex((r) => r.id === reward.id);
      if (i >= 0) db.rewards[i] = { ...db.rewards[i], ...data };
      else db.rewards.push({ ...data, id: uid('rw-') });
      save();
      return {};
    },

    adminDeleteReward(token, id) {
      auth(token, 'admin');
      db.rewards = db.rewards.filter((r) => r.id !== id);
      save();
      return {};
    },

    adminListAnnouncements(token) {
      auth(token, 'admin');
      return { announcements: clone([...db.announcements].sort((a, b) => (a.ts < b.ts ? 1 : -1))) };
    },

    adminCreateAnnouncement(token, { title, text, kind = 'info', toChat = false } = {}) {
      auth(token, 'admin');
      if (!String(title || '').trim()) fail('Укажите заголовок');
      const a = { id: uid('an_'), title: String(title).trim().slice(0, 120), text: String(text || '').trim().slice(0, 600), kind: ['info', 'event', 'update'].includes(kind) ? kind : 'info', ts: nowIso(), active: true };
      db.announcements.push(a);
      if (toChat) pushMessage('global', 'system', `📢 ${a.title}${a.text ? ' — ' + a.text : ''}`, { type: 'system', fromName: 'SENS' });
      save();
      return { announcement: a };
    },

    adminUpdateAnnouncement(token, id, patch = {}) {
      auth(token, 'admin');
      const a = db.announcements.find((x) => x.id === id);
      if (!a) fail('Объявление не найдено', 404);
      if (typeof patch.active === 'boolean') a.active = patch.active;
      save();
      return {};
    },

    adminDeleteAnnouncement(token, id) {
      auth(token, 'admin');
      db.announcements = db.announcements.filter((a) => a.id !== id);
      save();
      return {};
    },

    adminSystemMessage(token, text) {
      auth(token, 'admin');
      text = String(text || '').trim().slice(0, 500);
      if (!text) fail('Пустое сообщение');
      pushMessage('global', 'system', text, { type: 'system', fromName: 'SENS' });
      save();
      return {};
    },

    /** Для загрузки файлов: кто делает запрос. */
    whoami(token) {
      const u = auth(token);
      return { id: u.id, role: u.role };
    },

    /** Для хранилища: текущее состояние базы. */
    snapshot: () => db,
  };
}

module.exports = { createCore, hashPassword, verifyPassword };
