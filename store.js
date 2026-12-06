'use strict';
/**
 * Хранилище базы.
 *  - MongoStore: если задан MONGODB_URI (например, бесплатный кластер MongoDB Atlas).
 *    Каждая сущность — отдельный документ коллекции `state` (_id = "user:<id>", "chat:<conv>", ...).
 *    При сохранении пишутся только изменившиеся документы.
 *  - FileStore: JSON-файл на диске — для запуска на своём ПК и для тестов.
 *    На Render бесплатный диск стирается при каждом перезапуске, поэтому там нужен MongoDB.
 */
const fs = require('fs');
const path = require('path');

/** Разбивает базу на документы. Онлайн-статус не сохраняем — он живёт только в памяти. */
function toDocs(db) {
  const docs = new Map();
  for (const u of db.users) docs.set(`user:${u.id}`, u);
  for (const [conv, list] of Object.entries(db.chats)) docs.set(`chat:${conv}`, list);
  for (const [uid, reads] of Object.entries(db.reads)) docs.set(`reads:${uid}`, reads);
  docs.set('sessions', db.sessions);
  docs.set('games', db.games);
  docs.set('rewards', db.rewards);
  docs.set('announcements', db.announcements);
  docs.set('stats', db.stats);
  if (db.launcher) docs.set('launcher', db.launcher);
  return docs;
}

function fromDocs(rows) {
  if (!rows.length) return null;
  const db = { users: [], chats: {}, reads: {}, sessions: {}, games: [], rewards: [], announcements: [], stats: null, launcher: null };
  for (const { _id, v } of rows) {
    const [kind, ...rest] = _id.split(':');
    const key = rest.join(':');
    if (kind === 'user') db.users.push(v);
    else if (kind === 'chat') db.chats[key] = v;
    else if (kind === 'reads') db.reads[key] = v;
    else if (_id in db) db[_id] = v;
  }
  db.users.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  return db;
}

class MongoStore {
  constructor(uri, dbName) {
    const { MongoClient } = require('mongodb');
    this.client = new MongoClient(uri);
    this.dbName = dbName;
    this.cache = new Map(); // _id -> JSON, что уже лежит в базе
    this.name = 'MongoDB';
  }
  async load() {
    await this.client.connect();
    this.col = this.client.db(this.dbName).collection('state');
    const rows = await this.col.find({}).toArray();
    for (const r of rows) this.cache.set(r._id, JSON.stringify(r.v));
    return fromDocs(rows);
  }
  async save(db) {
    const docs = toDocs(db);
    const ops = [];
    const next = new Map();
    for (const [id, v] of docs) {
      const json = JSON.stringify(v);
      next.set(id, json);
      if (this.cache.get(id) !== json) ops.push({ replaceOne: { filter: { _id: id }, replacement: { v }, upsert: true } });
    }
    for (const id of this.cache.keys()) if (!next.has(id)) ops.push({ deleteOne: { filter: { _id: id } } });
    if (ops.length) await this.col.bulkWrite(ops, { ordered: false });
    this.cache = next;
    return ops.length;
  }
  // ---------- картинки: отдельная коллекция files, в память не грузятся
  files() {
    return this.client.db(this.dbName).collection('files');
  }
  async putFile(id, meta, data) {
    await this.files().updateOne({ _id: id }, { $setOnInsert: { ...meta, size: data.length, data, ts: new Date() } }, { upsert: true });
  }
  async getFile(id) {
    const f = await this.files().findOne({ _id: id });
    return f ? { mime: f.mime, owner: f.owner, kind: f.kind, data: Buffer.from(f.data.buffer || f.data) } : null;
  }
  async deleteFile(id) {
    await this.files().deleteOne({ _id: id });
  }
  async close() {
    await this.client.close();
  }
}

class FileStore {
  constructor(file) {
    this.file = path.resolve(file);
    this.name = `файл ${this.file}`;
  }
  async load() {
    try {
      return JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  async save(db) {
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(db), 'utf8');
    await fs.promises.rename(tmp, this.file);
    return 1;
  }
  // ---------- картинки: папка files/ рядом с файлом базы
  fileDir() {
    return path.join(path.dirname(this.file), 'files');
  }
  async putFile(id, meta, data) {
    await fs.promises.mkdir(this.fileDir(), { recursive: true });
    if (fs.existsSync(path.join(this.fileDir(), id + '.json'))) return; // тот же файл уже загружен
    await fs.promises.writeFile(path.join(this.fileDir(), id), data);
    await fs.promises.writeFile(path.join(this.fileDir(), id + '.json'), JSON.stringify(meta));
  }
  async getFile(id) {
    try {
      const meta = JSON.parse(await fs.promises.readFile(path.join(this.fileDir(), id + '.json'), 'utf8'));
      return { ...meta, data: await fs.promises.readFile(path.join(this.fileDir(), id)) };
    } catch {
      return null;
    }
  }
  async deleteFile(id) {
    for (const f of [id, id + '.json']) await fs.promises.rm(path.join(this.fileDir(), f), { force: true });
  }
  async close() {}
}

module.exports = { MongoStore, FileStore };
