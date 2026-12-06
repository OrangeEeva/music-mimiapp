import os
import glob
import time
import hmac
import hashlib
import json
import sqlite3
import threading
from datetime import datetime, timezone, timedelta
from urllib.parse import parse_qsl, urlparse

import httpx
import yt_dlp
import imageio_ffmpeg
from fastapi import FastAPI, Depends, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

# ---------- Настройки (переменные окружения на Render) ----------
BOT_TOKEN = os.environ.get("BOT_TOKEN", "")
DATABASE_URL = os.environ.get("DATABASE_URL", "")  # необязательно: Postgres (Neon/Supabase)
PUBLIC_URL = os.environ.get("RENDER_EXTERNAL_URL") or os.environ.get("PUBLIC_URL", "")
ADMIN_ID = 7110997487

DOWNLOAD_DIR = "downloads"
FFMPEG_PATH = imageio_ffmpeg.get_ffmpeg_exe()
TG_API = f"https://api.telegram.org/bot{BOT_TOKEN}"
TG_FILE_API = f"https://api.telegram.org/file/bot{BOT_TOKEN}"
# секрет вебхука выводится из токена, отдельную переменную создавать не нужно
WEBHOOK_SECRET = hashlib.sha256(("webhook:" + BOT_TOKEN).encode()).hexdigest()[:32]
MAX_TG_FILE = 20 * 1024 * 1024  # лимит Bot API на скачивание файлов

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

os.makedirs(DOWNLOAD_DIR, exist_ok=True)

# ---------- База данных: Postgres, если задан DATABASE_URL, иначе SQLite ----------
USE_PG = DATABASE_URL.startswith("postgres")
db_lock = threading.Lock()

if USE_PG:
    import psycopg2

    def _connect():
        c = psycopg2.connect(DATABASE_URL)
        c.autocommit = True
        return c

    PLACEHOLDER = "%s"
    ID_COLUMN = "SERIAL PRIMARY KEY"
else:
    def _connect():
        return sqlite3.connect("music.db", check_same_thread=False)

    PLACEHOLDER = "?"
    ID_COLUMN = "INTEGER PRIMARY KEY AUTOINCREMENT"

conn = _connect()


def db_exec(sql, params=(), fetch=None):
    """Выполняет запрос. fetch: None | 'one' | 'all'. Все запросы пишутся с ? вместо %s."""
    global conn
    sql = sql.replace("?", PLACEHOLDER)
    with db_lock:
        for attempt in (1, 2):
            try:
                cur = conn.cursor()
                cur.execute(sql, params)
                result = None
                if fetch == "one":
                    result = cur.fetchone()
                elif fetch == "all":
                    result = cur.fetchall()
                if not USE_PG:
                    conn.commit()
                cur.close()
                return result
            except Exception as e:
                # Бесплатный Postgres закрывает долгие соединения: переподключаемся один раз
                if USE_PG and attempt == 1 and isinstance(e, (psycopg2.OperationalError, psycopg2.InterfaceError)):
                    conn = _connect()
                    continue
                raise


db_exec(f"""
    CREATE TABLE IF NOT EXISTS users (
        user_id BIGINT PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        hide_listening INTEGER DEFAULT 0,
        created_at TIMESTAMP,
        last_seen TIMESTAMP
    )
""")
db_exec(f"""
    CREATE TABLE IF NOT EXISTS friends (
        user_id BIGINT,
        friend_id BIGINT,
        created_at TIMESTAMP,
        PRIMARY KEY (user_id, friend_id)
    )
""")
db_exec(f"""
    CREATE TABLE IF NOT EXISTS stats (
        id {ID_COLUMN},
        user_id BIGINT,
        track_title TEXT,
        played_at TIMESTAMP
    )
""")
db_exec(f"""
    CREATE TABLE IF NOT EXISTS uploads (
        id {ID_COLUMN},
        user_id BIGINT,
        file_id TEXT,
        title TEXT,
        created_at TIMESTAMP
    )
""")
db_exec(f"""
    CREATE TABLE IF NOT EXISTS listens (
        id {ID_COLUMN},
        user_id BIGINT,
        track_title TEXT,
        seconds INTEGER,
        played_at TIMESTAMP
    )
""")


def now_str(delta=None):
    t = datetime.now(timezone.utc)
    if delta:
        t -= delta
    return t.strftime("%Y-%m-%d %H:%M:%S")


def upsert_user(user_id: int, username: str = "", first_name: str = ""):
    now = now_str()
    exists = db_exec("SELECT 1 FROM users WHERE user_id = ?", (user_id,), fetch="one")
    if exists:
        db_exec(
            "UPDATE users SET username = ?, first_name = ?, last_seen = ? WHERE user_id = ?",
            (username or "", first_name or "", now, user_id),
        )
    else:
        db_exec(
            "INSERT INTO users (user_id, username, first_name, hide_listening, created_at, last_seen) VALUES (?, ?, ?, 0, ?, ?)",
            (user_id, username or "", first_name or "", now, now),
        )


def add_mutual_friends(user_a: int, user_b: int):
    now = now_str()
    for u1, u2 in ((user_a, user_b), (user_b, user_a)):
        exists = db_exec(
            "SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?",
            (u1, u2),
            fetch="one",
        )
        if not exists:
            db_exec(
                "INSERT INTO friends (user_id, friend_id, created_at) VALUES (?, ?, ?)",
                (u1, u2, now),
            )


def get_last_track(user_id: int):
    row = db_exec(
        "SELECT track_title, played_at FROM stats WHERE user_id = ? ORDER BY id DESC LIMIT 1",
        (user_id,),
        fetch="one",
    )
    if not row:
        row = db_exec(
            "SELECT track_title, played_at FROM listens WHERE user_id = ? ORDER BY id DESC LIMIT 1",
            (user_id,),
            fetch="one",
        )
    return row


# ---------- Проверка пользователя Telegram (initData) ----------
def verify_init_data(init_data: str) -> int:
    if not BOT_TOKEN:
        raise HTTPException(500, "На сервере не задана переменная BOT_TOKEN")
    if not init_data:
        raise HTTPException(401, "Откройте приложение из Telegram")

    pairs = dict(parse_qsl(init_data, keep_blank_values=True))
    received_hash = pairs.pop("hash", None)
    if not received_hash:
        raise HTTPException(401, "Нет подписи Telegram")

    check_string = "\n".join(f"{k}={v}" for k, v in sorted(pairs.items()))
    secret = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
    calculated = hmac.new(secret, check_string.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(calculated, received_hash):
        raise HTTPException(401, "Неверная подпись Telegram")

    try:
        if time.time() - int(pairs.get("auth_date", "0")) > 3 * 86400:
            raise HTTPException(401, "Данные устарели, перезапустите приложение")
        user_obj = json.loads(pairs["user"])
        uid = int(user_obj["id"])
        upsert_user(uid, user_obj.get("username") or "", user_obj.get("first_name") or "")
        return uid
    except (KeyError, ValueError, json.JSONDecodeError):
        raise HTTPException(401, "Не удалось определить пользователя")


def current_user(x_init_data: str = Header(default="")) -> int:
    return verify_init_data(x_init_data)


# ---------- Вспомогательное ----------
def cleanup_old_files(max_age_seconds: int = 6 * 3600):
    """Удаляем старые файлы из downloads, чтобы не забивать диск сервера."""
    now = time.time()
    for name in os.listdir(DOWNLOAD_DIR):
        path = os.path.join(DOWNLOAD_DIR, name)
        try:
            if os.path.isfile(path) and now - os.path.getmtime(path) > max_age_seconds:
                os.remove(path)
        except OSError:
            pass


def tg_call(method: str, **params):
    r = httpx.post(f"{TG_API}/{method}", json=params, timeout=20)
    return r.json()


def fetch_cover(info, track_id):
    """Скачивает маленькую обложку трека (только с серверов SoundCloud). Возвращает путь или None."""
    path = os.path.join(DOWNLOAD_DIR, f"{track_id}.jpg")
    if os.path.exists(path):
        return f"/img/{track_id}.jpg"
    url = info.get("thumbnail") or ""
    host = urlparse(url).hostname or ""
    if not (host == "sndcdn.com" or host.endswith(".sndcdn.com")):
        return None
    small = url.replace("-original.", "-t300x300.").replace("-large.", "-t300x300.")
    for candidate in (small, url):
        try:
            r = httpx.get(candidate, timeout=10)
            r.raise_for_status()
            with open(path, "wb") as f:
                f.write(r.content)
            return f"/img/{track_id}.jpg"
        except Exception:
            continue
    return None


# ---------- Запуск: регистрируем вебхук бота ----------
@app.on_event("startup")
def register_webhook():
    if BOT_TOKEN and PUBLIC_URL:
        try:
            res = tg_call(
                "setWebhook",
                url=f"{PUBLIC_URL}/webhook",
                secret_token=WEBHOOK_SECRET,
                allowed_updates=["message"],
            )
            print("setWebhook:", res)
        except Exception as e:
            print("Не удалось поставить вебхук:", e)


# ---------- Страница, service worker, проверка жизни ----------
@app.get("/")
def read_index():
    return FileResponse("index.html")


@app.get("/sw.js")
def service_worker():
    return FileResponse(
        "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


@app.api_route("/health", methods=["GET", "HEAD"])
def health():
    return {"status": "ok"}


# ---------- Поиск на SoundCloud ----------
@app.get("/search")
def search_music(query: str, user_id: int = Depends(current_user)):
    query = query.strip()
    if not query:
        raise HTTPException(400, "Пустой запрос")

    cleanup_old_files()

    ydl_opts = {
        "format": "bestaudio/best",
        "outtmpl": f"{DOWNLOAD_DIR}/%(id)s.%(ext)s",
        "noplaylist": True,
        "quiet": True,
        "ffmpeg_location": FFMPEG_PATH,
        "postprocessors": [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }],
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            result = ydl.extract_info(f"scsearch1:{query}", download=False)
            entries = result.get("entries") or []
            if not entries:
                raise HTTPException(404, "Ничего не найдено")

            info = entries[0]
            track_id = str(info["id"])
            path = os.path.join(DOWNLOAD_DIR, f"{track_id}.mp3")

            if not os.path.exists(path):
                ydl.download([info.get("webpage_url") or info["original_url"]])
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"Не удалось получить трек: {e}")

    return {
        "id": track_id,
        "title": info.get("title", "Без названия"),
        "file_url": f"/audio/{track_id}.mp3",
        "cover": fetch_cover(info, track_id),
        "artist": info.get("uploader") or info.get("artist") or "",
    }


@app.get("/img/{filename}")
def get_img(filename: str):
    path = os.path.join(DOWNLOAD_DIR, os.path.basename(filename))
    if not os.path.isfile(path):
        raise HTTPException(404, "Файл не найден")
    return FileResponse(path, media_type="image/jpeg")


@app.get("/audio/{filename}")
def get_audio(filename: str):
    path = os.path.join(DOWNLOAD_DIR, os.path.basename(filename))
    if not os.path.isfile(path):
        raise HTTPException(404, "Файл не найден")
    return FileResponse(path, media_type="audio/mpeg")


# ---------- Статистика, приватность и друзья ----------
@app.post("/stat")
def add_stat(title: str, user_id: int = Depends(current_user)):
    db_exec(
        "INSERT INTO stats (user_id, track_title, played_at) VALUES (?, ?, ?)",
        (user_id, title, now_str()),
    )
    return {"status": "ok"}


@app.post("/listen")
def add_listen(title: str, seconds: int, user_id: int = Depends(current_user)):
    seconds = max(0, min(seconds, 3600))
    if seconds:
        db_exec(
            "INSERT INTO listens (user_id, track_title, seconds, played_at) VALUES (?, ?, ?, ?)",
            (user_id, title, seconds, now_str()),
        )
    return {"status": "ok"}


@app.get("/stats")
def get_stats(user_id: int = Depends(current_user)):
    def plays(days: int) -> int:
        row = db_exec(
            "SELECT COUNT(*) FROM stats WHERE user_id = ? AND played_at >= ?",
            (user_id, now_str(timedelta(days=days))),
            fetch="one",
        )
        return row[0]

    def secs(days: int) -> int:
        row = db_exec(
            "SELECT COALESCE(SUM(seconds), 0) FROM listens WHERE user_id = ? AND played_at >= ?",
            (user_id, now_str(timedelta(days=days))),
            fetch="one",
        )
        return int(row[0])

    return {
        "day": plays(1), "week": plays(7), "month": plays(30),
        "sec_day": secs(1), "sec_week": secs(7), "sec_month": secs(30),
    }


@app.get("/track_stats")
def track_stats(user_id: int = Depends(current_user)):
    times = db_exec(
        "SELECT track_title, SUM(seconds) FROM listens WHERE user_id = ? GROUP BY track_title",
        (user_id,), fetch="all",
    )
    counts = db_exec(
        "SELECT track_title, COUNT(*) FROM stats WHERE user_id = ? GROUP BY track_title",
        (user_id,), fetch="all",
    )
    data = {}
    for title, sec in times:
        data.setdefault(title, {"title": title, "seconds": 0, "plays": 0})["seconds"] = int(sec or 0)
    for title, n in counts:
        data.setdefault(title, {"title": title, "seconds": 0, "plays": 0})["plays"] = int(n or 0)
    return sorted(data.values(), key=lambda x: -x["seconds"])


@app.get("/privacy")
def get_privacy(user_id: int = Depends(current_user)):
    row = db_exec(
        "SELECT COALESCE(hide_listening, 0) FROM users WHERE user_id = ?",
        (user_id,),
        fetch="one",
    )
    return {"hidden": bool(row[0]) if row else False}


@app.post("/privacy")
def set_privacy(hidden: int = 0, user_id: int = Depends(current_user)):
    val = 1 if hidden else 0
    db_exec("UPDATE users SET hide_listening = ? WHERE user_id = ?", (val, user_id))
    return {"hidden": bool(val)}


@app.get("/friends_stats")
def friends_stats(user_id: int = Depends(current_user)):
    rows = db_exec(
        """
        SELECT f.friend_id, COALESCE(u.first_name, ''), COALESCE(u.username, ''), COALESCE(u.hide_listening, 0)
        FROM friends f
        LEFT JOIN users u ON u.user_id = f.friend_id
        WHERE f.user_id = ?
        ORDER BY f.created_at DESC
        """,
        (user_id,),
        fetch="all",
    )
    result = []
    for fid, first_name, username, hidden in rows:
        if hidden:
            continue
        last = get_last_track(fid)
        sec_row = db_exec(
            "SELECT COALESCE(SUM(seconds), 0) FROM listens WHERE user_id = ? AND played_at >= ?",
            (fid, now_str(timedelta(days=1))),
            fetch="one",
        )
        result.append({
            "user_id": fid,
            "name": first_name or (f"@{username}" if username else f"ID {fid}"),
            "username": username,
            "last_track": last[0] if last else "Ещё не слушал(а)",
            "seconds": int(sec_row[0]) if sec_row else 0,
        })
    return result


# ---------- Бот: команды и приём аудио из чата ----------
@app.post("/webhook")
def telegram_webhook(update: dict, x_telegram_bot_api_secret_token: str = Header(default="")):
    if not hmac.compare_digest(x_telegram_bot_api_secret_token, WEBHOOK_SECRET):
        raise HTTPException(403, "forbidden")

    msg = update.get("message") or {}
    from_user = msg.get("from") or {}
    user_id = from_user.get("id")
    chat_id = (msg.get("chat") or {}).get("id")
    if not user_id or not chat_id:
        return {"ok": True}

    upsert_user(user_id, from_user.get("username") or "", from_user.get("first_name") or "")

    def reply(text: str):
        try:
            tg_call("sendMessage", chat_id=chat_id, text=text)
        except Exception:
            pass

    text = (msg.get("text") or "").strip()
    if text:
        cmd = text.split()[0].split("@")[0].lower()

        if cmd == "/start":
            parts = text.split(maxsplit=1)
            if len(parts) > 1 and parts[1].startswith("friend_"):
                try:
                    friend_id = int(parts[1][7:])
                except ValueError:
                    reply("Некорректная ссылка приглашения.")
                    return {"ok": True}
                if friend_id == user_id:
                    reply("Нельзя добавить самого себя в друзья.")
                    return {"ok": True}
                add_mutual_friends(user_id, friend_id)
                f_row = db_exec(
                    "SELECT COALESCE(first_name, ''), COALESCE(username, '') FROM users WHERE user_id = ?",
                    (friend_id,),
                    fetch="one",
                )
                label = (
                    (f"{f_row[0]} (@{f_row[1]})".strip() if f_row[1] else f_row[0])
                    if f_row and (f_row[0] or f_row[1])
                    else f"ID {friend_id}"
                )
                reply(f"✅ Вы и {label} теперь друзья! Посмотреть активность друзей: /friends")
                return {"ok": True}

            reply(
                "👋 Привет! Отправляй мне аудиофайлы, и они появятся в приложении.\n\n"
                "Доступные команды:\n"
                "/stats — твоя статистика и топ-3 трека\n"
                "/lastm — последний прослушанный трек\n"
                "/friends — что слушают друзья\n\n"
                f"Чтобы добавить друга, отправь ему: /start friend_{user_id}"
            )
            return {"ok": True}

        if cmd == "/stats":
            total_row = db_exec(
                "SELECT COUNT(*) FROM stats WHERE user_id = ?",
                (user_id,),
                fetch="one",
            )
            total_plays = int(total_row[0]) if total_row else 0
            top_rows = db_exec(
                "SELECT track_title, COUNT(*) AS cnt FROM stats WHERE user_id = ? GROUP BY track_title ORDER BY cnt DESC LIMIT 3",
                (user_id,),
                fetch="all",
            )
            if not total_plays:
                reply("📊 У тебя пока нет прослушиваний.")
                return {"ok": True}
            lines = [f"📊 Всего прослушано треков: {total_plays}", "", "🏆 Топ-3 трека:"]
            for idx, (title, cnt) in enumerate(top_rows, 1):
                lines.append(f"{idx}. {title} — {cnt}×")
            reply("\n".join(lines))
            return {"ok": True}

        if cmd == "/lastm":
            last = get_last_track(user_id)
            if not last:
                reply("🎵 Ты ещё не слушал(а) треки.")
            else:
                reply(f"🎵 Последний трек: {last[0]}")
            return {"ok": True}

        if cmd == "/friends":
            rows = db_exec(
                """
                SELECT f.friend_id, COALESCE(u.first_name, ''), COALESCE(u.username, ''), COALESCE(u.hide_listening, 0)
                FROM friends f
                LEFT JOIN users u ON u.user_id = f.friend_id
                WHERE f.user_id = ?
                ORDER BY f.created_at DESC
                """,
                (user_id,),
                fetch="all",
            )
            if not rows:
                reply(
                    "👥 У тебя пока нет друзей.\n"
                    f"Отправь другу реферальную команду: /start friend_{user_id}"
                )
                return {"ok": True}
            lines = ["👥 Друзья и их последний трек:"]
            for fid, first_name, username, hidden in rows:
                name = first_name or f"ID {fid}"
                if username:
                    name = f"{name} (@{username})"
                if hidden:
                    lines.append(f"• {name}: 🔒 скрыто")
                else:
                    last = get_last_track(fid)
                    track_text = f"🎵 {last[0]}" if last else "ещё не слушал(а)"
                    lines.append(f"• {name}: {track_text}")
            reply("\n".join(lines))
            return {"ok": True}

        if cmd == "/users":
            if user_id != ADMIN_ID:
                return {"ok": True}
            total_row = db_exec("SELECT COUNT(*) FROM users", fetch="one")
            active_row = db_exec(
                "SELECT COUNT(*) FROM users WHERE last_seen >= ?",
                (now_str(timedelta(days=1)),),
                fetch="one",
            )
            recent_rows = db_exec(
                "SELECT user_id, COALESCE(username, ''), COALESCE(first_name, '') FROM users ORDER BY created_at DESC LIMIT 10",
                fetch="all",
            )
            total_users = int(total_row[0]) if total_row else 0
            active_users = int(active_row[0]) if active_row else 0
            lines = [
                f"👤 Всего пользователей: {total_users}",
                f"🟢 Активных за сутки: {active_users}",
                "",
                "🕒 Последние 10 пользователей:",
            ]
            for idx, (uid, username, first_name) in enumerate(recent_rows, 1):
                uname = f"@{username}" if username else "без username"
                fname = first_name or "Без имени"
                lines.append(f"{idx}. {fname} ({uname}) [{uid}]")
            reply("\n".join(lines))
            return {"ok": True}

    media = msg.get("audio")
    if not media:
        doc = msg.get("document") or {}
        if str(doc.get("mime_type", "")).startswith("audio/"):
            media = doc

    if not media:
        reply("Пришли мне аудиофайл (mp3), и он появится в приложении в разделе «📨 Загружено через бота».")
        return {"ok": True}

    if (media.get("file_size") or 0) > MAX_TG_FILE:
        reply("Файл больше 20 МБ, бот не сможет его скачать. Загрузи его кнопкой «➕ Загрузить с телефона» прямо в приложении.")
        return {"ok": True}

    performer = media.get("performer")
    name = media.get("title") or os.path.splitext(media.get("file_name") or "")[0] or "Без названия"
    title = f"{performer} - {name}" if performer and media.get("title") else name

    db_exec(
        "INSERT INTO uploads (user_id, file_id, title, created_at) VALUES (?, ?, ?, ?)",
        (user_id, media["file_id"], title, now_str()),
    )
    reply(f"✅ Добавлено: {title}\nОткрой приложение: раздел «📨 Загружено через бота».")
    return {"ok": True}


@app.get("/my_uploads")
def my_uploads(user_id: int = Depends(current_user)):
    rows = db_exec(
        "SELECT id, title FROM uploads WHERE user_id = ? ORDER BY id DESC LIMIT 100",
        (user_id,),
        fetch="all",
    )
    return [{"id": r[0], "title": r[1]} for r in rows]


@app.get("/tg_file/{upload_id}")
def tg_file(upload_id: int, user_id: int = Depends(current_user)):
    row = db_exec(
        "SELECT file_id FROM uploads WHERE id = ? AND user_id = ?",
        (upload_id, user_id),
        fetch="one",
    )
    if not row:
        raise HTTPException(404, "Трек не найден")

    cached = glob.glob(os.path.join(DOWNLOAD_DIR, f"up_{upload_id}.*"))
    if cached:
        return FileResponse(cached[0], media_type="audio/mpeg")

    try:
        info = tg_call("getFile", file_id=row[0])
        if not info.get("ok"):
            raise HTTPException(502, "Telegram не отдал файл (возможно, он больше 20 МБ)")
        file_path = info["result"]["file_path"]
        ext = os.path.splitext(file_path)[1] or ".mp3"
        data = httpx.get(f"{TG_FILE_API}/{file_path}", timeout=60)
        data.raise_for_status()
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"Ошибка загрузки из Telegram: {e}")

    path = os.path.join(DOWNLOAD_DIR, f"up_{upload_id}{ext}")
    with open(path, "wb") as f:
        f.write(data.content)
    return FileResponse(path, media_type="audio/mpeg")


@app.delete("/my_uploads/{upload_id}")
def delete_upload(upload_id: int, user_id: int = Depends(current_user)):
    db_exec("DELETE FROM uploads WHERE id = ? AND user_id = ?", (upload_id, user_id))
    for p in glob.glob(os.path.join(DOWNLOAD_DIR, f"up_{upload_id}.*")):
        try:
            os.remove(p)
        except OSError:
            pass
    return {"status": "ok"}