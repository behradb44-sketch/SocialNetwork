"use strict";

require("dotenv").config();

const path = require("node:path");
const http = require("node:http");
const { randomUUID, randomBytes, createHash } = require("node:crypto");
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
const OWNER_USERNAME = String(process.env.OWNER_USERNAME || "behradmplayer").trim().toLowerCase();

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
const dmMessageLimiter = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false });

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username VARCHAR(24) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name VARCHAR(32) NOT NULL,
  bio VARCHAR(160) NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'user' CHECK(role IN ('user','owner','administrator','moderator','support')),
  verified BOOLEAN NOT NULL DEFAULT false,
  is_banned BOOLEAN NOT NULL DEFAULT false,
  banned_until BIGINT,
  ban_reason VARCHAR(240) NOT NULL DEFAULT ''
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
  is_private BOOLEAN NOT NULL DEFAULT false,
  invite_token_hash TEXT
);
CREATE INDEX IF NOT EXISTS rooms_created_idx ON rooms(created_at DESC);
CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at BIGINT NOT NULL,
  PRIMARY KEY(room_id,user_id)
);
CREATE INDEX IF NOT EXISTS room_members_user_idx ON room_members(user_id,room_id);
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
CREATE TABLE IF NOT EXISTS dm_conversations (
  id TEXT PRIMARY KEY,
  user_a_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  last_message_at BIGINT NOT NULL,
  UNIQUE(user_a_id, user_b_id),
  CHECK(user_a_id <> user_b_id)
);
CREATE INDEX IF NOT EXISTS dm_conversations_a_idx ON dm_conversations(user_a_id,last_message_at DESC);
CREATE INDEX IF NOT EXISTS dm_conversations_b_idx ON dm_conversations(user_b_id,last_message_at DESC);
CREATE TABLE IF NOT EXISTS dm_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(2000) NOT NULL,
  created_at BIGINT NOT NULL,
  read_at BIGINT,
  deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS dm_messages_conversation_idx ON dm_messages(conversation_id,created_at DESC);
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(blocker_id,blocked_id),
  CHECK(blocker_id <> blocked_id)
);
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject VARCHAR(100) NOT NULL,
  category VARCHAR(24) NOT NULL DEFAULT 'other',
  status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','in_progress','answered','closed')),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS support_tickets_user_idx ON support_tickets(user_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON support_tickets(status,updated_at DESC);
CREATE TABLE IF NOT EXISTS support_ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body VARCHAR(2000) NOT NULL,
  created_at BIGINT NOT NULL,
  is_staff BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS support_ticket_messages_idx ON support_ticket_messages(ticket_id,created_at);
CREATE TABLE IF NOT EXISTS account_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_type VARCHAR(24) NOT NULL CHECK(request_type IN ('verification','role')),
  requested_role VARCHAR(24),
  reason VARCHAR(1000) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  created_at BIGINT NOT NULL,
  reviewed_at BIGINT,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS account_requests_status_idx ON account_requests(status,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS account_requests_one_pending_idx ON account_requests(user_id,request_type) WHERE status='pending';
CREATE TABLE IF NOT EXISTS content_reports (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type VARCHAR(20) NOT NULL CHECK(target_type IN ('post','story','user','dm_message','room')),
  target_id TEXT NOT NULL,
  reason VARCHAR(500) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewing','resolved','dismissed')),
  created_at BIGINT NOT NULL,
  reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at BIGINT
);
CREATE INDEX IF NOT EXISTS content_reports_status_idx ON content_reports(status,created_at DESC);
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action VARCHAR(64) NOT NULL,
  target_type VARCHAR(32) NOT NULL,
  target_id TEXT NOT NULL,
  reason VARCHAR(500) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_audit_actor_idx ON admin_audit_logs(actor_id,created_at DESC);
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
    const result = await pool.query("SELECT id, username, display_name, bio, avatar, role, verified, is_banned, banned_until, ban_reason FROM users WHERE id=$1", [decoded.sub]);
    if (!result.rowCount) return res.status(401).json({ error: "حساب پیدا نشد؛ دوباره وارد شو." });
    const user = result.rows[0];
    if (user.is_banned && (!user.banned_until || Number(user.banned_until) > now())) {
      clearSession(res);
      return res.status(403).json({ error: user.ban_reason || "این حساب موقتاً محدود شده است." });
    }
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "نشست ورود معتبر نیست؛ دوباره وارد شو." });
  }
}
function authUser(row) {
  return { id: row.id, name: row.display_name, handle: row.username, role: row.role || "user", verified: !!row.verified };
}
function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role) ? next() : res.status(403).json({ error: "برای این بخش مجوز کافی نداری." });
}
const requireOwner = requireRole("owner");
const requireAdmin = requireRole("owner", "administrator");
const requireModerator = requireRole("owner", "administrator", "moderator");
const requireSupport = requireRole("owner", "support");
function hashInviteToken(token) { return createHash("sha256").update(String(token)).digest("hex"); }
async function writeAudit(actorId, action, targetType, targetId, reason = "") {
  await pool.query("INSERT INTO admin_audit_logs(id,actor_id,action,target_type,target_id,reason,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)", ["audit_" + randomUUID(), actorId, action, targetType, String(targetId), cleanText(reason, 500), now()]);
}
function publicUser(row, isMe = false, following = false) {
  return {
    id: isMe ? "me" : row.id,
    name: row.display_name,
    handle: row.username,
    bio: row.bio || "",
    avatar: row.avatar || "",
    following: !!following,
    verified: !!row.verified,
    followersCount: Number(row.followers_count || 0),
    followingCount: Number(row.following_count || 0)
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
  if (username === OWNER_USERNAME) {
    const reservedOwner = await pool.query("SELECT id FROM users WHERE username=$1", [OWNER_USERNAME]);
    if (!reservedOwner.rowCount) return res.status(409).json({ error: "این شناسه برای مالک اصلی رزرو شده است؛ برای فعال‌سازی Owner با مدیر سامانه تماس بگیر." });
  }
  if (password.length < 8 || password.length > 72) return res.status(400).json({ error: "گذرواژه باید حداقل ۸ و حداکثر ۷۲ نویسه باشد." });
  if (!displayName) return res.status(400).json({ error: "یک نام نمایشی انتخاب کن." });
  try {
    const user = { id: randomUUID(), username, display_name: displayName, bio: "", avatar: "", role: "user", verified: false };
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
    if (user.is_banned && (!user.banned_until || Number(user.banned_until) > now())) return res.status(403).json({ error: user.ban_reason || "این حساب محدود شده است." });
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
      pool.query(`SELECT u.id,u.username,u.display_name,u.bio,u.avatar,u.verified,
        (SELECT COUNT(*)::int FROM follows f WHERE f.target_id=u.id) AS followers_count,
        (SELECT COUNT(*)::int FROM follows f WHERE f.user_id=u.id) AS following_count
        FROM users u WHERE u.id<>$1 AND u.is_banned=false ORDER BY u.username LIMIT 500`, [uid]),
      pool.query("SELECT target_id FROM follows WHERE user_id=$1", [uid]),
      pool.query(`SELECT p.id,p.user_id,p.body,p.image,p.created_at,u.username,u.display_name,u.bio,u.avatar
        FROM posts p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 300`),
      pool.query(`SELECT s.id,s.user_id,s.body,s.image,s.created_at,s.expires_at,u.username,u.display_name,u.bio,u.avatar
        FROM stories s JOIN users u ON u.id=s.user_id WHERE s.expires_at>$1 ORDER BY s.created_at DESC LIMIT 300`, [now()])
    ]);
    const followingSet = new Set(follows.rows.map(x => x.target_id));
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
      profile: publicUser({ ...req.user, followers_count: Number((await pool.query("SELECT COUNT(*)::int AS c FROM follows WHERE target_id=$1", [uid])).rows[0].c), following_count: Number((await pool.query("SELECT COUNT(*)::int AS c FROM follows WHERE user_id=$1", [uid])).rows[0].c) }, true),
      role: req.user.role || "user",
      users: users.rows.map(u => publicUser(u, false, followingSet.has(u.id))),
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
    const safeUsername = req.user.role === "owner" ? req.user.username : username;
    const safeDisplayName = req.user.role === "owner" ? "BMP" : displayName;
    await client.query("UPDATE users SET username=$1,display_name=$2,bio=$3,avatar=$4 WHERE id=$5", [safeUsername, safeDisplayName, bio, avatar, uid]);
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
    // Follow relationships are changed through /api/users/:id/follow.
    // Do not replace the entire follow list during profile/content sync; bootstrap is paginated.
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    if (e && e.code === "23503") return res.status(404).json({ error: "یکی از موارد دیگر وجود ندارد؛ صفحه را تازه‌سازی کن." });
    apiError(res, e, "ذخیره تغییرات انجام نشد.");
  } finally { client.release(); }
});

app.get("/api/rooms", requireAuth, async (req, res) => {
  try {
    await cleanupExpiredRooms();
    const [publicRows, privateRows] = await Promise.all([
      pool.query("SELECT id,name,type,owner_id,created_at,expires_at,is_private FROM rooms WHERE expires_at>$1 AND is_private=false ORDER BY created_at DESC LIMIT 200", [now()]),
      pool.query(`SELECT r.id,r.name,r.type,r.owner_id,r.created_at,r.expires_at,r.is_private FROM rooms r
        WHERE r.expires_at>$1 AND r.is_private=true AND (r.owner_id=$2 OR EXISTS(SELECT 1 FROM room_members rm WHERE rm.room_id=r.id AND rm.user_id=$2)) ORDER BY r.created_at DESC LIMIT 100`, [now(), req.user.id])
    ]);
    const format = r => ({ id: r.id, name: r.name, type: r.type, owner: r.owner_id, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), isPrivate: !!r.is_private, members: getRoomMembers(r.id) });
    res.json({ rooms: publicRows.rows.map(format), privateRooms: privateRows.rows.map(format) });
  } catch (e) { apiError(res, e, "دریافت اتاق‌ها انجام نشد."); }
});

app.post("/api/rooms", requireAuth, writeLimiter, async (req, res) => {
  const name = cleanText(req.body.name, 36);
  const type = req.body.type === "voice" ? "voice" : req.body.type === "text" ? "text" : "";
  const isPrivate = !!req.body.isPrivate;
  if (!name || !type) return res.status(400).json({ error: "نام و نوع اتاق را مشخص کن." });
  try {
    const createdAt = now();
    const expiresAt = createdAt + 24 * 60 * 60 * 1000;
    const owned = await pool.query("SELECT COUNT(*)::int AS count FROM rooms WHERE owner_id=$1 AND expires_at>$2", [req.user.id, createdAt]);
    if (owned.rows[0].count >= 10) return res.status(429).json({ error: "هر حساب می‌تواند حداکثر ۱۰ اتاق فعال بسازد." });
    const room = { id: "room_" + randomUUID(), name, type, owner: req.user.id, createdAt, expiresAt, isPrivate };
    const inviteToken = isPrivate ? randomBytes(32).toString("base64url") : "";
    await pool.query("INSERT INTO rooms(id,name,type,owner_id,created_at,expires_at,is_private,invite_token_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", [room.id, room.name, room.type, room.owner, room.createdAt, room.expiresAt, isPrivate, inviteToken ? hashInviteToken(inviteToken) : null]);
    const base = `${req.protocol}://${req.get("host")}`;
    res.status(201).json({ room: { ...room, members: [], inviteToken, inviteLink: inviteToken ? `${base}/?roomInvite=${encodeURIComponent(inviteToken)}` : "" } });
  } catch (e) { apiError(res, e, "ساخت اتاق انجام نشد."); }
});

app.get("/api/rooms/invite/:token", requireAuth, authLimiter, async (req, res) => {
  try {
    const token = String(req.params.token || "");
    if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(404).json({ error: "لینک دعوت معتبر نیست." });
    const result = await pool.query("SELECT id,name,type,owner_id,created_at,expires_at FROM rooms WHERE is_private=true AND invite_token_hash=$1 AND expires_at>$2", [hashInviteToken(token), now()]);
    if (!result.rowCount) return res.status(404).json({ error: "لینک دعوت نامعتبر یا منقضی شده است." });
    const r = result.rows[0];
    res.setHeader("Cache-Control", "no-store");
    res.json({ room: { id: r.id, name: r.name, type: r.type, owner: r.owner_id, createdAt: Number(r.created_at), expiresAt: Number(r.expires_at), isPrivate: true }, inviteToken: token });
  } catch (e) { apiError(res, e, "بررسی لینک دعوت انجام نشد."); }
});

app.post("/api/rooms/:id/invite", requireAuth, writeLimiter, async (req, res) => {
  try {
    const found = await pool.query("SELECT id,is_private,owner_id FROM rooms WHERE id=$1 AND expires_at>$2", [req.params.id, now()]);
    if (!found.rowCount) return res.status(404).json({ error: "اتاق پیدا نشد یا منقضی شده است." });
    if (found.rows[0].owner_id !== req.user.id) return res.status(403).json({ error: "فقط صاحب روم می‌تواند لینک دعوت بسازد." });
    if (!found.rows[0].is_private) return res.status(400).json({ error: "این روم عمومی است و لینک دعوت اختصاصی ندارد." });
    const token = randomBytes(32).toString("base64url");
    await pool.query("UPDATE rooms SET invite_token_hash=$1 WHERE id=$2", [hashInviteToken(token), req.params.id]);
    const base = `${req.protocol}://${req.get("host")}`;
    res.json({ inviteLink: `${base}/?roomInvite=${encodeURIComponent(token)}` });
  } catch (e) { apiError(res, e, "ساخت لینک دعوت جدید انجام نشد."); }
});

app.delete("/api/rooms/:id", requireAuth, writeLimiter, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT id,owner_id FROM rooms WHERE id=$1 FOR UPDATE", [req.params.id]);
    if (!found.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ error: "اتاق پیدا نشد." }); }
    if (found.rows[0].owner_id !== req.user.id) { await client.query("ROLLBACK"); return res.status(403).json({ error: "فقط صاحب اتاق می‌تواند آن را حذف کند." }); }
    await client.query("DELETE FROM rooms WHERE id=$1", [req.params.id]);
    await client.query("COMMIT");
    removeRoomPresence(req.params.id, "deleted");
    res.json({ ok: true });
  } catch (e) { await client.query("ROLLBACK"); apiError(res, e, "حذف اتاق انجام نشد."); }
  finally { client.release(); }
});


// ---- Explore, text-only private messages, support, requests and administration ----
app.get("/api/explore/posts", requireAuth, async (req, res) => {
  try {
    const query = cleanText(req.query.q, 100);
    const sort = req.query.sort === "popular" ? "popular" : "recent";
    const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1));
    const limit = 18;
    const offset = (page - 1) * limit;
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const order = sort === "popular" ? "reaction_count DESC, p.created_at DESC" : "p.created_at DESC";
    const result = await pool.query(`
      SELECT p.id,p.user_id,p.body,p.image,p.created_at,u.username,u.display_name,u.avatar,u.verified,
        (SELECT COUNT(*)::int FROM post_reactions r WHERE r.post_id=p.id) AS reaction_count,
        json_build_object(
          'like',(SELECT COUNT(*)::int FROM post_reactions WHERE post_id=p.id AND reaction='like'),
          'fire',(SELECT COUNT(*)::int FROM post_reactions WHERE post_id=p.id AND reaction='fire'),
          'clap',(SELECT COUNT(*)::int FROM post_reactions WHERE post_id=p.id AND reaction='clap')
        ) AS reactions,
        (SELECT COUNT(*)::int FROM post_comments c WHERE c.post_id=p.id) AS comment_count,
        (SELECT reaction FROM post_reactions r WHERE r.post_id=p.id AND r.user_id=$5 LIMIT 1) AS my_reaction
      FROM posts p JOIN users u ON u.id=p.user_id
      WHERE u.is_banned=false AND ($1='' OR p.body ILIKE $2 ESCAPE '\\' OR u.username ILIKE $2 ESCAPE '\\' OR u.display_name ILIKE $2 ESCAPE '\\')
      ORDER BY ${order} LIMIT $3 OFFSET $4`, [query, pattern, limit, offset, req.user.id]);
    res.json({ posts: result.rows.map(row => ({ id: row.id, user: { id: row.user_id, handle: row.username, name: row.display_name, avatar: row.avatar || "", verified: !!row.verified }, text: row.body, image: row.image || "", time: Number(row.created_at), reactions: row.reactions || {}, comments: Number(row.comment_count), myReaction: row.my_reaction || "" })), page, hasMore: result.rowCount === limit });
  } catch (e) { apiError(res, e, "جست‌وجوی پست‌ها انجام نشد."); }
});

app.post("/api/posts/:id/reaction", requireAuth, writeLimiter, async (req, res) => {
  const reaction = ["like", "fire", "clap"].includes(req.body.reaction) ? req.body.reaction : "";
  try {
    const exists = await pool.query("SELECT 1 FROM posts WHERE id=$1", [req.params.id]);
    if (!exists.rowCount) return res.sendStatus(404);
    if (reaction) await pool.query("INSERT INTO post_reactions(post_id,user_id,reaction) VALUES($1,$2,$3) ON CONFLICT(post_id,user_id) DO UPDATE SET reaction=EXCLUDED.reaction", [req.params.id, req.user.id, reaction]);
    else await pool.query("DELETE FROM post_reactions WHERE post_id=$1 AND user_id=$2", [req.params.id, req.user.id]);
    const totals = await pool.query("SELECT reaction,COUNT(*)::int AS count FROM post_reactions WHERE post_id=$1 GROUP BY reaction", [req.params.id]);
    res.json({ myReaction: reaction, reactions: Object.fromEntries(totals.rows.map(r => [r.reaction, Number(r.count)])) });
  } catch (e) { apiError(res, e, "ثبت واکنش انجام نشد."); }
});
app.get("/api/posts/:id/comments", requireAuth, async (req, res) => {
  try {
    const rows = await pool.query("SELECT c.id,c.body,c.created_at,u.id AS user_id,u.display_name FROM post_comments c JOIN users u ON u.id=c.user_id WHERE c.post_id=$1 ORDER BY c.created_at ASC LIMIT 100", [req.params.id]);
    res.json({ comments: rows.rows.map(c => ({ id:c.id,authorId:c.user_id,text:c.body,name:c.display_name,time:Number(c.created_at) })) });
  } catch (e) { apiError(res, e, "دریافت نظرها انجام نشد."); }
});
app.post("/api/posts/:id/comments", requireAuth, writeLimiter, async (req, res) => {
  const body = cleanText(req.body.text, 240);
  if (!body) return res.status(400).json({ error: "متن نظر خالی است." });
  try {
    const exists = await pool.query("SELECT 1 FROM posts WHERE id=$1", [req.params.id]);
    if (!exists.rowCount) return res.sendStatus(404);
    const id = "comment_" + randomUUID();
    await pool.query("INSERT INTO post_comments(id,post_id,user_id,body,created_at) VALUES($1,$2,$3,$4,$5)", [id, req.params.id, req.user.id, body, now()]);
    res.status(201).json({ comment:{ id,authorId:req.user.id,name:req.user.display_name,text:body,time:now() } });
  } catch (e) { apiError(res, e, "ثبت نظر انجام نشد."); }
});

app.get("/api/dm/conversations", requireAuth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.id,c.last_message_at,
        u.id AS other_id,u.username AS other_username,u.display_name AS other_name,u.avatar AS other_avatar,u.verified AS other_verified,
        (SELECT body FROM dm_messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS last_message,
        (SELECT COUNT(*)::int FROM dm_messages m WHERE m.conversation_id=c.id AND m.sender_id<>$1 AND m.read_at IS NULL AND m.deleted_at IS NULL) AS unread_count
      FROM dm_conversations c
      JOIN users u ON u.id=CASE WHEN c.user_a_id=$1 THEN c.user_b_id ELSE c.user_a_id END
      WHERE (c.user_a_id=$1 OR c.user_b_id=$1)
        AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))
      ORDER BY c.last_message_at DESC LIMIT 100`, [req.user.id]);
    res.json({ conversations: result.rows.map(r => ({ id: r.id, lastMessageAt: Number(r.last_message_at), lastMessage: r.last_message || "", unreadCount: Number(r.unread_count), user: { id: r.other_id, handle: r.other_username, name: r.other_name, avatar: r.other_avatar || "", verified: !!r.other_verified } })) });
  } catch (e) { apiError(res, e, "دریافت گفتگوها انجام نشد."); }
});

app.post("/api/dm/conversations", requireAuth, writeLimiter, async (req, res) => {
  const username = cleanText(req.body.username, 24).toLowerCase().replace(/^@/, "");
  if (!validUsername(username)) return res.status(400).json({ error: "شناسه کاربری معتبر نیست." });
  try {
    const target = await pool.query("SELECT id,username,display_name,avatar,verified,is_banned FROM users WHERE username=$1", [username]);
    if (!target.rowCount || target.rows[0].is_banned) return res.status(404).json({ error: "کاربر پیدا نشد." });
    const other = target.rows[0];
    if (other.id === req.user.id) return res.status(400).json({ error: "نمی‌توانی با خودت گفتگو بسازی." });
    const blocked = await pool.query("SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)", [req.user.id, other.id]);
    if (blocked.rowCount) return res.status(403).json({ error: "به دلیل تنظیمات مسدودسازی، شروع گفتگو ممکن نیست." });
    const [a, b] = [req.user.id, other.id].sort();
    const id = "dm_" + randomUUID();
    const inserted = await pool.query(`INSERT INTO dm_conversations(id,user_a_id,user_b_id,created_at,last_message_at)
      VALUES($1,$2,$3,$4,$4) ON CONFLICT(user_a_id,user_b_id) DO NOTHING RETURNING id`, [id, a, b, now()]);
    const found = inserted.rowCount ? id : (await pool.query("SELECT id FROM dm_conversations WHERE user_a_id=$1 AND user_b_id=$2", [a, b])).rows[0].id;
    res.status(inserted.rowCount ? 201 : 200).json({ conversation: { id: found, user: { id: other.id, handle: other.username, name: other.display_name, avatar: other.avatar || "", verified: !!other.verified } } });
  } catch (e) { apiError(res, e, "شروع گفتگو انجام نشد."); }
});

async function getDmParticipant(conversationId, userId) {
  const result = await pool.query("SELECT id,user_a_id,user_b_id FROM dm_conversations WHERE id=$1 AND (user_a_id=$2 OR user_b_id=$2)", [conversationId, userId]);
  return result.rows[0] || null;
}
app.get("/api/dm/conversations/:id/messages", requireAuth, async (req, res) => {
  try {
    const conversation = await getDmParticipant(req.params.id, req.user.id);
    if (!conversation) return res.status(404).json({ error: "گفتگو پیدا نشد." });
    const otherId = conversation.user_a_id === req.user.id ? conversation.user_b_id : conversation.user_a_id;
    const blocked = await pool.query("SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)", [req.user.id, otherId]);
    if (blocked.rowCount) return res.status(403).json({ error: "این گفتگو در دسترس نیست." });
    await pool.query("UPDATE dm_messages SET read_at=$1 WHERE conversation_id=$2 AND sender_id<>$3 AND read_at IS NULL AND deleted_at IS NULL", [now(), conversation.id, req.user.id]);
    io.to("user:" + otherId).emit("dm:read", { conversationId: conversation.id, readerId: req.user.id, readAt: now() });
    const before = Number(req.query.before) || now() + 1;
    const result = await pool.query(`SELECT m.id,m.sender_id,m.body,m.created_at,m.read_at,m.deleted_at,u.display_name
      FROM dm_messages m JOIN users u ON u.id=m.sender_id
      WHERE m.conversation_id=$1 AND m.created_at<$2
      ORDER BY m.created_at DESC LIMIT 50`, [conversation.id, before]);
    res.json({ messages: result.rows.reverse().map(m => ({ id: m.id, senderId: m.sender_id, senderName: m.display_name, text: m.deleted_at ? "این پیام حذف شده است." : m.body, time: Number(m.created_at), readAt: m.read_at ? Number(m.read_at) : null, deleted: !!m.deleted_at })) });
  } catch (e) { apiError(res, e, "دریافت پیام‌ها انجام نشد."); }
});
app.post("/api/dm/conversations/:id/messages", requireAuth, dmMessageLimiter, async (req, res) => {
  const body = cleanText(req.body.text, 2000);
  if (!body) return res.status(400).json({ error: "پیام خالی است." });
  try {
    const conversation = await getDmParticipant(req.params.id, req.user.id);
    if (!conversation) return res.status(404).json({ error: "گفتگو پیدا نشد." });
    const otherId = conversation.user_a_id === req.user.id ? conversation.user_b_id : conversation.user_a_id;
    const blocked = await pool.query("SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)", [req.user.id, otherId]);
    if (blocked.rowCount) return res.status(403).json({ error: "ارسال پیام در این گفتگو مجاز نیست." });
    const id = "dmmsg_" + randomUUID();
    const created = now();
    const inserted = await pool.query("INSERT INTO dm_messages(id,conversation_id,sender_id,body,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id,created_at", [id, conversation.id, req.user.id, body, created]);
    await pool.query("UPDATE dm_conversations SET last_message_at=$1 WHERE id=$2", [created, conversation.id]);
    const message = { id, conversationId: conversation.id, senderId: req.user.id, senderName: req.user.display_name, text: body, time: Number(inserted.rows[0].created_at), readAt: null, deleted: false };
    io.to("user:" + otherId).emit("dm:new-message", message);
    io.to("user:" + req.user.id).emit("dm:sent", message);
    res.status(201).json({ message });
  } catch (e) { apiError(res, e, "ارسال پیام انجام نشد."); }
});
app.delete("/api/dm/messages/:id", requireAuth, async (req, res) => {
  try {
    const result = await pool.query("UPDATE dm_messages SET deleted_at=$1,body='' WHERE id=$2 AND sender_id=$3 AND deleted_at IS NULL RETURNING conversation_id", [now(), req.params.id, req.user.id]);
    if (!result.rowCount) return res.status(404).json({ error: "پیام پیدا نشد یا اجازه حذف آن را نداری." });
    const deleted = { id: req.params.id, conversationId: result.rows[0].conversation_id };
    const conv = await pool.query("SELECT user_a_id,user_b_id FROM dm_conversations WHERE id=$1", [deleted.conversationId]);
    for (const id of [conv.rows[0].user_a_id, conv.rows[0].user_b_id]) io.to("user:" + id).emit("dm:message-deleted", deleted);
    res.json({ ok: true });
  } catch (e) { apiError(res, e, "حذف پیام انجام نشد."); }
});
app.put("/api/users/:id/follow", requireAuth, writeLimiter, async (req, res) => {
  const targetId = String(req.params.id || "");
  if (!targetId || targetId === req.user.id) return res.status(400).json({ error: "نمی‌توانی خودت را دنبال کنی." });
  if (typeof req.body.following !== "boolean") return res.status(400).json({ error: "وضعیت دنبال‌کردن معتبر نیست." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query("SELECT id,is_banned FROM users WHERE id=$1 FOR SHARE", [targetId]);
    if (!target.rowCount || target.rows[0].is_banned) { await client.query("ROLLBACK"); return res.status(404).json({ error: "کاربر پیدا نشد." }); }
    const blocked = await client.query("SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)", [req.user.id, targetId]);
    if (blocked.rowCount) { await client.query("ROLLBACK"); return res.status(403).json({ error: "به دلیل تنظیمات مسدودسازی، دنبال‌کردن ممکن نیست." }); }
    if (req.body.following) await client.query("INSERT INTO follows(user_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [req.user.id, targetId]);
    else await client.query("DELETE FROM follows WHERE user_id=$1 AND target_id=$2", [req.user.id, targetId]);
    const [targetFollowers, myFollowing] = await Promise.all([
      client.query("SELECT COUNT(*)::int AS count FROM follows WHERE target_id=$1", [targetId]),
      client.query("SELECT COUNT(*)::int AS count FROM follows WHERE user_id=$1", [req.user.id])
    ]);
    await client.query("COMMIT");
    res.json({ following: req.body.following, targetFollowers: Number(targetFollowers.rows[0].count), followingCount: Number(myFollowing.rows[0].count) });
  } catch (e) { await client.query("ROLLBACK"); apiError(res, e, "تغییر دنبال‌کردن انجام نشد."); }
  finally { client.release(); }
});

app.post("/api/users/:id/block", requireAuth, writeLimiter, async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: "نمی‌توانی خودت را مسدود کنی." });
  try {
    await pool.query("INSERT INTO user_blocks(blocker_id,blocked_id,created_at) SELECT $1,id,$3 FROM users WHERE id=$2 ON CONFLICT DO NOTHING", [req.user.id, req.params.id, now()]);
    res.json({ ok: true });
  } catch (e) { apiError(res, e, "مسدودسازی انجام نشد."); }
});
app.delete("/api/users/:id/block", requireAuth, async (req, res) => {
  try { await pool.query("DELETE FROM user_blocks WHERE blocker_id=$1 AND blocked_id=$2", [req.user.id, req.params.id]); res.json({ ok: true }); }
  catch (e) { apiError(res, e, "رفع مسدودسازی انجام نشد."); }
});

app.post("/api/reports", requireAuth, writeLimiter, async (req, res) => {
  const targetType = ["post", "story", "user", "dm_message", "room"].includes(req.body.targetType) ? req.body.targetType : "";
  const targetId = cleanText(req.body.targetId, 120);
  const reason = cleanText(req.body.reason, 500);
  if (!targetType || !targetId || reason.length < 5) return res.status(400).json({ error: "نوع، شناسه و دلیل گزارش را کامل کن." });
  try {
    if (targetType === "dm_message") {
      const message = await pool.query(`SELECT m.sender_id,c.user_a_id,c.user_b_id FROM dm_messages m JOIN dm_conversations c ON c.id=m.conversation_id WHERE m.id=$1`, [targetId]);
      if (!message.rowCount || ![message.rows[0].sender_id,message.rows[0].user_a_id,message.rows[0].user_b_id].includes(req.user.id)) return res.status(404).json({ error: "پیام قابل گزارش پیدا نشد." });
    }
    const id = "report_" + randomUUID();
    await pool.query("INSERT INTO content_reports(id,reporter_id,target_type,target_id,reason,created_at) VALUES($1,$2,$3,$4,$5,$6)", [id, req.user.id, targetType, targetId, reason, now()]);
    res.status(201).json({ ok: true, id });
  } catch (e) { apiError(res, e, "ثبت گزارش انجام نشد."); }
});

app.get("/api/support/tickets", requireAuth, async (req, res) => {
  try {
    const staff = ["owner", "support"].includes(req.user.role);
    const result = await pool.query(`SELECT t.id,t.user_id,t.subject,t.category,t.status,t.created_at,t.updated_at,u.username,u.display_name,
      (SELECT body FROM support_ticket_messages m WHERE m.ticket_id=t.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
      FROM support_tickets t JOIN users u ON u.id=t.user_id ${staff ? "" : "WHERE t.user_id=$1"}
      ORDER BY t.updated_at DESC LIMIT 100`, staff ? [] : [req.user.id]);
    res.json({ tickets: result.rows.map(t => ({ id: t.id, userId: t.user_id, username: t.username, userName: t.display_name, subject: t.subject, category: t.category, status: t.status, createdAt: Number(t.created_at), updatedAt: Number(t.updated_at), lastMessage: t.last_message || "" })) });
  } catch (e) { apiError(res, e, "دریافت تیکت‌ها انجام نشد."); }
});
app.post("/api/support/tickets", requireAuth, writeLimiter, async (req, res) => {
  const subject = cleanText(req.body.subject, 100);
  const body = cleanText(req.body.message, 2000);
  const category = ["technical", "report", "verification", "rank", "other"].includes(req.body.category) ? req.body.category : "other";
  if (subject.length < 3 || body.length < 5) return res.status(400).json({ error: "عنوان و متن درخواست را کامل بنویس." });
  const client = await pool.connect();
  try {
    const id = "ticket_" + randomUUID(), stamp = now();
    await client.query("BEGIN");
    await client.query("INSERT INTO support_tickets(id,user_id,subject,category,status,created_at,updated_at) VALUES($1,$2,$3,$4,'pending',$5,$5)", [id, req.user.id, subject, category, stamp]);
    await client.query("INSERT INTO support_ticket_messages(id,ticket_id,sender_id,body,created_at,is_staff) VALUES($1,$2,$3,$4,$5,false)", ["ticketmsg_" + randomUUID(), id, req.user.id, body, stamp]);
    await client.query("COMMIT");
    res.status(201).json({ ok: true, id });
  } catch (e) { await client.query("ROLLBACK"); apiError(res, e, "ساخت تیکت انجام نشد."); }
  finally { client.release(); }
});
app.get("/api/support/tickets/:id", requireAuth, async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM support_tickets WHERE id=$1", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "تیکت پیدا نشد." });
    const ticket = result.rows[0];
    if (ticket.user_id !== req.user.id && !["owner", "support"].includes(req.user.role)) return res.status(403).json({ error: "اجازه مشاهده این تیکت را نداری." });
    const messages = await pool.query("SELECT m.id,m.sender_id,m.body,m.created_at,m.is_staff,u.display_name FROM support_ticket_messages m JOIN users u ON u.id=m.sender_id WHERE m.ticket_id=$1 ORDER BY m.created_at", [ticket.id]);
    res.json({ ticket: { id: ticket.id, userId: ticket.user_id, subject: ticket.subject, category: ticket.category, status: ticket.status, createdAt: Number(ticket.created_at) }, messages: messages.rows.map(m => ({ id: m.id, senderId: m.sender_id, name: m.display_name, text: m.body, time: Number(m.created_at), isStaff: !!m.is_staff })) });
  } catch (e) { apiError(res, e, "دریافت تیکت انجام نشد."); }
});
app.post("/api/support/tickets/:id/messages", requireAuth, writeLimiter, async (req, res) => {
  const body = cleanText(req.body.message, 2000);
  if (body.length < 1) return res.status(400).json({ error: "متن پاسخ خالی است." });
  try {
    const found = await pool.query("SELECT user_id,status FROM support_tickets WHERE id=$1", [req.params.id]);
    if (!found.rowCount) return res.status(404).json({ error: "تیکت پیدا نشد." });
    const staff = ["owner", "support"].includes(req.user.role);
    if (found.rows[0].user_id !== req.user.id && !staff) return res.status(403).json({ error: "اجازه پاسخ به این تیکت را نداری." });
    if (found.rows[0].status === "closed") return res.status(409).json({ error: "این تیکت بسته شده است." });
    const stamp = now();
    await pool.query("INSERT INTO support_ticket_messages(id,ticket_id,sender_id,body,created_at,is_staff) VALUES($1,$2,$3,$4,$5,$6)", ["ticketmsg_" + randomUUID(), req.params.id, req.user.id, body, stamp, staff]);
    await pool.query("UPDATE support_tickets SET status=$1,updated_at=$2 WHERE id=$3", [staff ? "answered" : "in_progress", stamp, req.params.id]);
    res.status(201).json({ ok: true });
  } catch (e) { apiError(res, e, "ارسال پاسخ انجام نشد."); }
});
app.patch("/api/support/tickets/:id", requireAuth, requireSupport, async (req, res) => {
  const status = ["pending", "in_progress", "answered", "closed"].includes(req.body.status) ? req.body.status : "";
  if (!status) return res.status(400).json({ error: "وضعیت تیکت معتبر نیست." });
  try { const result = await pool.query("UPDATE support_tickets SET status=$1,updated_at=$2 WHERE id=$3 RETURNING id", [status, now(), req.params.id]); if (!result.rowCount) return res.sendStatus(404); await writeAudit(req.user.id, "ticket_status", "ticket", req.params.id, status); res.json({ ok: true }); }
  catch (e) { apiError(res, e, "تغییر وضعیت تیکت انجام نشد."); }
});

app.get("/api/requests", requireAuth, async (req, res) => {
  try { const rows = await pool.query("SELECT id,request_type,requested_role,reason,status,created_at,reviewed_at FROM account_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30", [req.user.id]); res.json({ requests: rows.rows.map(r => ({ id:r.id,type:r.request_type,role:r.requested_role,reason:r.reason,status:r.status,createdAt:Number(r.created_at),reviewedAt:r.reviewed_at?Number(r.reviewed_at):null })) }); }
  catch (e) { apiError(res, e, "دریافت درخواست‌ها انجام نشد."); }
});
app.post("/api/requests", requireAuth, writeLimiter, async (req, res) => {
  const type = ["verification", "role"].includes(req.body.type) ? req.body.type : "";
  const role = ["administrator", "moderator", "support"].includes(req.body.role) ? req.body.role : null;
  const reason = cleanText(req.body.reason, 1000);
  if (!type || reason.length < 20 || (type === "role" && !role)) return res.status(400).json({ error: "نوع درخواست و دلیل حداقل ۲۰ نویسه‌ای لازم است." });
  if (type === "verification" && req.user.verified) return res.status(409).json({ error: "حسابت از قبل تیک آبی دارد." });
  try {
    const pending = await pool.query("SELECT 1 FROM account_requests WHERE user_id=$1 AND request_type=$2 AND status='pending'", [req.user.id, type]);
    if (pending.rowCount) return res.status(409).json({ error: "برای این نوع درخواست، یک درخواست در حال بررسی داری." });
    const id = "request_" + randomUUID();
    await pool.query("INSERT INTO account_requests(id,user_id,request_type,requested_role,reason,created_at) VALUES($1,$2,$3,$4,$5,$6)", [id, req.user.id, type, role, reason, now()]);
    res.status(201).json({ ok: true, id });
  } catch (e) { apiError(res, e, "ثبت درخواست انجام نشد."); }
});

app.get("/api/admin/overview", requireAuth, requireRole("owner", "administrator", "moderator", "support"), async (req, res) => {
  try {
    const [users, posts, rooms, tickets, reports, requests] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS c FROM users WHERE is_banned=false"),
      pool.query("SELECT COUNT(*)::int AS c FROM posts"),
      pool.query("SELECT COUNT(*)::int AS c FROM rooms WHERE expires_at>$1", [now()]),
      ["owner", "support"].includes(req.user.role) ? pool.query("SELECT COUNT(*)::int AS c FROM support_tickets WHERE status<>'closed'") : { rows:[{c:null}] },
      ["owner", "administrator", "moderator"].includes(req.user.role) ? pool.query("SELECT COUNT(*)::int AS c FROM content_reports WHERE status IN ('open','reviewing')") : { rows:[{c:null}] },
      req.user.role === "owner" ? pool.query("SELECT COUNT(*)::int AS c FROM account_requests WHERE status='pending'") : { rows:[{c:null}] }
    ]);
    res.json({ stats: { users: users.rows[0].c, posts: posts.rows[0].c, rooms: rooms.rows[0].c, openTickets: tickets.rows[0].c, openReports: reports.rows[0].c, pendingRequests: requests.rows[0].c }, role: req.user.role });
  } catch (e) { apiError(res, e, "آمار پنل مدیریت دریافت نشد."); }
});
app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  try {
    const q = cleanText(req.query.q, 80);
    const result = await pool.query(`SELECT u.id,u.username,u.display_name,u.role,u.verified,u.is_banned,u.banned_until,u.created_at,
      (SELECT COUNT(*)::int FROM follows f WHERE f.target_id=u.id) AS followers_count,
      (SELECT COUNT(*)::int FROM follows f WHERE f.user_id=u.id) AS following_count
      FROM users u WHERE ($1='' OR u.username ILIKE $2 OR u.display_name ILIKE $2) ORDER BY u.created_at DESC LIMIT 100`, [q, `%${q}%`]);
    res.json({ users: result.rows.map(u => ({ id:u.id,handle:u.username,name:u.display_name,role:u.role,verified:!!u.verified,banned:!!u.is_banned,bannedUntil:u.banned_until?Number(u.banned_until):null,followers:Number(u.followers_count),following:Number(u.following_count),createdAt:Number(u.created_at) })) });
  } catch (e) { apiError(res, e, "فهرست کاربران دریافت نشد."); }
});
app.patch("/api/admin/users/:id/ban", requireAuth, requireModerator, async (req, res) => {
  if (typeof req.body.banned !== "boolean") return res.status(400).json({ error: "وضعیت مسدودسازی معتبر نیست." });
  const banned = req.body.banned;
  const reason = cleanText(req.body.reason, 240);
  if (banned && reason.length < 5) return res.status(400).json({ error: "برای مسدودسازی باید دلیل کوتاهی ثبت شود." });
  const requestedDurationHours = Math.max(0, Math.min(24 * 365, Number(req.body.durationHours) || 0));
  const durationHours = req.user.role === "moderator" ? Math.min(requestedDurationHours || 24, 24) : requestedDurationHours;
  try {
    const target = await pool.query("SELECT id,role FROM users WHERE id=$1", [req.params.id]);
    if (!target.rowCount) return res.sendStatus(404);
    if (target.rows[0].role === "owner" || (req.user.role !== "owner" && target.rows[0].role !== "user")) return res.status(403).json({ error: "این رتبه را نمی‌توانی مسدود کنی." });
    const until = banned && durationHours ? now() + durationHours * 60 * 60 * 1000 : null;
    await pool.query("UPDATE users SET is_banned=$1,banned_until=$2,ban_reason=$3 WHERE id=$4", [banned, until, banned ? reason : "", req.params.id]);
    await writeAudit(req.user.id, banned ? "user_banned" : "user_unbanned", "user", req.params.id, reason);
    if (banned) io.in("user:" + req.params.id).disconnectSockets(true);
    res.json({ ok:true });
  } catch (e) { apiError(res, e, "تغییر وضعیت کاربر انجام نشد."); }
});
app.patch("/api/admin/users/:id/role", requireAuth, requireOwner, async (req, res) => {
  const role = ["user", "administrator", "moderator", "support"].includes(req.body.role) ? req.body.role : "";
  if (!role) return res.status(400).json({ error: "رتبه انتخابی معتبر نیست." });
  try {
    const target = await pool.query("SELECT id,username,role FROM users WHERE id=$1", [req.params.id]);
    if (!target.rowCount) return res.sendStatus(404);
    if (target.rows[0].username === OWNER_USERNAME || target.rows[0].role === "owner") return res.status(403).json({ error: "مالک اصلی قابل تغییر یا عزل نیست." });
    await pool.query("UPDATE users SET role=$1 WHERE id=$2", [role, req.params.id]);
    await writeAudit(req.user.id, "role_changed", "user", req.params.id, role);
    res.json({ ok:true, role });
  } catch (e) { apiError(res, e, "تغییر رتبه انجام نشد."); }
});
app.get("/api/admin/requests", requireAuth, requireOwner, async (_req, res) => {
  try {
    const rows = await pool.query(`SELECT r.id,r.request_type,r.requested_role,r.reason,r.status,r.created_at,u.id AS user_id,u.username,u.display_name
      FROM account_requests r JOIN users u ON u.id=r.user_id ORDER BY CASE WHEN r.status='pending' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 150`);
    res.json({ requests: rows.rows.map(r => ({ id:r.id,type:r.request_type,role:r.requested_role,reason:r.reason,status:r.status,createdAt:Number(r.created_at),user:{id:r.user_id,handle:r.username,name:r.display_name} })) });
  } catch (e) { apiError(res, e, "درخواست‌ها دریافت نشدند."); }
});
app.patch("/api/admin/requests/:id", requireAuth, requireOwner, async (req, res) => {
  const decision = req.body.decision === "approve" ? "approved" : req.body.decision === "reject" ? "rejected" : "";
  if (!decision) return res.status(400).json({ error: "تصمیم معتبر نیست." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT * FROM account_requests WHERE id=$1 FOR UPDATE", [req.params.id]);
    if (!found.rowCount) { await client.query("ROLLBACK"); return res.sendStatus(404); }
    const request = found.rows[0];
    if (request.status !== "pending") { await client.query("ROLLBACK"); return res.status(409).json({ error: "این درخواست قبلاً بررسی شده است." }); }
    if (decision === "approved" && request.request_type === "verification") await client.query("UPDATE users SET verified=true WHERE id=$1", [request.user_id]);
    if (decision === "approved" && request.request_type === "role" && ["administrator","moderator","support"].includes(request.requested_role)) await client.query("UPDATE users SET role=$1 WHERE id=$2 AND username<>$3", [request.requested_role, request.user_id, OWNER_USERNAME]);
    await client.query("UPDATE account_requests SET status=$1,reviewed_at=$2,reviewed_by=$3 WHERE id=$4", [decision, now(), req.user.id, request.id]);
    await client.query("INSERT INTO admin_audit_logs(id,actor_id,action,target_type,target_id,reason,created_at) VALUES($1,$2,$3,'account_request',$4,$5,$6)", ["audit_"+randomUUID(), req.user.id, "request_"+decision, request.id, request.request_type+":"+(request.requested_role||""), now()]);
    await client.query("COMMIT"); res.json({ ok:true });
  } catch (e) { await client.query("ROLLBACK"); apiError(res, e, "بررسی درخواست انجام نشد."); }
  finally { client.release(); }
});
app.get("/api/admin/reports", requireAuth, requireModerator, async (_req, res) => {
  try {
    const rows = await pool.query(`SELECT r.*,u.username,u.display_name,
        p.body AS post_body,p.image AS post_image,
        story.body AS story_body,story.image AS story_image,
        target_user.username AS target_username,target_user.display_name AS target_display_name,
        room.name AS room_name
      FROM content_reports r
      JOIN users u ON u.id=r.reporter_id
      LEFT JOIN posts p ON r.target_type='post' AND p.id=r.target_id
      LEFT JOIN stories story ON r.target_type='story' AND story.id=r.target_id
      LEFT JOIN users target_user ON r.target_type='user' AND target_user.id=r.target_id
      LEFT JOIN rooms room ON r.target_type='room' AND room.id=r.target_id
      WHERE (r.target_type<>'dm_message' OR $1='owner')
      ORDER BY CASE WHEN r.status='open' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 150`, [req.user.role]);
    res.json({ reports: rows.rows.map(r => ({ id:r.id,reporter:{handle:r.username,name:r.display_name},targetType:r.target_type,targetId:r.target_id,
      targetSummary:r.target_type==='post'?(r.post_body|| (r.post_image?'پست دارای تصویر':'پست حذف شده')):r.target_type==='story'?(r.story_body|| (r.story_image?'استوری دارای تصویر':'استوری حذف شده')):r.target_type==='user'?(r.target_username?'@'+r.target_username+' · '+r.target_display_name:'کاربر حذف شده'):r.target_type==='room'?(r.room_name||'اتاق حذف شده'):'پیام خصوصی گزارش‌شده',
      reason:r.reason,status:r.status,createdAt:Number(r.created_at) })) });
  } catch (e) { apiError(res, e, "گزارش‌ها دریافت نشدند."); }
});
app.patch("/api/admin/reports/:id", requireAuth, requireModerator, async (req, res) => {
  const status = ["reviewing","resolved","dismissed"].includes(req.body.status) ? req.body.status : "";
  if (!status) return res.status(400).json({ error: "وضعیت گزارش معتبر نیست." });
  try {
    const found = await pool.query("SELECT id,target_type FROM content_reports WHERE id=$1", [req.params.id]);
    if (!found.rowCount) return res.sendStatus(404);
    if (found.rows[0].target_type === "dm_message" && req.user.role !== "owner") return res.status(403).json({ error: "گزارش پیام خصوصی فقط برای Owner قابل بررسی است." });
    const result = await pool.query("UPDATE content_reports SET status=$1,reviewed_by=$2,reviewed_at=$3 WHERE id=$4 RETURNING id", [status, req.user.id, now(), req.params.id]);
    if (!result.rowCount) return res.sendStatus(404);
    await writeAudit(req.user.id,"report_updated","report",req.params.id,status);
    res.json({ ok:true });
  } catch (e) { apiError(res, e, "به‌روزرسانی گزارش انجام نشد."); }
});
app.delete("/api/admin/posts/:id", requireAuth, requireAdmin, async (req, res) => {
  try { const result = await pool.query("DELETE FROM posts WHERE id=$1 RETURNING id", [req.params.id]); if (!result.rowCount) return res.sendStatus(404); await writeAudit(req.user.id,"post_deleted","post",req.params.id,"حذف توسط مدیر"); res.json({ ok:true }); }
  catch (e) { apiError(res, e, "حذف پست انجام نشد."); }
});
app.delete("/api/admin/stories/:id", requireAuth, requireAdmin, async (req, res) => {
  try { const result = await pool.query("DELETE FROM stories WHERE id=$1 RETURNING id", [req.params.id]); if (!result.rowCount) return res.sendStatus(404); await writeAudit(req.user.id,"story_deleted","story",req.params.id,"حذف استوری گزارش‌شده توسط مدیر"); res.json({ ok:true }); }
  catch (e) { apiError(res, e, "حذف استوری انجام نشد."); }
});
app.get("/api/admin/audit", requireAuth, requireOwner, async (_req, res) => {
  try { const rows = await pool.query("SELECT a.id,a.action,a.target_type,a.target_id,a.reason,a.created_at,u.username FROM admin_audit_logs a JOIN users u ON u.id=a.actor_id ORDER BY a.created_at DESC LIMIT 200"); res.json({ logs:rows.rows.map(r=>({id:r.id,action:r.action,targetType:r.target_type,targetId:r.target_id,reason:r.reason,time:Number(r.created_at),actor:r.username})) }); }
  catch (e) { apiError(res, e, "گزارش مدیریتی دریافت نشد."); }
});
app.get("/api/admin/dm/conversations", requireAuth, requireOwner, async (req, res) => {
  try {
    const q = cleanText(req.query.q, 60);
    const rows = await pool.query(`SELECT c.id,c.last_message_at,a.username AS a_username,a.display_name AS a_name,b.username AS b_username,b.display_name AS b_name,
      (SELECT COUNT(*)::int FROM dm_messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL) AS message_count
      FROM dm_conversations c JOIN users a ON a.id=c.user_a_id JOIN users b ON b.id=c.user_b_id
      WHERE ($1='' OR a.username ILIKE $2 OR b.username ILIKE $2 OR a.display_name ILIKE $2 OR b.display_name ILIKE $2)
      ORDER BY c.last_message_at DESC LIMIT 100`, [q, `%${q}%`]);
    res.json({ conversations:rows.rows.map(r=>({id:r.id,lastMessageAt:Number(r.last_message_at),a:{username:r.a_username,name:r.a_name},b:{username:r.b_username,name:r.b_name},messageCount:Number(r.message_count)})) });
  } catch (e) { apiError(res, e, "فهرست گفتگوها دریافت نشد."); }
});
app.get("/api/admin/dm/conversations/:id/messages", requireAuth, requireOwner, async (req, res) => {
  const reason = cleanText(req.query.reason, 500);
  if (reason.length < 12) return res.status(400).json({ error: "برای مشاهده گفتگو باید دلیل بررسی را حداقل در ۱۲ نویسه بنویسی." });
  try {
    const found = await pool.query("SELECT id FROM dm_conversations WHERE id=$1", [req.params.id]);
    if (!found.rowCount) return res.sendStatus(404);
    await writeAudit(req.user.id,"private_chat_viewed","dm_conversation",req.params.id,reason);
    const rows = await pool.query("SELECT m.id,m.sender_id,m.body,m.created_at,m.read_at,m.deleted_at,u.username,u.display_name FROM dm_messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=$1 ORDER BY m.created_at DESC LIMIT 100", [req.params.id]);
    res.json({ messages:rows.rows.reverse().map(m=>({id:m.id,senderId:m.sender_id,handle:m.username,name:m.display_name,text:m.deleted_at?"این پیام حذف شده است.":m.body,time:Number(m.created_at),readAt:m.read_at?Number(m.read_at):null,deleted:!!m.deleted_at})) });
  } catch (e) { apiError(res, e, "مشاهده گفتگو انجام نشد."); }
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"], dotfiles: "deny" }));
app.get("*path", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "مسیر API پیدا نشد." });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ---- Socket.IO: realtime text chat + WebRTC signaling ----
const presence = new Map(); // roomId -> Map(userId -> { user, sockets:Set, micOn })

function removeRoomPresence(roomId, event = "deleted") {
  const roomName = "room:" + roomId;
  io.to(roomName).emit(event === "deleted" ? "room:deleted" : "room:expired", { roomId });
  const group = presence.get(roomId);
  if (group) {
    for (const entry of group.values()) for (const socketId of entry.sockets) {
      const connectedSocket = io.sockets.sockets.get(socketId);
      if (connectedSocket) { connectedSocket.data.roomId = ""; connectedSocket.data.roomType = ""; connectedSocket.leave(roomName); }
    }
    presence.delete(roomId);
  }
}

async function cleanupExpiredRooms() {
  const removed = await pool.query("DELETE FROM rooms WHERE expires_at <= $1 RETURNING id", [now()]);
  for (const row of removed.rows) removeRoomPresence(row.id, "expired");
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
    const result = await pool.query("SELECT id,username,display_name,role,is_banned,banned_until FROM users WHERE id=$1", [decoded.sub]);
    if (!result.rowCount || (result.rows[0].is_banned && (!result.rows[0].banned_until || Number(result.rows[0].banned_until) > now()))) return next(new Error("unauthorized"));
    socket.user = result.rows[0]; next();
  } catch { next(new Error("unauthorized")); }
});

io.on("connection", socket => {
  socket.join("user:" + socket.user.id);
  socket.on("room:join", async ({ roomId, inviteToken = "" } = {}, ack = () => {}) => {
    try {
      const result = await pool.query("SELECT id,name,type,owner_id,created_at,expires_at,is_private,invite_token_hash FROM rooms WHERE id=$1", [String(roomId || "")]);
      if (!result.rowCount) return ack({ ok: false, error: "اتاق پیدا نشد." });
      const room = result.rows[0];
      if (Number(room.expires_at) <= now()) {
        await cleanupExpiredRooms();
        return ack({ ok: false, error: "۲۴ ساعت اتاق تمام شده و این اتاق حذف شده است." });
      }
      let shouldAddRoomMember = false;
      if (room.is_private && room.owner_id !== socket.user.id) {
        const membership = await pool.query("SELECT 1 FROM room_members WHERE room_id=$1 AND user_id=$2", [room.id, socket.user.id]);
        if (!membership.rowCount && hashInviteToken(inviteToken) !== room.invite_token_hash) {
          return ack({ ok: false, error: "برای ورود به این روم خصوصی، لینک دعوت معتبر لازم است." });
        }
        shouldAddRoomMember = !membership.rowCount;
      }
      const alreadyHere = presence.get(room.id)?.has(socket.user.id);
      const voiceLimit = 8;
      const textLimit = 30;
      const currentCount = presence.get(room.id)?.size || 0;
      const maxMembers = room.type === "voice" ? voiceLimit : textLimit;
      if (!alreadyHere && currentCount >= maxMembers) return ack({ ok: false, error: room.type === "voice" ? "اتاق صوتی پر است (حداکثر ۸ نفر)." : "اتاق متنی پر است (حداکثر ۳۰ نفر)." });
      if (shouldAddRoomMember) await pool.query("INSERT INTO room_members(room_id,user_id,joined_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [room.id, socket.user.id, now()]);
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
      ack({ ok: true, room: { id: room.id, name: room.name, type: room.type, owner: room.owner_id, isPrivate: !!room.is_private, createdAt: Number(room.created_at), expiresAt: Number(room.expires_at) }, messages: formatted, members });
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
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'user'");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_until BIGINT");
  await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_reason VARCHAR(240) NOT NULL DEFAULT ''");
  await pool.query("ALTER TABLE users ADD CONSTRAINT users_role_allowed CHECK (role IN ('user','owner','administrator','moderator','support')) NOT VALID").catch(() => {});
  await pool.query("ALTER TABLE rooms ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE rooms ADD COLUMN IF NOT EXISTS invite_token_hash TEXT");
  await pool.query("CREATE INDEX IF NOT EXISTS room_members_user_idx ON room_members(user_id,room_id)");
  await pool.query("UPDATE users SET role='user' WHERE role='owner' AND username<>$1", [OWNER_USERNAME]);
  await pool.query("UPDATE users SET role='owner',display_name='BMP' WHERE username=$1", [OWNER_USERNAME]);
  const ownerCheck = await pool.query("SELECT id FROM users WHERE username=$1 AND role='owner'", [OWNER_USERNAME]);
  if (!ownerCheck.rowCount) console.warn(`Owner account @${OWNER_USERNAME} was not found. Keep registration closed until the existing owner account is restored or provisioned securely in the database.`);
  await pool.query("ALTER TABLE rooms ADD CONSTRAINT rooms_invite_hash_required CHECK ((is_private=false) OR invite_token_hash IS NOT NULL) NOT VALID").catch(() => {});
  await pool.query("ALTER TABLE content_reports DROP CONSTRAINT IF EXISTS content_reports_target_type_check");
  await pool.query("ALTER TABLE content_reports ADD CONSTRAINT content_reports_target_type_check CHECK (target_type IN ('post','story','user','dm_message','room')) NOT VALID");
  await cleanupExpiredRooms();
  const roomCleanupTimer = setInterval(() => {
    cleanupExpiredRooms().catch(error => console.error("Room cleanup failed:", error));
  }, 5 * 60 * 1000);
  roomCleanupTimer.unref?.();
  server.listen(PORT, "0.0.0.0", () => console.log(`SocialNetwork listening on ${PORT}`));
}
start().catch(error => { console.error("Startup failed:", error); process.exit(1); });
