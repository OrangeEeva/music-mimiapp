import sqlite3
import yt_dlp
import os
from datetime import datetime
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

os.makedirs("downloads", exist_ok=True)

conn = sqlite3.connect("music.db", check_same_thread=False)
cursor = conn.cursor()
cursor.execute("""
    CREATE TABLE IF NOT EXISTS stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        track_title TEXT,
        played_at TIMESTAMP
    )
""")
conn.commit()

@app.get("/")
def read_index():
    return FileResponse("index.html")

@app.get("/search")
def search_music(query: str):
    ydl_opts = {
        'format': 'bestaudio/best',
        'outtmpl': 'downloads/%(id)s.%(ext)s',
        'noplaylist': True,
        'quiet': True
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(f"ytsearch1:{query}", download=True)['entries'][0]
        filename = ydl.prepare_filename(info)
        return {
            "id": info['id'],
            "title": info['title'],
            "file_url": f"/audio/{os.path.basename(filename)}"
        }

@app.get("/audio/{filename}")
def get_audio(filename: str):
    return FileResponse(f"downloads/{filename}")

@app.post("/stat")
def add_stat(user_id: int, title: str):
    cursor.execute("INSERT INTO stats (user_id, track_title, played_at) VALUES (?, ?, ?)", (user_id, title, datetime.now()))
    conn.commit()
    return {"status": "ok"}

@app.get("/stats")
def get_stats(user_id: int):
    day = cursor.execute("SELECT COUNT(*) FROM stats WHERE user_id = ? AND played_at >= datetime('now', '-1 day')", (user_id,)).fetchone()[0]
    week = cursor.execute("SELECT COUNT(*) FROM stats WHERE user_id = ? AND played_at >= datetime('now', '-7 days')", (user_id,)).fetchone()[0]
    month = cursor.execute("SELECT COUNT(*) FROM stats WHERE user_id = ? AND played_at >= datetime('now', '-30 days')", (user_id,)).fetchone()[0]
    return {"day": day, "week": week, "month": month}
    
