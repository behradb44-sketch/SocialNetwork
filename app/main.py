from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Generator

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import Depends, FastAPI, HTTPException, Request, Response, WebSocket, WebSocketDisconnect, status
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import (Boolean, DateTime, ForeignKey, Integer, String, Text,
                        UniqueConstraint, create_engine, desc, func, select)
from sqlalchemy.orm import DeclarativeBase, Mapped, Session as DBSession, mapped_column, relationship, sessionmaker

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def database_url() -> str:
    value = os.getenv("DATABASE_URL", "sqlite:///./socialnetwork.db")
    if value.startswith("postgres://"):
        value = value.replace("postgres://", "postgresql+psycopg://", 1)
    elif value.startswith("postgresql://"):
        value = value.replace("postgresql://", "postgresql+psycopg://", 1)
    return value


DB_URL = database_url()
connect_args = {"check_same_thread": False} if DB_URL.startswith("sqlite") else {}
engine = create_engine(DB_URL, connect_args=connect_args, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    username: Mapped[str] = mapped_column(String(24), unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String(40))
    password_hash: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class LoginSession(Base):
    __tablename__ = "login_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class Post(Base):
    __tablename__ = "posts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    body: Mapped[str] = mapped_column(String(1200))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


class Comment(Base):
    __tablename__ = "comments"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("posts.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    body: Mapped[str] = mapped_column(String(500))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Reaction(Base):
    __tablename__ = "reactions"
    __table_args__ = (UniqueConstraint("post_id", "user_id", name="uq_post_user_reaction"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("posts.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    emoji: Mapped[str] = mapped_column(String(12), default="💙")


class Story(Base):
    __tablename__ = "stories"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    body: Mapped[str] = mapped_column(String(240))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class ChatRoom(Base):
    __tablename__ = "chat_rooms"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    title: Mapped[str] = mapped_column(String(60), default="")
    is_group: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class ChatMember(Base):
    __tablename__ = "chat_members"
    __table_args__ = (UniqueConstraint("room_id", "user_id", name="uq_room_user"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("chat_rooms.id", ondelete="CASCADE"), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)


class Message(Base):
    __tablename__ = "messages"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    room_id: Mapped[int] = mapped_column(ForeignKey("chat_rooms.id", ondelete="CASCADE"), index=True)
    sender_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    body: Mapped[str] = mapped_column(String(2000))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)


Base.metadata.create_all(bind=engine)
password_hasher = PasswordHasher()

app = FastAPI(title="SocialNetwork API", version="0.1.0")
app.mount("/static", StaticFiles(directory=FRONTEND_DIR), name="static")

COOKIE_NAME = "socialnetwork_session"
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() == "true"
SESSION_DAYS = 30
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_]{3,24}$")
ALLOWED_REACTIONS = {"💙", "❤️", "😂", "👏", "🔥", "⭐"}


def get_db() -> Generator[DBSession, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def token_digest(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def session_user(request: Request, db: DBSession) -> User | None:
    token = request.cookies.get(COOKIE_NAME)
    if not token:
        return None
    row = db.scalar(select(LoginSession).where(LoginSession.token_hash == token_digest(token)))
    if not row:
        return None
    expires = row.expires_at
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires <= utcnow():
        db.delete(row)
        db.commit()
        return None
    return db.get(User, row.user_id)


def require_user(request: Request, db: DBSession = Depends(get_db)) -> User:
    user = session_user(request, db)
    if not user:
        raise HTTPException(status_code=401, detail="برای ادامه وارد حساب کاربری شو.")
    return user


def set_session_cookie(response: Response, db: DBSession, user: User) -> None:
    raw_token = secrets.token_urlsafe(40)
    db.add(LoginSession(token_hash=token_digest(raw_token), user_id=user.id,
                        expires_at=utcnow() + timedelta(days=SESSION_DAYS)))
    db.commit()
    response.set_cookie(COOKIE_NAME, raw_token, max_age=SESSION_DAYS * 86400,
                        httponly=True, secure=COOKIE_SECURE, samesite="lax", path="/")


def check_same_origin(request: Request) -> None:
    origin = request.headers.get("origin")
    if not origin:
        return
    from urllib.parse import urlparse
    if urlparse(origin).netloc.lower() != request.url.netloc.lower():
        raise HTTPException(status_code=403, detail="درخواست از مبدأ ناشناس پذیرفته نیست.")


def user_dict(user: User) -> dict:
    return {"id": user.id, "username": user.username, "display_name": user.display_name}


def iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def require_room_member(db: DBSession, room_id: int, user_id: int) -> ChatRoom:
    room = db.get(ChatRoom, room_id)
    member = db.scalar(select(ChatMember).where(ChatMember.room_id == room_id,
                                                ChatMember.user_id == user_id))
    if not room or not member:
        raise HTTPException(status_code=404, detail="گفت‌وگو پیدا نشد.")
    return room


class RegisterInput(BaseModel):
    username: str = Field(min_length=3, max_length=24)
    display_name: str = Field(min_length=2, max_length=40)
    password: str = Field(min_length=8, max_length=128)

    @field_validator("username")
    @classmethod
    def valid_username(cls, value: str) -> str:
        value = value.strip().lower()
        if not USERNAME_RE.fullmatch(value):
            raise ValueError("نام کاربری باید ۳ تا ۲۴ حرف انگلیسی، عدد یا زیرخط باشد.")
        return value

    @field_validator("display_name")
    @classmethod
    def clean_display_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("نام نمایشی نمی‌تواند خالی باشد.")
        return value


class LoginInput(BaseModel):
    username: str = Field(min_length=3, max_length=24)
    password: str = Field(min_length=1, max_length=128)


class TextInput(BaseModel):
    body: str = Field(min_length=1, max_length=1200)

    @field_validator("body")
    @classmethod
    def clean_body(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("متن نمی‌تواند خالی باشد.")
        return value


class CommentInput(BaseModel):
    body: str = Field(min_length=1, max_length=500)

    @field_validator("body")
    @classmethod
    def clean_body(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("متن پاسخ نمی‌تواند خالی باشد.")
        return value


class ReactionInput(BaseModel):
    emoji: str = "💙"


class CreateChatInput(BaseModel):
    member_usernames: list[str] = Field(default_factory=list, max_length=19)
    title: str = Field(default="", max_length=60)


class MessageInput(BaseModel):
    body: str = Field(min_length=1, max_length=2000)

    @field_validator("body")
    @classmethod
    def clean_body(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("پیام نمی‌تواند خالی باشد.")
        return value


@app.get("/", include_in_schema=False)
def home():
    return FileResponse(FRONTEND_DIR / "index.html")


@app.get("/sw.js", include_in_schema=False)
def service_worker():
    return FileResponse(FRONTEND_DIR / "sw.js", media_type="application/javascript",
                        headers={"Service-Worker-Allowed": "/"})


@app.get("/health")
def health():
    return {"status": "ok", "service": "SocialNetwork"}


@app.get("/api/auth/me")
def me(request: Request, db: DBSession = Depends(get_db)):
    user = session_user(request, db)
    return {"user": user_dict(user) if user else None}


@app.post("/api/auth/register")
def register(payload: RegisterInput, request: Request, response: Response,
             db: DBSession = Depends(get_db)):
    check_same_origin(request)
    if db.scalar(select(User).where(User.username == payload.username)):
        raise HTTPException(status_code=409, detail="این نام کاربری قبلاً انتخاب شده است.")
    user = User(username=payload.username, display_name=payload.display_name,
                password_hash=password_hasher.hash(payload.password))
    db.add(user)
    db.commit()
    db.refresh(user)
    set_session_cookie(response, db, user)
    return {"user": user_dict(user)}


@app.post("/api/auth/login")
def login(payload: LoginInput, request: Request, response: Response,
          db: DBSession = Depends(get_db)):
    check_same_origin(request)
    username = payload.username.strip().lower()
    user = db.scalar(select(User).where(User.username == username))
    if not user:
        raise HTTPException(status_code=401, detail="نام کاربری یا رمز عبور درست نیست.")
    try:
        password_hasher.verify(user.password_hash, payload.password)
    except VerifyMismatchError:
        raise HTTPException(status_code=401, detail="نام کاربری یا رمز عبور درست نیست.")
    if password_hasher.check_needs_rehash(user.password_hash):
        user.password_hash = password_hasher.hash(payload.password)
    set_session_cookie(response, db, user)
    return {"user": user_dict(user)}


@app.post("/api/auth/logout")
def logout(request: Request, response: Response, db: DBSession = Depends(get_db)):
    check_same_origin(request)
    token = request.cookies.get(COOKIE_NAME)
    if token:
        row = db.scalar(select(LoginSession).where(LoginSession.token_hash == token_digest(token)))
        if row:
            db.delete(row)
            db.commit()
    response.delete_cookie(COOKIE_NAME, path="/", httponly=True, secure=COOKIE_SECURE, samesite="lax")
    return {"ok": True}


@app.get("/api/users/search")
def search_users(q: str = "", user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    query = q.strip().lower()
    if len(query) < 2:
        return {"users": []}
    rows = db.scalars(select(User).where(User.username.like(f"%{query}%"), User.id != user.id)
                      .order_by(User.username).limit(10)).all()
    return {"users": [user_dict(row) for row in rows]}


@app.get("/api/posts")
def list_posts(user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    posts = db.scalars(select(Post).order_by(desc(Post.created_at), desc(Post.id)).limit(60)).all()
    result = []
    for post in posts:
        author = db.get(User, post.user_id)
        comments_count = db.scalar(select(func.count(Comment.id)).where(Comment.post_id == post.id)) or 0
        reactions = db.execute(select(Reaction.emoji, func.count(Reaction.id))
                                .where(Reaction.post_id == post.id).group_by(Reaction.emoji)).all()
        mine = db.scalar(select(Reaction).where(Reaction.post_id == post.id, Reaction.user_id == user.id))
        result.append({"id": post.id, "body": post.body, "created_at": iso(post.created_at),
                       "author": user_dict(author), "comments_count": comments_count,
                       "reactions": {emoji: count for emoji, count in reactions},
                       "my_reaction": mine.emoji if mine else None})
    return {"posts": result}


@app.post("/api/posts", status_code=201)
def create_post(payload: TextInput, request: Request, user: User = Depends(require_user),
                db: DBSession = Depends(get_db)):
    check_same_origin(request)
    post = Post(user_id=user.id, body=payload.body)
    db.add(post)
    db.commit()
    db.refresh(post)
    return {"post": {"id": post.id, "body": post.body, "created_at": iso(post.created_at),
                      "author": user_dict(user), "comments_count": 0, "reactions": {}, "my_reaction": None}}


@app.get("/api/posts/{post_id}/comments")
def list_comments(post_id: int, user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    if not db.get(Post, post_id):
        raise HTTPException(status_code=404, detail="نوشته پیدا نشد.")
    rows = db.scalars(select(Comment).where(Comment.post_id == post_id)
                      .order_by(Comment.created_at).limit(100)).all()
    return {"comments": [{"id": row.id, "body": row.body, "created_at": iso(row.created_at),
                           "author": user_dict(db.get(User, row.user_id))} for row in rows]}


@app.post("/api/posts/{post_id}/comments", status_code=201)
def add_comment(post_id: int, payload: CommentInput, request: Request,
                user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    check_same_origin(request)
    if not db.get(Post, post_id):
        raise HTTPException(status_code=404, detail="نوشته پیدا نشد.")
    row = Comment(post_id=post_id, user_id=user.id, body=payload.body)
    db.add(row)
    db.commit()
    db.refresh(row)
    return {"comment": {"id": row.id, "body": row.body, "created_at": iso(row.created_at),
                         "author": user_dict(user)}}


@app.post("/api/posts/{post_id}/reaction")
def toggle_reaction(post_id: int, payload: ReactionInput, request: Request,
                    user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    check_same_origin(request)
    if payload.emoji not in ALLOWED_REACTIONS:
        raise HTTPException(status_code=422, detail="این واکنش پشتیبانی نمی‌شود.")
    if not db.get(Post, post_id):
        raise HTTPException(status_code=404, detail="نوشته پیدا نشد.")
    row = db.scalar(select(Reaction).where(Reaction.post_id == post_id, Reaction.user_id == user.id))
    if row and row.emoji == payload.emoji:
        db.delete(row)
        selected = None
    elif row:
        row.emoji = payload.emoji
        selected = payload.emoji
    else:
        db.add(Reaction(post_id=post_id, user_id=user.id, emoji=payload.emoji))
        selected = payload.emoji
    db.commit()
    counts = db.execute(select(Reaction.emoji, func.count(Reaction.id))
                         .where(Reaction.post_id == post_id).group_by(Reaction.emoji)).all()
    return {"my_reaction": selected, "reactions": {emoji: count for emoji, count in counts}}


@app.get("/api/stories")
def list_stories(user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    now = utcnow()
    rows = db.scalars(select(Story).where(Story.expires_at > now)
                      .order_by(desc(Story.created_at)).limit(80)).all()
    return {"stories": [{"id": row.id, "body": row.body, "created_at": iso(row.created_at),
                          "expires_at": iso(row.expires_at), "author": user_dict(db.get(User, row.user_id)),
                          "is_mine": row.user_id == user.id} for row in rows]}


@app.post("/api/stories", status_code=201)
def create_story(payload: TextInput, request: Request, user: User = Depends(require_user),
                 db: DBSession = Depends(get_db)):
    check_same_origin(request)
    if len(payload.body) > 240:
        raise HTTPException(status_code=422, detail="استوری متنی حداکثر ۲۴۰ نویسه است.")
    now = utcnow()
    # Remove expired records opportunistically; active stories disappear from queries after 24 hours.
    db.query(Story).filter(Story.expires_at <= now).delete(synchronize_session=False)
    row = Story(user_id=user.id, body=payload.body, created_at=now, expires_at=now + timedelta(hours=24))
    db.add(row)
    db.commit()
    db.refresh(row)
    return {"story": {"id": row.id, "body": row.body, "created_at": iso(row.created_at),
                       "expires_at": iso(row.expires_at), "author": user_dict(user), "is_mine": True}}


@app.get("/api/chats")
def list_chats(user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    room_ids = db.scalars(select(ChatMember.room_id).where(ChatMember.user_id == user.id)).all()
    rooms = db.scalars(select(ChatRoom).where(ChatRoom.id.in_(room_ids)).order_by(desc(ChatRoom.id))).all() if room_ids else []
    result = []
    for room in rooms:
        members = db.scalars(select(ChatMember).where(ChatMember.room_id == room.id)).all()
        people = [db.get(User, m.user_id) for m in members]
        others = [p for p in people if p.id != user.id]
        title = room.title or (others[0].display_name if others else "گفت‌وگوی شخصی")
        last = db.scalar(select(Message).where(Message.room_id == room.id).order_by(desc(Message.id)).limit(1))
        result.append({"id": room.id, "title": title, "is_group": room.is_group,
                       "members": [user_dict(p) for p in people if p],
                       "last_message": last.body if last else "هنوز پیامی نیست"})
    return {"chats": result}


@app.post("/api/chats", status_code=201)
def create_chat(payload: CreateChatInput, request: Request, user: User = Depends(require_user),
                db: DBSession = Depends(get_db)):
    check_same_origin(request)
    names = list(dict.fromkeys(n.strip().lower() for n in payload.member_usernames if n.strip()))
    if user.username in names:
        names.remove(user.username)
    if not names:
        raise HTTPException(status_code=422, detail="حداقل نام کاربری یک نفر دیگر را وارد کن.")
    if len(names) > 19:
        raise HTTPException(status_code=422, detail="حداکثر ۲۰ عضو می‌توانند در یک گروه باشند.")
    members = db.scalars(select(User).where(User.username.in_(names))).all()
    found = {m.username for m in members}
    missing = [n for n in names if n not in found]
    if missing:
        raise HTTPException(status_code=404, detail="این نام کاربری پیدا نشد: " + ", ".join(missing))
    is_group = len(members) > 1 or bool(payload.title.strip())
    room = ChatRoom(title=payload.title.strip()[:60], is_group=is_group)
    db.add(room)
    db.flush()
    db.add(ChatMember(room_id=room.id, user_id=user.id))
    for member in members:
        db.add(ChatMember(room_id=room.id, user_id=member.id))
    db.commit()
    return {"chat": {"id": room.id, "title": room.title or members[0].display_name,
                      "is_group": room.is_group, "members": [user_dict(user)] + [user_dict(m) for m in members],
                      "last_message": "هنوز پیامی نیست"}}


@app.get("/api/chats/{room_id}/messages")
def list_messages(room_id: int, user: User = Depends(require_user), db: DBSession = Depends(get_db)):
    require_room_member(db, room_id, user.id)
    rows = db.scalars(select(Message).where(Message.room_id == room_id)
                      .order_by(desc(Message.id)).limit(100)).all()
    rows.reverse()
    return {"messages": [{"id": row.id, "body": row.body, "created_at": iso(row.created_at),
                          "sender": user_dict(db.get(User, row.sender_id)), "mine": row.sender_id == user.id}
                         for row in rows]}


class ChatSocketManager:
    def __init__(self):
        self.connections: dict[int, set[WebSocket]] = {}

    async def connect(self, room_id: int, websocket: WebSocket):
        await websocket.accept()
        self.connections.setdefault(room_id, set()).add(websocket)

    def disconnect(self, room_id: int, websocket: WebSocket):
        self.connections.get(room_id, set()).discard(websocket)

    async def broadcast(self, room_id: int, payload: dict):
        dead = []
        for ws in self.connections.get(room_id, set()).copy():
            try:
                await ws.send_json(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.disconnect(room_id, ws)


chat_sockets = ChatSocketManager()


@app.websocket("/ws/chat/{room_id}")
async def chat_websocket(websocket: WebSocket, room_id: int):
    token = websocket.cookies.get(COOKIE_NAME)
    if not token:
        await websocket.close(code=4401)
        return
    db = SessionLocal()
    try:
        login_session = db.scalar(select(LoginSession).where(LoginSession.token_hash == token_digest(token)))
        if not login_session:
            await websocket.close(code=4401)
            return
        expiry = login_session.expires_at
        if expiry.tzinfo is None:
            expiry = expiry.replace(tzinfo=timezone.utc)
        if expiry <= utcnow():
            await websocket.close(code=4401)
            return
        user = db.get(User, login_session.user_id)
        room = db.get(ChatRoom, room_id)
        member = db.scalar(select(ChatMember).where(ChatMember.room_id == room_id,
                                                    ChatMember.user_id == user.id)) if room else None
        if not member:
            await websocket.close(code=4403)
            return
        await chat_sockets.connect(room_id, websocket)
        await websocket.send_json({"type": "connected", "user_id": user.id})
        while True:
            raw = await websocket.receive_text()
            try:
                data = json.loads(raw)
                body = str(data.get("body", "")).strip()
            except (json.JSONDecodeError, AttributeError):
                continue
            if not body or len(body) > 2000:
                continue
            row = Message(room_id=room_id, sender_id=user.id, body=body)
            db.add(row)
            db.commit()
            db.refresh(row)
            await chat_sockets.broadcast(room_id, {"type": "message", "message": {
                "id": row.id, "body": row.body, "created_at": iso(row.created_at),
                "sender": user_dict(user), "mine": False
            }})
    except WebSocketDisconnect:
        pass
    finally:
        chat_sockets.disconnect(room_id, websocket)
        db.close()


@app.get("/api/voice/rooms")
def voice_rooms(user: User = Depends(require_user)):
    # Voice-room UI is intentionally not advertised as ready in this first milestone.
    return {"rooms": [], "status": "planned", "message": "اتاق صوتی در مرحله بعد با WebRTC و سرویس رسانه‌ای اضافه می‌شود."}


@app.exception_handler(404)
async def not_found_handler(request: Request, exc):
    if request.url.path.startswith("/api/"):
        return JSONResponse(status_code=404, content={"detail": "مورد درخواستی پیدا نشد."})
    return JSONResponse(status_code=404, content={"detail": "صفحه پیدا نشد."})
