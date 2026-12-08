# SocialNetwork

A Persian-first social web app prototype built with Python, FastAPI, SQLAlchemy, PostgreSQL, and vanilla HTML/CSS/JavaScript.

## Included in this first milestone

- User registration, login, logout, and server-side sessions stored as hashed tokens.
- Public text feed with comments and one reaction per user per post.
- Text stories that are hidden automatically after 24 hours.
- Private and group text chat with stored messages and WebSocket live updates.
- Responsive dark interface designed for phones and desktop browsers.
- Health endpoint at `/health` and Render Blueprint at `render.yaml`.

## Not finished yet

- Voice rooms: the API reports this feature as planned. Real voice requires WebRTC signaling and, for reliable connections across networks, a TURN/SFU service.
- Image/video stories and avatar uploads: add object storage before enabling uploads. Render's local filesystem is not durable on the free plan.
- Moderation dashboard, block/report flows, account recovery, email verification, and production rate-limiting must be added before opening registration to the public.

## Run locally

Python 3.12+ is recommended.

```bash
python -m venv .venv
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Open `http://127.0.0.1:8000`.

Without `DATABASE_URL`, the app uses a local SQLite file for development. For shared or deployed use, configure PostgreSQL with `DATABASE_URL`.

## Deploy on Render

1. Push this repository to GitHub.
2. In Render, choose **New → Blueprint** and connect the `SocialNetwork` repository.
3. Render reads `render.yaml` and plans a free web service plus a free PostgreSQL database in Frankfurt.
4. Review the resource plan in Render before approving it. If approved, the web service receives the database internal connection string automatically.
5. Deploy and confirm `https://<service-name>.onrender.com/health` returns `{"status":"ok","service":"SocialNetwork"}`.

Important: Render Free web services can sleep after 15 minutes without traffic and their local filesystem is ephemeral. Render Free Postgres databases have 1 GB storage and expire after 30 days; after the 14-day grace period, Render deletes the database and its data. Free databases do not include backups. Use this setup only for testing, export anything you need before expiration, and do not store important user data there. Check the current Render limits before choosing a plan.

## Security notes

- Passwords are hashed with Argon2.
- Session tokens are stored as SHA-256 digests and sent in HttpOnly, SameSite=Lax cookies.
- Mutating API requests reject a mismatched `Origin` header.
- All chat history and account data are access-controlled by membership checks.
- This is a prototype, not yet a production-ready public social network. Add abuse reporting, blocking, moderation review, robust rate limits, backups, and privacy controls before public launch.

## API overview

- `POST /api/auth/register`, `/api/auth/login`, `/api/auth/logout`
- `GET /api/auth/me`
- `GET/POST /api/posts`
- `GET/POST /api/posts/{id}/comments`
- `POST /api/posts/{id}/reaction`
- `GET/POST /api/stories`
- `GET/POST /api/chats`
- `GET /api/chats/{id}/messages`
- WebSocket `/ws/chat/{id}`
- `GET /api/voice/rooms` (planned feature status)
