"use strict";

require("dotenv").config();

const path = require("node:path");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const express = require("express");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const COOKIE_NAME = "sn_session";
const isProduction = process.env.NODE_ENV === "production";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be at least 32 characters.");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 8,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  serveClient: true,
  maxHttpBufferSize: 1e6,
  pingInterval: 25_000,
  pingTimeout: 20_000
});

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(express.json({ limit: "7mb" }));
app.use(cookieParser());

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false });
const writeLimiter = rateLimit({ windowMs: 60 * 1000, limit: 100, standardHeaders: "draft-8", legacyHeaders: false });

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username VARCHAR(24) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name VARCHAR(32) NOT NULL,
  bio VARCHAR(160) NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'USER',
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  suspended BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type VARCHAR(40) NOT NULL,
  data BYTEA NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(1200) NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_created_at_idx ON posts(created_at DESC);
CREATE TABLE IF NOT EXISTS post_reactions (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction VARCHAR(16) NOT NULL,
  PRIMARY KEY(post_id, user_id)
);
CREATE TABLE IF NOT EXISTS post_comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(240) NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS post_comments_post_idx ON post_comments(post_id, created_at);
CREATE TABLE IF NOT EXISTS stories (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(180) NOT NULL DEFAULT '',
  image TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS stories_expires_idx ON stories(expires_at DESC);
CREATE TABLE IF NOT EXISTS story_likes (
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(story_id, user_id)
);
CREATE TABLE IF NOT EXISTS story_comments (
  id TEXT PRIMARY KEY,
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(180) NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS story_comments_story_idx ON story_comments(story_id, created_at);
CREATE TABLE IF NOT EXISTS follows (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(user_id, target_id),
  CHECK(user_id <> target_id)
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name VARCHAR(36) NOT NULL,
  type VARCHAR(8) NOT NULL CHECK(type IN ('text','voice')),
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  is_private BOOLEAN NOT NULL DEFAULT FALSE,
  invite_hash TEXT
);
CREATE INDEX IF NOT EXISTS rooms_created_idx ON rooms(created_at DESC);
CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(500) NOT NULL,
  reply_to TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS room_messages_room_idx ON room_messages(room_id, created_at DESC);
CREATE TABLE IF NOT EXISTS room_message_likes (
  message_id TEXT NOT NULL REFERENCES room_messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(message_id, user_id)
);
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category VARCHAR(32) NOT NULL, subject VARCHAR(100) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
  assigned_to TEXT REFERENCES users(id) ON DELETE SET NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body VARCHAR(2000) NOT NULL, created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS private_messages (
  id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body VARCHAR(2000) NOT NULL,
  created_at BIGINT NOT NULL, reported BOOLEAN NOT NULL DEFAULT FALSE, deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS private_messages_pair_idx ON private_messages(sender_id,receiver_id,created_at DESC);
CREATE TABLE IF NOT EXISTS admin_audit (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action VARCHAR(80) NOT NULL, target_id TEXT, details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at BIGINT NOT NULL
);
`;

function now() { return Date.now(); }
function cleanText(value, max) { return String(value ?? "").trim().slice(0, max); }
function validUsername(value) { return /^[a-z0-9_]{3,24}$/.test(String(value || "")); }
function setSession(res, user) {
  const token = jwt.sign({ sub: user.id, username: user.username }, JWT_SECRET, { expiresIn: "7d" });
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    path: "/",
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
}
function clearSession(res) {
  res.clearCookie(COOKIE_NAME, { httpOnly: true, secure: isProduction, sameSite: "lax", path: "/" });
}
function tokenFromCookie(cookieHeader = "") {
  const entry = cookieHeader.split(";").map(v => v.trim()).find(v => v.startsWith(COOKIE_NAME + "="));
  return entry ? decodeURIComponent(entry.slice(COOKIE_NAME.length + 1)) : "";
}
async function requireAuth(req, res, next) {
  try {
    const token = req.cookies[COOKIE_NAME];
    if (!token) return res.status(401).json({ error: "برای ادامه وارد حساب شو." });
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query("SELECT id, username, display_name, bio, avatar, role, verified, suspended FROM users WHERE id=$1", [decoded.sub]);
    if (!result.rowCount) return res.status(401).json({ error: "حساب پیدا نشد؛ دوباره وارد شو." });
    req.user = result.rows[0];
    if (req.user.suspended) return res.status(403).json({ error: "این حساب موقتاً مسدود شده است." });
    next();
  } catch {
    return res.status(401).json({ error: "نشست ورود معتبر نیست؛ دوباره وارد شو." });
  }
}
function authUser(row) {
  return { id: row.id, name: row.display_name, handle: row.username, role: row.role || "USER", verified: !!row.verified };
}
function publicUser(row, isMe = false, following = false) {
  return {
    id: isMe ? "me" : row.id,
    name: row.display_name,
    handle: row.username,
    bio: row.bio || "",
    avatar: row.avatar || "",
    following: !!following, verified: !!row.verified, role: row.role || "USER", followers: Number(row.followers)||0, followingCount: Number(row.following_count)||0
  };
}
function apiError(res, error, fallback = "خطایی رخ داد.") {
  if (error && error.code === "23505") return res.status(409).json({ error: "این شناسه قبلاً انتخاب شده." });
  console.error(error);
  return res.status(500).json({ error: fallback });
}

app.get("/api/health", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.json({ ok: true }); }
  catch { res.status(503).json({ ok: false, error: "database unavailable" }); }
});

app.post("/api/auth/register", authLimiter, async (req, res) => {
  const username = cleanText(req.body.username, 24).toLowerCase();
  const password = String(req.body.password || "");
  const displayName = cleanText(req.body.displayName, 32);
  if (!validUsername(username)) return res.status(400).json({ error: "شناسه باید ۳ تا ۲۴ حرف انگلیسی کوچک، عدد یا _ باشد." });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "گذرواژه باید حداقل ۸ و حداکثر ۷۲ نویسه باشد." });
  if (!displayName) return res.status(400).json({ error: "یک نام نمایشی انتخاب کن." });
  try {
    const user = { id: randomUUID(), username, display_name: displayName, bio: "", avatar: "" };
    const passwordHash = await bcrypt.hash(password, 12);
    await pool.query(
      "INSERT INTO users(id,username,password_hash,display_name,bio,avatar,created_at) VALUES($1,$2,$3,$4,'','',$5)",
      [user.id, username, passwordHash, displayName, now()]
    );
    setSession(res, user);
    res.status(201).json({ user: authUser(user) });
  } catch (e) { apiError(res, e, "ساخت حساب انجام نشد."); }
});

app.post("/api/auth/login", authLimiter, async (req, res) => {
  const username = cleanText(req.body.username, 24).toLowerCase();
  const password = String(req.body.password || "");
  try {
    const found = await pool.query("SELECT * FROM users WHERE username=$1", [username]);
    if (!found.rowCount || !(await bcrypt.compare(password, found.rows[0].password_hash))) {
      return res.status(401).json({ error: "شناسه یا گذرواژه درست نیست." });
    }
    const user = found.rows[0];
    setSession(res, user);
    res.json({ user: authUser(user) });
  } catch (e) { apiError(res, e, "ورود انجام نشد."); }
});

app.post("/api/auth/logout", requireAuth, (_req, res) => { clearSession(res); res.json({ ok: true }); });
app.get("/api/auth/me", requireAuth, (req, res) => res.json({ user: authUser(req.user) }));

app.post("/api/media", requireAuth, writeLimiter, async (req, res) => {
  try {
    const value = String(req.body.dataUrl || "");
    const match = value.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ error: "فرمت تصویر پشتیبانی نمی‌شود." });
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length || buffer.length > 3 * 1024 * 1024) return res.status(413).json({ error: "حجم عکس باید کمتر از ۳ مگابایت باشد." });
    const id = "img_" + randomUUID();
    await pool.query("INSERT INTO media(id,user_id,mime_type,data,created_at) VALUES($1,$2,$3,$4,$5)", [id, req.user.id, match[1], buffer, now()]);
    res.status(201).json({ url: "/api/media/" + id });
  } catch (e) { apiError(res, e, "آپلود عکس انجام نشد."); }
});
app.get("/api/media/:id", requireAuth, async (req, res) => {
  try {
    const found = await pool.query("SELECT mime_type,data FROM media WHERE id=$1", [req.params.id]);
    if (!found.rowCount) return res.sendStatus(404);
    res.setHeader("Content-Type", found.rows[0].mime_type);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.send(found.rows[0].data);
  } catch { res.sendStatus(500); }
});

app.get("/api/rtc-config", requireAuth, (_req, res) => {
  const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  const turnUrl = cleanText(process.env.TURN_URL, 500);
  const turnUsername = String(process.env.TURN_USERNAME || "");
  const turnCredential = String(process.env.TURN_CREDENTIAL || "");
  if (turnUrl && turnUsername && turnCredential) {
    iceServers.push({ urls: turnUrl.split(",").map(x => x.trim()).filter(Boolean), username: turnUsername, credential: turnCredential });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ iceServers });
});

app.get("/api/bootstrap", requireAuth, async (req, res) => {
  try {
    const uid = req.user.id;
    const [users, follows, posts, stories] = await Promise.all([
      pool.query(`SELECT u.id,u.username,u.display_name,u.bio,u.avatar,u.verified,(SELECT COUNT(*)::int FROM follows f WHERE f.target_id=u.id) followers,(SELECT COUNT(*)::int FROM follows f WHERE f.user_id=u.id) following_count FROM users u WHERE u.id<>$1 ORDER BY u.username`, [uid]),
      pool.query("SELECT target_id FROM follows WHERE user_id=$1", [uid]),
      pool.query(`SELECT p.id,p.user_id,p.body,p.image,p.created_at,u.username,u.display_name,u.bio,u.avatar
        FROM posts p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 300`),
      pool.query(`SELECT s.id,s.user_id,s.body,s.image,s.created_at,s.expires_at,u.username,u.display_name,u.bio,u.avatar
        FROM stories s JOIN users u ON u.id=s.user_id WHERE s.expires_at>$1 ORDER BY s.created_at DESC LIMIT 300`, [now()])
    ]);
    const followingSet = new Set(follows.rows.map(x => x.target_id));
    const myStats = await pool.query("SELECT (SELECT COUNT(*)::int FROM follows WHERE target_id=$1) followers,(SELECT COUNT(*)::int FROM follows WHERE user_id=$1) following",[uid]);
    const postIds = posts.rows.map(x => x.id);
    const storyIds = stories.rows.map(x => x.id);
    const [postReactions, postComments, storyLikes, storyComments] = await Promise.all([
      postIds.length ? pool.query("SELECT post_id,reaction,user_id FROM post_reactions WHERE post_id=ANY($1)", [postIds]) : { rows: [] },
      postIds.length ? pool.query(`SELECT c.id,c.post_id,c.body,c.created_at,c.user_id,u.display_name FROM post_comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=ANY($1) ORDER BY c.created_at`, [postIds]) : { rows: [] },
      storyIds.length ? pool.query("SELECT story_id,user_id FROM story_likes WHERE story_id=ANY($1)", [storyIds]) : { rows: [] },
      storyIds.length ? pool.query(`SELECT c.id,c.story_id,c.body,c.created_at,c.user_id,u.display_name FROM story_comments c JOIN users u ON u.id=c.user_id WHERE c.story_id=ANY($1) ORDER BY c.created_at`, [storyIds]) : { rows: [] }
    ]);
    const reactionsByPost = new Map();
    for (const row of postReactions.rows) {
      const item = reactionsByPost.get(row.post_id) || { counts: {}, mine: "" };
      item.counts[row.reaction] = (item.counts[row.reaction] || 0) + 1;
      if (row.user_id === uid) item.mine = row.reaction;
      reactionsByPost.set(row.post_id, item);
    }
    const commentsByPost = new Map();
    for (const row of postComments.rows) {
      const arr = commentsByPost.get(row.post_id) || [];
      arr.push({ id: row.id, authorId: row.user_id === uid ? "me" : row.user_id, name: row.display_name, text: row.body, time: Number(row.created_at) });
      commentsByPost.set(row.post_id, arr);
    }
    const likesByStory = new Map();
    for (const row of storyLikes.rows) {
      const item = likesByStory.get(row.story_id) || { count: 0, mine: false };
      item.count++; if (row.user_id === uid) item.mine = true;
      likesByStory.set(row.story_id, item);
    }
    const commentsByStory = new Map();
    for (const row of storyComments.rows) {
      const arr = commentsByStory.get(row.story_id) || [];
      arr.push({ id: row.id, authorId: row.user_id === uid ? "me" : row.user_id, name: row.display_name, text: row.body, time: Number(row.created_at) });
      commentsByStory.set(row.story_id, arr);
    }
    const userByDB = row => row.user_id === uid ? "me" : row.user_id;
    res.json({
      profile: { ...publicUser(req.user, true), followers: myStats.rows[0].followers, followingCount: myStats.rows[0].following },
      users: users.rows.map(u => ({ ...publicUser(u, false, followingSet.has(u.id)), followers: u.followers, followingCount: u.following_count })),
      posts: posts.rows.map(p => {
        const r = reactionsByPost.get(p.id) || { counts: {}, mine: "" };
        return { id: p.id, user: userByDB(p), text: p.body, image: p.image || "", time: Number(p.created_at), reactions: r.counts, myReaction: r.mine, comments: commentsByPost.get(p.id) || [] };
      }),
      stories: stories.rows.map(s => {
        const l = likesByStory.get(s.id) || { count: 0, mine: false };
        return { id: s.id, user: userByDB(s), text: s.body, image: s.image || "", time: Number(s.created_at), likes: l.count, liked: l.mine, comments: commentsByStory.get(s.id) || [] };
      })
    });
  } catch (e) { apiError(res, e, "دریافت اطلاعات شبکه انجام نشد."); }
});

app.post("/api/sync", requireAuth, writeLimiter, async (req, res) => {
  const client = await pool.connect();
  try {
    const uid = req.user.id;
    const { profile = {}, posts = [], stories = [], users = [] } = req.body || {};
    const username = cleanText(profile.handle || req.user.username, 24).toLowerCase();
    const displayName = cleanText(profile.name || req.user.display_name, 32);
    const bio = cleanText(profile.bio, 160);
    const avatar = String(profile.avatar || "");
    const validImagePath = value => !value || /^\/api\/media\/img_[0-9a-f-]{30,40}$/i.test(String(value));
    if (!validUsername(username) || !displayName || !validImagePath(avatar)) return res.status(400).json({ error: "اطلاعات پروفایل معتبر نیست." });
    await client.query("BEGIN");
    await client.query("UPDATE users SET username=$1,display_name=$2,bio=$3,avatar=$4 WHERE id=$5", [username, displayName, bio, avatar, uid]);
    for (const p of (Array.isArray(posts) ? posts : []).filter(p => p && p.user === "me").slice(0, 300)) {
      const id = cleanText(p.id, 80); const body = cleanText(p.text, 1200); const image = String(p.image || "");
      if (!id || !validImagePath(image) || (!body && !image)) continue;
      await client.query(`INSERT INTO posts(id,user_id,body,image,created_at) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(id) DO UPDATE SET body=EXCLUDED.body,image=EXCLUDED.image WHERE posts.user_id=EXCLUDED.user_id`,
        [id, uid, body, image, Number(p.time) || now()]);
    }
    for (const p of (Array.isArray(posts) ? posts : []).slice(0, 300)) {
      if (!p?.id) continue;
      const reaction = ["like", "fire", "clap"].includes(p.myReaction) ? p.myReaction : "";
      if (reaction) await client.query(`INSERT INTO post_reactions(post_id,user_id,reaction) VALUES($1,$2,$3)
        ON CONFLICT(post_id,user_id) DO UPDATE SET reaction=EXCLUDED.reaction`, [String(p.id), uid, reaction]);
      else await client.query("DELETE FROM post_reactions WHERE post_id=$1 AND user_id=$2", [String(p.id), uid]);
      for (const c of (Array.isArray(p.comments) ? p.comments : []).filter(c => c && (c.authorId === "me" || (!c.authorId && c.name === displayName)))) {
        const cid = cleanText(c.id || "", 80); const text = cleanText(c.text, 240);
        if (cid && text) await client.query("INSERT INTO post_comments(id,post_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING", [cid, String(p.id), uid, text, Number(c.time) || now()]);
      }
    }
    for (const s of (Array.isArray(stories) ? stories : []).filter(s => s && s.user === "me").slice(0, 300)) {
      const id = cleanText(s.id, 80); const body = cleanText(s.text, 180); const image = String(s.image || "");
      if (!id || !validImagePath(image) || (!body && !image)) continue;
      const created = Number(s.time) || now();
      await client.query(`INSERT INTO stories(id,user_id,body,image,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(id) DO UPDATE SET body=EXCLUDED.body,image=EXCLUDED.image WHERE stories.user_id=EXCLUDED.user_id`,
        [id, uid, body, image, created, created + 24 * 60 * 60 * 1000]);
    }
    for (const s of (Array.isArray(stories) ? stories : []).slice(0, 300)) {
      if (!s?.id) continue;
      if (s.liked) await client.query("INSERT INTO story_likes(story_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [String(s.id), uid]);
      else await client.query("DELETE FROM story_likes WHERE story_id=$1 AND user_id=$2", [String(s.id), uid]);
      for (const c of (Array.isArray(s.comments) ? s.comments : []).filter(c => c && (c.authorId === "me" || (!c.authorId && c.name === displayName)))) {
        const cid = cleanText(c.id || "", 80); const text = cleanText(c.text, 180);
        if (cid && text) await client.query("INSERT INTO story_comments(id,story_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING", [cid, String(s.id), uid, text, Number(c.time) || now()]);
      }
    }
    await client.query("DELETE FROM follows WHERE user_id=$1", [uid]);
    const followIds = (Array.isArray(users) ? users : []).filter(u => u?.following && u.id && u.id !== "me").map(u => String(u.id)).slice(0, 1000);
    for (const targetId of followIds) await client.query("INSERT INTO follows(user_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [uid, targetId]);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    if (e && e.code === "23503") return res.status(404).json({ error: "یکی از موارد دیگر وجود ندارد؛ صفحه را تازه‌سازی کن." });
    apiError(res, e, "ذخیره تغییرات انجام نشد.");
  } finally { client.release(); }
});

app.get("/api/rooms", requireAuth, async (_req, res) => {
  try {
    await cleanupExpiredRooms();
    const rows = await pool.query("SELECT id,name,type,owner_id,created_at,expires_at,is_private FROM rooms WHERE expires_at>$1 AND (is_private=FALSE OR owner_id=$2) ORDER BY created_at DESC LIMIT 200", [now(), _req.user.id]);
    res.json({ rooms: rows.rows.map(r => ({ id: r.id, name: r.name, type: r.type, owner: r.owner_id, isPrivate: !!r.is_private, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), members: getRoomMembers(r.id) })) });
  } catch (e) { apiError(res, e, "دریافت اتاق‌ها انجام نشد."); }
});

app.post("/api/rooms", requireAuth, writeLimiter, async (req, res) => {
  const name = cleanText(req.body.name, 36);
  const isPrivate = !!req.body.isPrivate;
  const type = req.body.type === "voice" ? "voice" : req.body.type === "text" ? "text" : "";
  if (!name || !type) return res.status(400).json({ error: "نام و نوع اتاق را مشخص کن." });
  try {
    const createdAt = now();
    const expiresAt = createdAt + 24 * 60 * 60 * 1000;
    const owned = await pool.query("SELECT COUNT(*)::int AS count FROM rooms WHERE owner_id=$1 AND expires_at>$2", [req.user.id, createdAt]);
    if (owned.rows[0].count >= 10) return res.status(429).json({ error: "هر حساب می‌تواند حداکثر ۱۰ اتاق فعال بسازد." });
    const room = { id: "room_" + randomUUID(), name, type, owner: req.user.id, createdAt, expiresAt };
    const inviteToken = isPrivate ? require("node:crypto").randomBytes(32).toString("base64url") : null;
    const inviteHash = inviteToken ? require("node:crypto").createHash("sha256").update(inviteToken).digest("hex") : null;
    await pool.query("INSERT INTO rooms(id,name,type,owner_id,created_at,expires_at,is_private,invite_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [room.id, room.name, room.type, room.owner, room.createdAt, room.expiresAt, isPrivate, inviteHash]);
    res.status(201).json({ room: { ...room, isPrivate, inviteLink: inviteToken ? `/?room=${encodeURIComponent(room.id)}&invite=${encodeURIComponent(inviteToken)}` : null, members: [] } });
  } catch (e) { apiError(res, e, "ساخت اتاق انجام نشد."); }
});


// ---- Explore, follows, private text messages, support and role-based administration ----
function roleAtLeast(role, allowed) { return allowed.includes(String(role || "USER").toUpperCase()); }
function requireRoles(...roles) { return (req,res,next) => roleAtLeast(req.user?.role, roles) ? next() : res.status(403).json({error:"اجازه دسترسی به این بخش را نداری."}); }
async function audit(actor, action, target, details={}) {
  await pool.query("INSERT INTO admin_audit(id,actor_id,action,target_id,details,created_at) VALUES($1,$2,$3,$4,$5,$6)", [randomUUID(),actor,action,target||null,JSON.stringify(details),now()]);
}
app.get("/api/explore", requireAuth, async (req,res) => {
  try { const q=cleanText(req.query.q,100); const rows=await pool.query(`SELECT p.id,p.body,p.image,p.created_at,u.id user_id,u.username,u.display_name,u.avatar,u.verified,
    (SELECT COUNT(*)::int FROM post_reactions r WHERE r.post_id=p.id) likes
    FROM posts p JOIN users u ON u.id=p.user_id WHERE ($1='' OR p.body ILIKE '%'||$1||'%' OR u.username ILIKE '%'||$1||'%')
    ORDER BY p.created_at DESC LIMIT 100`,[q]); res.json({posts:rows.rows}); }
  catch(e){apiError(res,e,"جست‌وجوی پست‌ها انجام نشد.");}
});
app.get("/api/users/:id/follow-stats", requireAuth, async(req,res)=>{try{const r=await pool.query(`SELECT (SELECT COUNT(*)::int FROM follows WHERE target_id=$1) followers,(SELECT COUNT(*)::int FROM follows WHERE user_id=$1) following`,[req.params.id]);res.json(r.rows[0]||{followers:0,following:0});}catch(e){apiError(res,e);}});
app.post("/api/dm/:userId", requireAuth, writeLimiter, async(req,res)=>{
  const body=cleanText(req.body.body,2000); if(!body)return res.status(400).json({error:"پیام خالی است."});
  if(req.params.userId===req.user.id)return res.status(400).json({error:"نمی‌توانی به خودت پیام بدهی."});
  try{const u=await pool.query("SELECT id FROM users WHERE id=$1 AND suspended=FALSE",[req.params.userId]);if(!u.rowCount)return res.status(404).json({error:"کاربر پیدا نشد."});const id=randomUUID();await pool.query("INSERT INTO private_messages(id,sender_id,receiver_id,body,created_at) VALUES($1,$2,$3,$4,$5)",[id,req.user.id,req.params.userId,body,now()]);res.status(201).json({id});}catch(e){apiError(res,e,"ارسال پیام انجام نشد.");}
});
app.get("/api/dm/:userId", requireAuth, async(req,res)=>{try{const r=await pool.query(`SELECT id,sender_id,receiver_id,body,created_at,reported FROM private_messages WHERE deleted_at IS NULL AND ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)) ORDER BY created_at ASC LIMIT 300`,[req.user.id,req.params.userId]);res.json({messages:r.rows});}catch(e){apiError(res,e,"دریافت گفتگو انجام نشد.");}});
app.post("/api/dm/:messageId/report", requireAuth, async(req,res)=>{try{const r=await pool.query("UPDATE private_messages SET reported=TRUE WHERE id=$1 AND (sender_id=$2 OR receiver_id=$2) RETURNING id",[req.params.messageId,req.user.id]);if(!r.rowCount)return res.status(404).json({error:"پیام پیدا نشد."});res.json({ok:true});}catch(e){apiError(res,e);}});
app.post("/api/support/tickets", requireAuth, writeLimiter, async(req,res)=>{const category=["technical","report","verification","rank","other"].includes(req.body.category)?req.body.category:"other";const subject=cleanText(req.body.subject,100);const body=cleanText(req.body.body,2000);if(!subject||!body)return res.status(400).json({error:"عنوان و متن درخواست الزامی است."});try{const id=randomUUID(),t=now();await pool.query("INSERT INTO support_tickets(id,user_id,category,subject,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)",[id,req.user.id,category,subject,t]);await pool.query("INSERT INTO ticket_messages(id,ticket_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5)",[randomUUID(),id,req.user.id,body,t]);res.status(201).json({id});}catch(e){apiError(res,e,"ثبت تیکت انجام نشد.");}});
app.get("/api/support/tickets", requireAuth, async(req,res)=>{try{const r=await pool.query("SELECT id,category,subject,status,created_at,updated_at FROM support_tickets WHERE user_id=$1 ORDER BY updated_at DESC",[req.user.id]);res.json({tickets:r.rows});}catch(e){apiError(res,e);}});
app.get("/api/support/tickets/:id", requireAuth, async(req,res)=>{try{const t=await pool.query("SELECT * FROM support_tickets WHERE id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!t.rowCount)return res.status(404).json({error:"تیکت پیدا نشد."});const m=await pool.query("SELECT tm.id,tm.body,tm.created_at,u.username,u.display_name FROM ticket_messages tm JOIN users u ON u.id=tm.user_id WHERE ticket_id=$1 ORDER BY tm.created_at",[req.params.id]);res.json({ticket:t.rows[0],messages:m.rows});}catch(e){apiError(res,e);}});
app.post("/api/support/tickets/:id/reply", requireAuth, async(req,res)=>{const body=cleanText(req.body.body,2000);if(!body)return res.status(400).json({error:"متن پاسخ خالی است."});try{const t=await pool.query("SELECT id,status FROM support_tickets WHERE id=$1 AND user_id=$2",[req.params.id,req.user.id]);if(!t.rowCount)return res.status(404).json({error:"تیکت پیدا نشد."});if(t.rows[0].status==="CLOSED")return res.status(409).json({error:"این تیکت بسته شده است."});await pool.query("INSERT INTO ticket_messages(id,ticket_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5)",[randomUUID(),req.params.id,req.user.id,body,now()]);await pool.query("UPDATE support_tickets SET status='PENDING',updated_at=$1 WHERE id=$2",[now(),req.params.id]);res.json({ok:true});}catch(e){apiError(res,e);}});
// Staff dashboard: permissions are checked on every server request, never just hidden in the UI.
app.get("/api/admin/me", requireAuth, requireRoles("OWNER","ADMINISTRATOR","MODERATOR","SUPPORT"), (req,res)=>res.json({role:req.user.role,username:req.user.username}));
app.get("/api/admin/overview", requireAuth, requireRoles("OWNER","ADMINISTRATOR"), async(req,res)=>{try{const [u,p,r,t]=await Promise.all([pool.query("SELECT COUNT(*)::int count FROM users"),pool.query("SELECT COUNT(*)::int count FROM posts"),pool.query("SELECT COUNT(*)::int count FROM rooms WHERE expires_at>$1",[now()]),pool.query("SELECT COUNT(*)::int count FROM support_tickets WHERE status NOT IN ('CLOSED','ANSWERED')")]);res.json({users:u.rows[0].count,posts:p.rows[0].count,rooms:r.rows[0].count,openTickets:t.rows[0].count});}catch(e){apiError(res,e);}});
app.get("/api/admin/users", requireAuth, requireRoles("OWNER","ADMINISTRATOR"), async(req,res)=>{try{const r=await pool.query("SELECT id,username,display_name,role,verified,suspended,created_at FROM users ORDER BY created_at DESC LIMIT 300");res.json({users:r.rows});}catch(e){apiError(res,e);}});
app.post("/api/admin/users/:id/status", requireAuth, requireRoles("OWNER","ADMINISTRATOR"), async(req,res)=>{const suspended=!!req.body.suspended;if(req.params.id===req.user.id)return res.status(400).json({error:"نمی‌توانی حساب خودت را مسدود کنی."});try{const r=await pool.query("UPDATE users SET suspended=$1 WHERE id=$2 AND role<>'OWNER' RETURNING id",[suspended,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"کاربر پیدا نشد یا حساب مالک قابل مسدودسازی نیست."});await audit(req.user.id,suspended?"USER_SUSPEND":"USER_UNSUSPEND",req.params.id);res.json({ok:true});}catch(e){apiError(res,e);}});
app.post("/api/admin/users/:id/role", requireAuth, requireRoles("OWNER"), async(req,res)=>{const role=String(req.body.role||"").toUpperCase();if(!["USER","ADMINISTRATOR","MODERATOR","SUPPORT"].includes(role))return res.status(400).json({error:"رتبه معتبر نیست."});if(req.params.id===req.user.id)return res.status(400).json({error:"تغییر رتبه مالک مجاز نیست."});try{const r=await pool.query("UPDATE users SET role=$1 WHERE id=$2 AND role<>'OWNER' RETURNING id,username,role",[role,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"کاربر پیدا نشد."});await audit(req.user.id,"ROLE_CHANGE",req.params.id,{role});res.json({user:r.rows[0]});}catch(e){apiError(res,e);}});
app.post("/api/admin/users/:id/verify", requireAuth, requireRoles("OWNER"), async(req,res)=>{try{const r=await pool.query("UPDATE users SET verified=$1 WHERE id=$2 AND role<>'OWNER' RETURNING id",[!!req.body.verified,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"کاربر پیدا نشد."});await audit(req.user.id,"VERIFY_CHANGE",req.params.id,{verified:!!req.body.verified});res.json({ok:true});}catch(e){apiError(res,e);}});
app.get("/api/admin/tickets", requireAuth, requireRoles("OWNER","ADMINISTRATOR","SUPPORT"), async(req,res)=>{try{const r=await pool.query(`SELECT t.*,u.username FROM support_tickets t JOIN users u ON u.id=t.user_id ORDER BY t.updated_at DESC LIMIT 300`);res.json({tickets:r.rows});}catch(e){apiError(res,e);}});
app.get("/api/admin/tickets/:id", requireAuth, requireRoles("OWNER","ADMINISTRATOR","SUPPORT"), async(req,res)=>{try{const t=await pool.query("SELECT t.*,u.username FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=$1",[req.params.id]);if(!t.rowCount)return res.status(404).json({error:"تیکت پیدا نشد."});const m=await pool.query("SELECT tm.id,tm.body,tm.created_at,u.username,u.display_name FROM ticket_messages tm JOIN users u ON u.id=tm.user_id WHERE tm.ticket_id=$1 ORDER BY tm.created_at",[req.params.id]);res.json({ticket:t.rows[0],messages:m.rows});}catch(e){apiError(res,e);}});
app.post("/api/admin/tickets/:id/reply", requireAuth, requireRoles("OWNER","ADMINISTRATOR","SUPPORT"), async(req,res)=>{const body=cleanText(req.body.body,2000);if(!body)return res.status(400).json({error:"پاسخ خالی است."});try{const r=await pool.query("SELECT id FROM support_tickets WHERE id=$1",[req.params.id]);if(!r.rowCount)return res.status(404).json({error:"تیکت پیدا نشد."});await pool.query("INSERT INTO ticket_messages(id,ticket_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5)",[randomUUID(),req.params.id,req.user.id,body,now()]);await pool.query("UPDATE support_tickets SET status='ANSWERED',assigned_to=$1,updated_at=$2 WHERE id=$3",[req.user.id,now(),req.params.id]);await audit(req.user.id,"TICKET_REPLY",req.params.id);res.json({ok:true});}catch(e){apiError(res,e);}});
app.post("/api/admin/tickets/:id/status", requireAuth, requireRoles("OWNER","ADMINISTRATOR","SUPPORT"), async(req,res)=>{const status=["PENDING","IN_PROGRESS","ANSWERED","CLOSED"].includes(req.body.status)?req.body.status:"PENDING";try{const r=await pool.query("UPDATE support_tickets SET status=$1,assigned_to=$2,updated_at=$3 WHERE id=$4 RETURNING id",[status,req.user.id,now(),req.params.id]);if(!r.rowCount)return res.status(404).json({error:"تیکت پیدا نشد."});await audit(req.user.id,"TICKET_STATUS",req.params.id,{status});res.json({ok:true});}catch(e){apiError(res,e);}});
app.get("/api/admin/reports", requireAuth, requireRoles("OWNER","ADMINISTRATOR","MODERATOR"), async(req,res)=>{try{const r=await pool.query(`SELECT m.id,m.sender_id,m.receiver_id,m.body,m.created_at,m.reported FROM private_messages m WHERE m.reported=TRUE AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 200`);res.json({reportedMessages:r.rows});}catch(e){apiError(res,e);}});
app.get("/api/admin/reported-dm/:userId/:otherId", requireAuth, requireRoles("OWNER"), async(req,res)=>{try{await audit(req.user.id,"REPORTED_DM_REVIEW",req.params.userId,{otherUser:req.params.otherId});const r=await pool.query(`SELECT id,sender_id,receiver_id,body,created_at FROM private_messages WHERE reported=TRUE AND deleted_at IS NULL AND ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)) ORDER BY created_at LIMIT 300`,[req.params.userId,req.params.otherId]);res.json({messages:r.rows});}catch(e){apiError(res,e);}});
app.get("/api/admin/audit", requireAuth, requireRoles("OWNER"), async(req,res)=>{try{const r=await pool.query(`SELECT a.*,u.username FROM admin_audit a JOIN users u ON u.id=a.actor_id ORDER BY created_at DESC LIMIT 300`);res.json({events:r.rows});}catch(e){apiError(res,e);}});


app.delete("/api/rooms/:id", requireAuth, async(req,res)=>{try{const r=await pool.query("DELETE FROM rooms WHERE id=$1 AND owner_id=$2 RETURNING id",[req.params.id,req.user.id]);if(!r.rowCount)return res.status(404).json({error:"اتاق پیدا نشد یا متعلق به حساب تو نیست."});io.to("room:"+req.params.id).emit("room:expired",{roomId:req.params.id});const group=presence.get(req.params.id);if(group){for(const e of group.values())for(const sid of e.sockets){const sock=io.sockets.sockets.get(sid);if(sock){sock.data.roomId="";sock.data.roomType="";sock.leave("room:"+req.params.id);}}presence.delete(req.params.id);}res.json({ok:true});}catch(e){apiError(res,e,"حذف اتاق انجام نشد.");}});
app.post("/api/rooms/:id/invite", requireAuth, async(req,res)=>{try{const token=require("node:crypto").randomBytes(32).toString("base64url");const hash=require("node:crypto").createHash("sha256").update(token).digest("hex");const r=await pool.query("UPDATE rooms SET is_private=TRUE,invite_hash=$1 WHERE id=$2 AND owner_id=$3 AND expires_at>$4 RETURNING id",[hash,req.params.id,req.user.id,now()]);if(!r.rowCount)return res.status(404).json({error:"اتاق پیدا نشد یا دیگر فعال نیست."});res.json({inviteLink:`${req.protocol}://${req.get('host')}/?room=${encodeURIComponent(req.params.id)}&invite=${encodeURIComponent(token)}`});}catch(e){apiError(res,e,"ساخت لینک دعوت انجام نشد.");}});
app.post("/api/rooms/:id/revoke-invite", requireAuth, async(req,res)=>{try{const r=await pool.query("UPDATE rooms SET invite_hash=NULL WHERE id=$1 AND owner_id=$2 RETURNING id",[req.params.id,req.user.id]);if(!r.rowCount)return res.status(404).json({error:"اتاق پیدا نشد."});res.json({ok:true});}catch(e){apiError(res,e);}});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"], dotfiles: "deny" }));
app.get("*path", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "مسیر API پیدا نشد." });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---- Socket.IO: realtime text chat + WebRTC signaling ----
const presence = new Map(); // roomId -> Map(userId -> { user, sockets:Set, micOn })

async function cleanupExpiredRooms() {
  const removed = await pool.query("DELETE FROM rooms WHERE expires_at <= $1 RETURNING id", [now()]);
  for (const row of removed.rows) {
    const roomName = "room:" + row.id;
    io.to(roomName).emit("room:expired", { roomId: row.id });
    const group = presence.get(row.id);
    if (group) {
      for (const entry of group.values()) {
        for (const socketId of entry.sockets) {
          const connectedSocket = io.sockets.sockets.get(socketId);
          if (connectedSocket) {
            connectedSocket.data.roomId = "";
            connectedSocket.data.roomType = "";
            connectedSocket.leave(roomName);
          }
        }
      }
      presence.delete(row.id);
    }
  }
  if (removed.rowCount) console.log(`Removed ${removed.rowCount} expired room(s) and their related records.`);
  return removed.rowCount;
}

async function isRoomActive(roomId) {
  const result = await pool.query("SELECT 1 FROM rooms WHERE id=$1 AND expires_at>$2", [roomId, now()]);
  return result.rowCount > 0;
}

function membersFor(roomId) {
  const group = presence.get(roomId);
  if (!group) return [];
  return [...group.values()].map(entry => ({ id: entry.user.id, name: entry.user.display_name, micOn: !!entry.micOn }));
}
function getRoomMembers(roomId) { return membersFor(roomId); }
function addPresence(roomId, user, socketId) {
  if (!presence.has(roomId)) presence.set(roomId, new Map());
  const group = presence.get(roomId);
  if (!group.has(user.id)) group.set(user.id, { user, sockets: new Set(), micOn: false });
  group.get(user.id).sockets.add(socketId);
  return group.get(user.id);
}
function removePresence(roomId, userId, socketId) {
  const group = presence.get(roomId); if (!group) return;
  const entry = group.get(userId); if (!entry) return;
  entry.sockets.delete(socketId);
  if (!entry.sockets.size) group.delete(userId);
  if (!group.size) presence.delete(roomId);
  io.to("room:" + roomId).emit("room:members", membersFor(roomId));
}

io.use(async (socket, next) => {
  try {
    const token = tokenFromCookie(socket.handshake.headers.cookie || "");
    if (!token) return next(new Error("unauthorized"));
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query("SELECT id,username,display_name FROM users WHERE id=$1", [decoded.sub]);
    if (!result.rowCount) return next(new Error("unauthorized"));
    socket.user = result.rows[0]; next();
  } catch { next(new Error("unauthorized")); }
});

io.on("connection", socket => {
  socket.on("room:join", async ({ roomId, inviteToken } = {}, ack = () => {}) => {
    try {
      const result = await pool.query("SELECT id,name,type,owner_id,created_at,expires_at,is_private,invite_hash FROM rooms WHERE id=$1", [String(roomId || "")]);
      if (!result.rowCount) return ack({ ok: false, error: "اتاق پیدا نشد." });
      const room = result.rows[0];
      if (room.is_private && room.owner_id !== socket.user.id) {
        const hash = inviteToken ? require("node:crypto").createHash("sha256").update(String(inviteToken)).digest("hex") : "";
        if (!hash || !room.invite_hash || hash !== room.invite_hash) return ack({ ok:false, error:"این اتاق خصوصی است؛ لینک دعوت معتبر لازم است." });
      }
      if (Number(room.expires_at) <= now()) {
        await cleanupExpiredRooms();
        return ack({ ok: false, error: "۲۴ ساعت اتاق تمام شده و این اتاق حذف شده است." });
      }
      const alreadyHere = presence.get(room.id)?.has(socket.user.id);
      const voiceLimit = 8;
      const textLimit = 30;
      const currentCount = presence.get(room.id)?.size || 0;
      const maxMembers = room.type === "voice" ? voiceLimit : textLimit;
      if (!alreadyHere && currentCount >= maxMembers) return ack({ ok: false, error: room.type === "voice" ? "اتاق صوتی پر است (حداکثر ۸ نفر)." : "اتاق متنی پر است (حداکثر ۳۰ نفر)." });
      if (socket.data.roomId && socket.data.roomId !== room.id) {
        const oldId = socket.data.roomId;
        socket.leave("room:" + oldId); removePresence(oldId, socket.user.id, socket.id); socket.data.roomType = "";
      }
      socket.data.roomId = room.id; socket.data.roomType = room.type; socket.join("room:" + room.id);
      addPresence(room.id, socket.user, socket.id);
      const messages = await pool.query(`SELECT m.id,m.user_id,m.body,m.reply_to,m.created_at,u.display_name,
        (SELECT COUNT(*)::int FROM room_message_likes l WHERE l.message_id=m.id) AS likes,
        EXISTS(SELECT 1 FROM room_message_likes l WHERE l.message_id=m.id AND l.user_id=$2) AS liked
        FROM room_messages m JOIN users u ON u.id=m.user_id WHERE m.room_id=$1 ORDER BY m.created_at DESC LIMIT 100`, [room.id, socket.user.id]);
      const formatted = messages.rows.reverse().map(m => ({ id: m.id, author: m.user_id === socket.user.id ? "me" : m.user_id, name: m.display_name, text: m.body, replyTo: m.reply_to || "", time: Number(m.created_at), likes: m.likes, liked: m.liked }));
      const members = membersFor(room.id);
      socket.to("room:" + room.id).emit("room:member-joined", { id: socket.user.id, name: socket.user.display_name, micOn: false });
      io.to("room:" + room.id).emit("room:members", members);
      ack({ ok: true, room: { id:room.id, name:room.name, type:room.type, owner:room.owner_id, isPrivate:!!room.is_private, createdAt: Number(room.created_at), expiresAt: Number(room.expires_at) }, messages: formatted, members });
    } catch (e) { console.error(e); ack({ ok: false, error: "ورود به اتاق انجام نشد." }); }
  });

  socket.on("room:leave", () => {
    const roomId = socket.data.roomId; if (!roomId) return;
    socket.leave("room:" + roomId); socket.data.roomId = ""; socket.data.roomType = "";
    removePresence(roomId, socket.user.id, socket.id);
  });

  socket.on("room:message", async ({ text, replyTo } = {}, ack = () => {}) => {
    const roomId = socket.data.roomId;
    const body = cleanText(text, 500);
    const messageNow = now();
    if (!roomId || !body) return ack({ ok: false, error: "پیام خالی است." });
    if (messageNow - (socket.data.lastMessageAt || 0) < 700) return ack({ ok: false, error: "برای ارسال پیام بعدی کمی صبر کن." });
    socket.data.lastMessageAt = messageNow;
    try {
      if (!(await isRoomActive(roomId))) {
        await cleanupExpiredRooms();
        return ack({ ok: false, error: "این اتاق منقضی شده و دیگر نمی‌توان پیام فرستاد." });
      }
      const id = "msg_" + randomUUID(); const created = now();
      let reply = cleanText(replyTo, 80) || null;
      if (reply) {
        const replyExists = await pool.query("SELECT 1 FROM room_messages WHERE id=$1 AND room_id=$2", [reply, roomId]);
        if (!replyExists.rowCount) reply = null;
      }
      await pool.query("INSERT INTO room_messages(id,room_id,user_id,body,reply_to,created_at) VALUES($1,$2,$3,$4,$5,$6)", [id, roomId, socket.user.id, body, reply, created]);
      const message = { id, author: "me", authorId: socket.user.id, name: socket.user.display_name, text: body, replyTo: reply || "", time: created, likes: 0, liked: false };
      io.to("room:" + roomId).emit("room:message", { ...message, author: socket.user.id });
      ack({ ok: true, message });
    } catch (e) { console.error(e); ack({ ok: false, error: "ارسال پیام انجام نشد." }); }
  });

  socket.on("room:like", async ({ messageId } = {}, ack = () => {}) => {
    const roomId = socket.data.roomId; if (!roomId || !messageId) return ack({ ok: false });
    try {
      if (!(await isRoomActive(roomId))) {
        await cleanupExpiredRooms();
        return ack({ ok: false, error: "این اتاق منقضی شده است." });
      }
      const exists = await pool.query("SELECT id FROM room_messages WHERE id=$1 AND room_id=$2", [String(messageId), roomId]);
      if (!exists.rowCount) return ack({ ok: false, error: "پیام پیدا نشد." });
      const liked = await pool.query("SELECT 1 FROM room_message_likes WHERE message_id=$1 AND user_id=$2", [String(messageId), socket.user.id]);
      if (liked.rowCount) await pool.query("DELETE FROM room_message_likes WHERE message_id=$1 AND user_id=$2", [String(messageId), socket.user.id]);
      else await pool.query("INSERT INTO room_message_likes(message_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [String(messageId), socket.user.id]);
      const count = await pool.query("SELECT COUNT(*)::int AS count FROM room_message_likes WHERE message_id=$1", [String(messageId)]);
      const update = { messageId: String(messageId), userId: socket.user.id, liked: !liked.rowCount, likes: count.rows[0].count };
      io.to("room:" + roomId).emit("room:like-update", update); ack({ ok: true, ...update });
    } catch (e) { console.error(e); ack({ ok: false, error: "ثبت واکنش انجام نشد." }); }
  });

  socket.on("room:mic", async ({ micOn } = {}) => {
    const roomId = socket.data.roomId; if (!roomId || socket.data.roomType !== "voice") return;
    if (!(await isRoomActive(roomId))) { await cleanupExpiredRooms(); return; }
    const group = presence.get(roomId); const entry = group?.get(socket.user.id);
    if (entry) { entry.micOn = !!micOn; io.to("room:" + roomId).emit("room:members", membersFor(roomId)); }
  });

  socket.on("rtc:signal", async ({ toUserId, signal } = {}) => {
    const roomId = socket.data.roomId; if (!roomId || socket.data.roomType !== "voice" || !toUserId || !signal) return;
    if (!(await isRoomActive(roomId))) { await cleanupExpiredRooms(); return; }
    const group = presence.get(roomId); const target = group?.get(String(toUserId));
    if (!target || !["offer", "answer", "candidate"].includes(signal.type)) return;
    for (const targetSocketId of target.sockets) {
      io.to(targetSocketId).emit("rtc:signal", { fromUserId: socket.user.id, signal });
    }
  });

  socket.on("disconnect", () => {
    const roomId = socket.data.roomId;
    if (roomId) removePresence(roomId, socket.user.id, socket.id);
  });
});

async function start() {
  await pool.query(schema);
  // Existing deployments already have a rooms table without expires_at.
  // Give existing rooms their original creation time + 24 hours, then enforce NOT NULL.
  await pool.query("ALTER TABLE rooms ADD COLUMN IF NOT EXISTS expires_at BIGINT");
  await pool.query("UPDATE rooms SET expires_at=created_at + $1 WHERE expires_at IS NULL", [24 * 60 * 60 * 1000]);
  await pool.query("ALTER TABLE rooms ALTER COLUMN expires_at SET NOT NULL");
  await pool.query("CREATE INDEX IF NOT EXISTS rooms_expires_idx ON rooms(expires_at)");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'USER'");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("ALTER TABLE rooms ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE");
  await pool.query("ALTER TABLE rooms ADD COLUMN IF NOT EXISTS invite_hash TEXT");
  const ownerName = cleanText(process.env.OWNER_USERNAME || "", 24).toLowerCase();
  if (ownerName) {
    const owner = await pool.query("UPDATE users SET role='OWNER' WHERE username=$1 RETURNING id", [ownerName]);
    if (!owner.rowCount) console.warn(`OWNER_USERNAME '${ownerName}' was not found. Create that account first, then restart the service.`);
    else console.log(`Owner role confirmed for @${ownerName}.`);
  }
  await cleanupExpiredRooms();
  const roomCleanupTimer = setInterval(() => {
    cleanupExpiredRooms().catch(error => console.error("Room cleanup failed:", error));
  }, 5 * 60 * 1000);
  roomCleanupTimer.unref?.();
  server.listen(PORT, "0.0.0.0", () => console.log(`SocialNetwork listening on ${PORT}`));
}
start().catch(error => { console.error("Startup failed:", error); process.exit(1); });
