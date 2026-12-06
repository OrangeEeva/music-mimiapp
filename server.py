import os
import glob
import time
import hmac
import hashlib
import json
import sqlite3
import threading
from datetime import datetime, timezone, timedelta
from urllib.parse import parse_qsl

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


def now_str(delta=None):
    t = datetime.now(timezone.utc)
    if delta:
        t -= delta
    return t.strftime("%Y-%m-%d %H:%M:%S")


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
        return int(json.loads(pairs["user"])["id"])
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
    }


@app.get("/audio/{filename}")
def get_audio(filename: str):
    path = os.path.join(DOWNLOAD_DIR, os.path.basename(filename))
    if not os.path.isfile(path):
        raise HTTPException(404, "Файл не найден")
    return FileResponse(path, media_type="audio/mpeg")


# ---------- Статистика ----------
@app.post("/stat")
def add_stat(title: str, user_id: int = Depends(current_user)):
    db_exec(
        "INSERT INTO stats (user_id, track_title, played_at) VALUES (?, ?, ?)",
        (user_id, title, now_str()),
    )
    return {"status": "ok"}


@app.get("/stats")
def get_stats(user_id: int = Depends(current_user)):
    def count(days: int) -> int:
        row = db_exec(
            "SELECT COUNT(*) FROM stats WHERE user_id = ? AND played_at >= ?",
            (user_id, now_str(timedelta(days=days))),
            fetch="one",
        )
        return row[0]

    return {"day": count(1), "week": count(7), "month": count(30)}


# ---------- Бот: приём аудио из чата ----------
@app.post("/webhook")
def telegram_webhook(update: dict, x_telegram_bot_api_secret_token: str = Header(default="")):
    if not hmac.compare_digest(x_telegram_bot_api_secret_token, WEBHOOK_SECRET):
        raise HTTPException(403, "forbidden")

    msg = update.get("message") or {}
    user_id = (msg.get("from") or {}).get("id")
    chat_id = (msg.get("chat") or {}).get("id")
    if not user_id or not chat_id:
        return {"ok": True}

    media = msg.get("audio")
    if not media:
        doc = msg.get("document") or {}
        if str(doc.get("mime_type", "")).startswith("audio/"):
            media = doc

    def reply(text: str):
        try:
            tg_call("sendMessage", chat_id=chat_id, text=text)
        except Exception:
            pass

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
    

