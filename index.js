'use strict';
/**
 * Сервер SENS Launcher.
 *
 * Переменные окружения:
 *   PORT          порт (Render задаёт сам), по умолчанию 3000
 *   MONGODB_URI   строка подключения MongoDB. Без неё данные пишутся в DATA_FILE
 *   MONGODB_DB    имя базы, по умолчанию "sens"
 *   DATA_FILE     JSON-файл для хранения без MongoDB, по умолчанию ./data/sens-db.json
 *   ADMIN_USERS   аккаунты владельцев: "Ник:пароль" (несколько — через запятую).
 *                 Создаются при первом запуске с ролью admin; снять админку с них нельзя.
 *   TZ            часовой пояс для ежедневных бонусов, по умолчанию Europe/Moscow
 */
process.env.TZ = process.env.TZ || 'Europe/Moscow';

const path = require('path');
const express = require('express');
const { createCore } = require('./core');
const { MongoStore, FileStore } = require('./store');
const seed = require('./seed.json');

const PORT = Number(process.env.PORT) || 3000;

function parseAdmins(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf(':');
      return i > 0 ? { username: pair.slice(0, i).trim(), password: pair.slice(i + 1) } : null;
    })
    .filter((a) => a && /^[a-zA-Z0-9_.-]{3,20}$/.test(a.username) && a.password.length >= 6);
}

async function main() {
  const store = process.env.MONGODB_URI
    ? new MongoStore(process.env.MONGODB_URI, process.env.MONGODB_DB || 'sens')
    : new FileStore(process.env.DATA_FILE || path.join(__dirname, 'data', 'sens-db.json'));

  const admins = parseAdmins(process.env.ADMIN_USERS);
  if (!admins.length) console.warn('[sens] ADMIN_USERS не задан — админов не будет, пока не назначите их вручную');

  // ---------- сохранение: изменения копятся и пишутся пачкой раз в секунду
  let dirty = false;
  let saving = null;
  const loaded = await store.load();
  const core = createCore(loaded, { seed, admins, onChange: () => (dirty = true) });
  console.log(`[sens] хранилище: ${store.name}; пользователей: ${core.snapshot().users.length}, игр: ${core.snapshot().games.length}`);

  async function flush() {
    if (saving) return saving;
    if (!dirty) return;
    dirty = false;
    saving = store
      .save(core.snapshot())
      .catch((e) => {
        dirty = true;
        console.error('[sens] ошибка сохранения:', e.message);
      })
      .finally(() => (saving = null));
    return saving;
  }
  await flush();
  const timer = setInterval(flush, 1000);

  // ---------- HTTP
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '200kb' }));
  app.use((req, res, next) => {
    // лаунчер открывается с file:// — origin "null", поэтому разрешаем всем (авторизация идёт по токену, не по cookie)
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // простой лимит попыток входа/регистрации: 20 в минуту с одного IP
  const hits = new Map();
  const limitAuth = (req, res, next) => {
    const now = Date.now();
    const rec = hits.get(req.ip) || { n: 0, reset: now + 60_000 };
    if (now > rec.reset) Object.assign(rec, { n: 0, reset: now + 60_000 });
    rec.n += 1;
    hits.set(req.ip, rec);
    if (rec.n > 20) return res.status(429).json({ error: 'Слишком много попыток, подождите минуту' });
    next();
  };
  setInterval(() => {
    const now = Date.now();
    for (const [ip, r] of hits) if (now > r.reset) hits.delete(ip);
  }, 60_000).unref();

  const tokenOf = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || null;
  /** Оборачивает вызов core: (req) => core.method(...) */
  const h = (fn) => (req, res) => {
    try {
      res.json(fn(req, tokenOf(req), req.body || {}) || {});
    } catch (e) {
      if (!e.status) console.error(e);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Внутренняя ошибка сервера' });
    }
  };

  const api = express.Router();
  api.get('/health', (_req, res) => res.json({ ok: true, name: 'SENS', storage: store instanceof MongoStore ? 'mongodb' : 'file' }));

  // auth
  api.post('/auth/login', limitAuth, h((r, t, b) => core.login(b.username, b.password)));
  api.post('/auth/register', limitAuth, h((r, t, b) => core.register(b.username, b.password)));
  api.get('/auth/me', h((r, t) => core.me(t)));
  api.post('/auth/logout', h((r, t) => core.logout(t)));
  api.post('/auth/password', limitAuth, h((r, t, b) => core.changePassword(t, b)));
  api.patch('/me', h((r, t, b) => core.updateProfile(t, b)));
  api.get('/me/profile', h((r, t) => core.getProfileData(t)));

  // каталог и бонусы
  api.get('/games', h((r, t) => core.getGames(t)));
  api.get('/announcements', h(() => core.getAnnouncements()));
  api.post('/bonus/daily', h((r, t) => core.claimDaily(t)));
  api.post('/bonus/launch', h((r, t, b) => core.reportLaunch(t, b.gameId)));
  api.post('/stats/playtime', h((r, t, b) => core.reportPlaytime(t, b.gameId, b.seconds)));
  api.get('/rewards', h((r, t) => core.getRewards(t)));
  api.post('/rewards/:id/redeem', h((r, t) => core.redeem(t, r.params.id)));

  // друзья
  api.post('/presence', h((r, t, b) => core.setPresence(t, b)));
  api.get('/social/poll', h((r, t) => core.poll(t)));
  api.get('/users/search', h((r, t) => core.searchUsers(t, r.query.q)));
  api.post('/friends/requests', h((r, t, b) => core.sendFriendRequest(t, b.userId)));
  api.post('/friends/requests/:id/accept', h((r, t) => core.acceptFriend(t, r.params.id)));
  api.post('/friends/requests/:id/decline', h((r, t) => core.declineFriend(t, r.params.id)));
  api.delete('/friends/:id', h((r, t) => core.removeFriend(t, r.params.id)));

  // чат
  api.get('/chat/:conv', h((r, t) => core.getMessages(t, r.params.conv, r.query.after)));
  api.post('/chat/:conv', h((r, t, b) => core.sendMessage(t, r.params.conv, b)));

  // админка
  api.post('/admin/games', h((r, t, b) => core.adminCreateGame(t, b)));
  api.patch('/admin/games/:id', h((r, t, b) => core.adminUpdateGame(t, r.params.id, b)));
  api.post('/admin/games/:id/move', h((r, t, b) => core.adminReorderGame(t, r.params.id, b.dir)));
  api.post('/admin/games/:id/release', h((r, t, b) => core.adminReleaseVersion(t, r.params.id, b)));
  api.delete('/admin/games/:id', h((r, t) => core.adminDeleteGame(t, r.params.id)));
  api.get('/admin/stats', h((r, t) => core.adminStats(t)));
  api.get('/admin/users', h((r, t) => core.adminListUsers(t)));
  api.patch('/admin/users/:id', h((r, t, b) => core.adminUpdateUser(t, r.params.id, b)));
  api.post('/admin/rewards', h((r, t, b) => core.adminSaveReward(t, { ...b, id: undefined })));
  api.put('/admin/rewards/:id', h((r, t, b) => core.adminSaveReward(t, { ...b, id: r.params.id })));
  api.delete('/admin/rewards/:id', h((r, t) => core.adminDeleteReward(t, r.params.id)));
  api.get('/admin/announcements', h((r, t) => core.adminListAnnouncements(t)));
  api.post('/admin/announcements', h((r, t, b) => core.adminCreateAnnouncement(t, b)));
  api.patch('/admin/announcements/:id', h((r, t, b) => core.adminUpdateAnnouncement(t, r.params.id, b)));
  api.delete('/admin/announcements/:id', h((r, t) => core.adminDeleteAnnouncement(t, r.params.id)));
  api.post('/admin/chat/system', h((r, t, b) => core.adminSystemMessage(t, b.text)));

  app.use('/api', api);
  app.get('/', (_req, res) => res.type('text').send('SENS server is running. API: /api'));
  app.use((_req, res) => res.status(404).json({ error: 'Не найдено' }));
  app.use((err, _req, res, _next) => res.status(err.status || 400).json({ error: err.type === 'entity.parse.failed' ? 'Некорректный JSON' : 'Ошибка запроса' }));

  const server = app.listen(PORT, () => console.log(`[sens] сервер запущен на порту ${PORT}`));

  const shutdown = async () => {
    console.log('[sens] остановка, сохраняю данные…');
    clearInterval(timer);
    server.close();
    await saving;
    dirty = true;
    await flush();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error('[sens] не удалось запустить сервер:', e);
  process.exit(1);
});
