const tg = (window.Telegram && window.Telegram.WebApp) || { ready() {}, expand() {}, initData: "" };
tg.ready();
tg.expand();

// Service worker: страница открывается без интернета
if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
}

const player = document.getElementById("audioPlayer");
let currentTrack = null;      // трек, который можно сохранить офлайн
let currentObjectUrl = null;
let queue = [];               // текущая очередь воспроизведения
let qi = -1;                  // номер текущего трека в очереди
let playToken = 0;
let repeatMode = "off"; // "off" | "all" | "one"
let shuffleOn = false;
let unshuffledQueue = [];

let offlineTracks = [];
let playlists = [];
let uploadItems = [];
let selectedPlaylist = "";
const openPlaylists = new Set();

// ---------- Сортировка и счётчик прослушиваний (хранятся на телефоне) ----------
let sortMode = "new";
try {
    const saved = localStorage.getItem("sortMode");
    if (["new", "old", "alpha", "plays"].includes(saved)) sortMode = saved;
} catch (e) {}

function getPlays() {
    try { return JSON.parse(localStorage.getItem("playCounts") || "{}"); } catch (e) { return {}; }
}
function addPlay(title) {
    try {
        const c = getPlays();
        c[title] = (c[title] || 0) + 1;
        localStorage.setItem("playCounts", JSON.stringify(c));
    } catch (e) {}
}
function sortList(list, getTitle, getAdded) {
    const arr = list.slice();
    const plays = getPlays();
    const byTitle = (a, b) => getTitle(a).localeCompare(getTitle(b), "ru", { sensitivity: "base" });
    if (sortMode === "alpha") arr.sort(byTitle);
    else if (sortMode === "new") arr.sort((a, b) => getAdded(b) - getAdded(a) || byTitle(a, b));
    else if (sortMode === "old") arr.sort((a, b) => getAdded(a) - getAdded(b) || byTitle(a, b));
    else if (sortMode === "plays") arr.sort((a, b) => (plays[getTitle(b)] || 0) - (plays[getTitle(a)] || 0) || byTitle(a, b));
    return arr;
}
function trackLabel(title) {
    return title + (sortMode === "plays" ? ` (${getPlays()[title] || 0}×)` : "");
}
function sortedOffline() {
    return sortList(offlineTracks, t => t.title, t => t.added || 0);
}

// Все запросы к серверу идут с подписанными данными Telegram
function api(path, options = {}) {
    options.headers = Object.assign({}, options.headers, { "X-Init-Data": tg.initData });
    return fetch(path, options);
}

function setStatus(text) {
    document.getElementById("status").innerText = text;
    if (text && !document.getElementById("tab-home").classList.contains("active")) {
        const t = document.getElementById("toast");
        t.innerText = text;
        t.classList.add("show");
        clearTimeout(window._toastT);
        window._toastT = setTimeout(() => t.classList.remove("show"), 2500);
    }
}

const svg = n => `<svg class="i"><use href="#i-${n}"/></svg>`;
const ICON = { "📁": svg("folder"), "✕": svg("close"), "🖼": svg("image"), "✎": svg("edit"), "↑": svg("up"), "↓": svg("down"), "♥": svg("heart"), "⬇": svg("download"), "⋯": svg("more") };

// ---------- Обложки и авторы ----------
function thumb(title, data) {
    const d = document.createElement("div");
    d.className = "cov";
    if (data) {
        d.style.backgroundImage = `url("${String(data).replace(/["\\\n\r]/g, "")}")`;
    } else {
        let h = 0;
        for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) % 360;
        d.style.background = `linear-gradient(135deg,hsl(${h} 45% 32%),hsl(${(h + 40) % 360} 50% 20%))`;
        d.textContent = (title.trim()[0] || "♪").toUpperCase();
    }
    return d;
}
function setPlayerCover(title, cover) {
    const old = document.getElementById("playerCover");
    const n = thumb(title, cover);
    n.id = "playerCover";
    old.replaceWith(n);
}
function parseArtist(title) {
    const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    return m ? m[1].trim() : "";
}
function artistOf(t) { return t.artist || parseArtist(t.title) || "Без автора"; }
function urlToDataURL(url) {
    return fetch(url).then(r => r.blob()).then(b => new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.onerror = rej;
        fr.readAsDataURL(b);
    }));
}
function squareCover(file) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            const m = Math.min(img.width, img.height);
            const c = document.createElement("canvas");
            c.width = c.height = 320;
            c.getContext("2d").drawImage(img, (img.width - m) / 2, (img.height - m) / 2, m, m, 0, 0, 320, 320);
            URL.revokeObjectURL(url);
            resolve(c.toDataURL("image/jpeg", 0.8));
        };
        img.onerror = reject;
        img.src = url;
    });
}
let coverTarget = "";
function pickCover(title) {
    coverTarget = title;
    document.getElementById("coverInput").click();
}
document.getElementById("coverInput").addEventListener("change", async e => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f || !coverTarget) return;
    try {
        const data = await squareCover(f);
        const t = offlineTracks.find(x => x.title === coverTarget);
        if (t) {
            await putRec("tracks", Object.assign({}, t, { cover: data }));
            if (document.getElementById("trackTitle").innerText === coverTarget) setPlayerCover(coverTarget, data);
            await loadOfflineTracks();
        }
    } catch (err) {}
});

// ---------- IndexedDB (версия 2: добавлены плейлисты) ----------
let db;
const request = indexedDB.open("OfflineMusicDB", 2);
request.onupgradeneeded = e => {
    db = e.target.result;
    if (!db.objectStoreNames.contains("tracks")) db.createObjectStore("tracks", { keyPath: "title" });
    if (!db.objectStoreNames.contains("playlists")) db.createObjectStore("playlists", { keyPath: "name" });
};
request.onsuccess = e => {
    db = e.target.result;
    loadOfflineTracks();
};

function getAll(store) {
    return new Promise(resolve => {
        const r = db.transaction(store, "readonly").objectStore(store).getAll();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => resolve([]);
    });
}
function putRec(store, rec) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).put(rec);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
    });
}
function delRec(store, key) {
    return new Promise(resolve => {
        const tx = db.transaction(store, "readwrite");
        tx.objectStore(store).delete(key);
        tx.oncomplete = resolve;
        tx.onerror = resolve;
    });
}

// ---------- Плеер и очередь ----------
function playTrack(title, url, canSave, cover) {
    document.getElementById("playerCard").style.display = "block";
    document.getElementById("trackTitle").innerText = title;
    clearTimeout(remarkTimer);
    document.getElementById("trackTitle").classList.remove("remark-title");
    commitListen();
    acc = 0;
    playStart = 0;
    listenTitle = title;
    lastT = 0;
    setPlayerCover(title, cover);
    document.getElementById("saveBtn").style.display = canSave ? "block" : "none";
    updatePlayerFavBtn(title);

    if (currentObjectUrl) {
        URL.revokeObjectURL(currentObjectUrl);
        currentObjectUrl = null;
    }
    if (url.startsWith("blob:")) currentObjectUrl = url;

    player.src = url;
    player.play().catch(() => {});

    if ("mediaSession" in navigator) {
        navigator.mediaSession.metadata = new MediaMetadata({ title: title, artist: "Music Mini App", artwork: cover ? [{ src: cover }] : [] });
    }
}

// ---------- Маленькие секреты и реплики плеера ----------
const fommyRemarks = [
    "Опять музыкальная сессия?", "Fommy одобряет этот выбор", "Неплохой вкус.",
    "Сегодня хороший день для музыки", "Ты помнишь про остальные треки?", "На повтор? Я не осуждаю.",
    "Музыка — лучший фон для мыслей", "Ещё один трек и всё?", "Ночной режим души активирован",
    "Этот трек что-то напоминает…", "Fommy на связи", "Время немного пожить в музыке"
];
let remarkTimer = 0;
function maybeShowPlayerRemark() {
    if (Math.random() >= 0.20) return;
    const title = document.getElementById("trackTitle");
    if (!title) return;
    const actual = listenTitle || title.textContent;
    title.textContent = fommyRemarks[Math.floor(Math.random() * fommyRemarks.length)];
    title.classList.add("remark-title");
    clearTimeout(remarkTimer);
    remarkTimer = setTimeout(() => {
        title.textContent = actual;
        title.classList.remove("remark-title");
    }, 3600);
}
const sticker = document.getElementById("secretSticker");
let secretLoading = false;
async function tapSecretSticker() {
    if (secretLoading) return;
    secretLoading = true;
    setStatus("Fommy found something...");
    try {
        const res = await api(`/search?query=${encodeURIComponent("Just Monika DDLC")}&limit=10`);
        const data = await res.json();
        if (!res.ok) throw new Error();
        const raw = Array.isArray(data) ? data : (data.results || data.items || [data]);
        const found = raw.filter(r => r && (r.file_url || r.url)).map(r => ({
            type:"search", title:r.title || "Just Monika", url:r.file_url || r.url,
            cover:r.cover || null, artist:r.artist || "Monika", duration:r.duration || 0
        }));
        const match = found.find(x => /just\s*monika|monika/i.test(x.title)) || found[0];
        if (!match) throw new Error();
        startQueue([match], 0);
        setStatus("Secret unlocked ♡");
    } catch (e) { setStatus("Секрет пока не найден. Попробуй позже."); }
    finally { secretLoading = false; }
}
if (sticker) {
    sticker.addEventListener("click", tapSecretSticker);
    sticker.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); tapSecretSticker(); } });
}

function shuffleTail(items, keepIdx) {
    const head = items[keepIdx];
    const rest = items.filter((_, i) => i !== keepIdx);
    for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    return [head, ...rest];
}

function startQueue(items, index) {
    if (!items.length) return;
    const idx = index || 0;
    unshuffledQueue = items.slice();
    if (shuffleOn && items.length > 1) {
        queue = shuffleTail(items, idx);
        playIndex(0);
    } else {
        queue = items.slice();
        playIndex(idx);
    }
}

async function playIndex(i) {
    if (i < 0 || i >= queue.length) return;
    qi = i;
    const item = queue[i];
    const token = ++playToken;
    document.getElementById("queueInfo").innerText =
        queue.length > 1 ? `Трек ${qi + 1} из ${queue.length}` : "";

    if (item.type === "offline") {
        currentTrack = null;
        playTrack(item.title, URL.createObjectURL(item.blob), false, item.cover);
    } else if (item.type === "search") {
        setStatus("Загружаю трек...");
        currentTrack = { title: item.title, url: item.url, cover: item.cover, artist: item.artist };
        playTrack(item.title, item.url, true, item.cover);
    } else if (item.type === "upload") {
        setStatus("Загружаю трек...");
        try {
            const res = await api(`/tg_file/${item.id}`);
            if (!res.ok) throw new Error();
            const blob = await res.blob();
            if (token !== playToken) return; // пока грузилось, выбрали другой трек
            currentTrack = { title: item.title, blob: blob };
            setStatus("");
            playTrack(item.title, URL.createObjectURL(blob), true);
        } catch (e) {
            if (token === playToken) setStatus("Не удалось загрузить трек из Telegram");
            return;
        }
    }
    pendingPlayTitle = item.title;
    if (document.getElementById("queueModal").classList.contains("open")) renderQueueModal();
}

function nextTrack() {
    if (!queue.length) return;
    playIndex((qi + 1) % queue.length);
}

function prevTrack() {
    if (!queue.length) return;
    if (player.currentTime > 3 || queue.length === 1) {
        player.currentTime = 0;
        return;
    }
    playIndex((qi - 1 + queue.length) % queue.length);
}

function toggleRepeat() {
    repeatMode = repeatMode === "off" ? "all" : (repeatMode === "all" ? "one" : "off");
    const btn = document.getElementById("repeatBtn");
    btn.classList.toggle("on", repeatMode !== "off");
    btn.classList.toggle("one", repeatMode === "one");
}

function toggleShuffle() {
    shuffleOn = !shuffleOn;
    document.getElementById("shuffleBtn").classList.toggle("on", shuffleOn);
    if (!queue.length) return;
    const cur = queue[qi];
    if (shuffleOn) {
        unshuffledQueue = queue.slice();
        if (queue.length > 1 && qi >= 0) {
            queue = shuffleTail(queue, qi);
            qi = 0;
        }
    } else if (unshuffledQueue.length) {
        queue = unshuffledQueue.slice();
        const found = queue.indexOf(cur);
        qi = found >= 0 ? found : 0;
    }
    document.getElementById("queueInfo").innerText =
        queue.length > 1 ? `Трек ${qi + 1} из ${queue.length}` : "";
    if (document.getElementById("queueModal").classList.contains("open")) renderQueueModal();
}

function closeModal(id) {
    document.getElementById(id).classList.remove("open");
}

function openQueueModal() {
    renderQueueModal();
    document.getElementById("queueModal").classList.add("open");
}

function renderQueueModal() {
    const box = document.getElementById("queueList");
    if (!queue.length) {
        box.innerHTML = '<div class="muted">Очередь пуста</div>';
        return;
    }
    box.innerHTML = "";
    queue.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "qrow" + (idx === qi ? " cur" : "");
        const btn = document.createElement("button");
        btn.className = "track-btn";
        btn.appendChild(thumb(item.title, item.cover));
        const tt = document.createElement("span");
        tt.className = "tt";
        tt.textContent = item.title;
        btn.appendChild(tt);
        btn.onclick = () => playIndex(idx);
        row.appendChild(btn);

        const up = document.createElement("button");
        up.className = "small-btn";
        up.innerHTML = ICON["↑"];
        up.disabled = idx === 0;
        up.onclick = () => moveQueueItem(idx, -1);

        const dn = document.createElement("button");
        dn.className = "small-btn";
        dn.innerHTML = ICON["↓"];
        dn.disabled = idx === queue.length - 1;
        dn.onclick = () => moveQueueItem(idx, 1);

        const rm = document.createElement("button");
        rm.className = "small-btn del-btn";
        rm.innerHTML = ICON["✕"];
        rm.onclick = () => removeQueueItem(idx);

        row.append(up, dn, rm);
        box.appendChild(row);
    });
}

function moveQueueItem(idx, dir) {
    const target = idx + dir;
    if (target < 0 || target >= queue.length) return;
    [queue[idx], queue[target]] = [queue[target], queue[idx]];
    if (qi === idx) qi = target;
    else if (qi === target) qi = idx;
    document.getElementById("queueInfo").innerText =
        queue.length > 1 ? `Трек ${qi + 1} из ${queue.length}` : "";
    renderQueueModal();
}

function removeQueueItem(idx) {
    const removed = queue.splice(idx, 1)[0];
    const u = unshuffledQueue.indexOf(removed);
    if (u >= 0) unshuffledQueue.splice(u, 1);
    if (!queue.length) {
        qi = -1;
        document.getElementById("queueInfo").innerText = "";
        renderQueueModal();
        return;
    }
    if (idx < qi) qi--;
    else if (idx === qi) {
        qi = Math.min(qi, queue.length - 1);
        playIndex(qi);
        return;
    }
    document.getElementById("queueInfo").innerText =
        queue.length > 1 ? `Трек ${qi + 1} из ${queue.length}` : "";
    renderQueueModal();
}

// Когда трек закончился, включаем следующий
player.addEventListener("ended", () => {
    if (repeatMode === "one") {
        player.currentTime = 0;
        player.play().catch(() => {});
    } else if (queue.length > 1 && (qi < queue.length - 1 || repeatMode === "all")) {
        nextTrack();
    } else if (queue.length === 1 && repeatMode === "all") {
        player.currentTime = 0;
        player.play().catch(() => {});
    }
});

// Управление из шторки уведомлений
if ("mediaSession" in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => player.play());
    ms.setActionHandler("pause", () => player.pause());
    ms.setActionHandler("previoustrack", prevTrack);
    ms.setActionHandler("nexttrack", nextTrack);
    ms.setActionHandler("seekbackward", () => { player.currentTime = Math.max(0, player.currentTime - 10); });
    ms.setActionHandler("seekforward", () => { player.currentTime += 10; });
}

// ---------- Случайные фразы Fommy: 3% + 2% ----------
(function chooseFommyPhrase() {
    const roll = Math.floor(Math.random() * 100);
    const eyebrow = document.querySelector(".eyebrow");
    if (!eyebrow) return;
    if (roll < 3) eyebrow.textContent = "Just Firuza!";
    else if (roll < 5) eyebrow.textContent = "Absolute and I look it";
})();

// ---------- Поиск ----------
let searchItems = [];

async function searchTrack() {
    const query = document.getElementById("searchInput").value.trim();
    if (!query) return;
    const btn = document.getElementById("searchBtn");
    const box = document.getElementById("searchResults");
    btn.disabled = true;
    box.innerHTML = "";
    setStatus("Ищу варианты...");

    try {
        const res = await api(`/search?query=${encodeURIComponent(query)}&limit=10`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Ошибка поиска");

        const rawList = Array.isArray(data) ? data
            : (Array.isArray(data.results) ? data.results
            : (Array.isArray(data.items) ? data.items : [data]));

        searchItems = rawList
            .filter(r => r && (r.file_url || r.url))
            .map(r => ({
                type: "search",
                title: r.title || query,
                url: r.file_url || r.url,
                cover: r.cover || null,
                artist: r.artist || "",
                duration: r.duration || 0
            }));

        if (!searchItems.length) {
            setStatus("Ничего не найдено");
            rememberSearch(query);
            return;
        }
        rememberSearch(query);
        setStatus(`Найдено вариантов: ${searchItems.length}`);
        renderSearchResults();
    } catch (err) {
        setStatus("Ошибка: " + (err.message || "попробуйте ещё раз"));
    } finally {
        btn.disabled = false;
    }
}

function renderSearchResults() {
    const box = document.getElementById("searchResults");
    box.innerHTML = "";
    searchItems.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "row tr";

        const play = document.createElement("button");
        play.className = "track-btn";
        play.appendChild(thumb(item.title, item.cover));

        const col = document.createElement("span");
        col.className = "tcol";
        const tt = document.createElement("span");
        tt.className = "tt";
        tt.textContent = item.title;
        col.appendChild(tt);

        const subParts = [];
        if (item.artist) subParts.push(item.artist);
        if (item.duration) subParts.push(fmt(item.duration));
        if (subParts.length) {
            const sub = document.createElement("span");
            sub.className = "tsub";
            sub.textContent = subParts.join(" · ");
            col.appendChild(sub);
        }

        play.appendChild(col);
        play.onclick = () => startQueue(searchItems, idx);

        const dl = document.createElement("button");
        dl.className = "small-btn";
        dl.setAttribute("aria-label", "Сохранить офлайн");
        dl.innerHTML = ICON["⬇"];
        dl.onclick = () => saveSearchItem(item);

        row.append(play, dl);
        box.appendChild(row);
    });
}

async function saveSearchItem(item) {
    if (!item) return;
    setStatus(`Сохраняю «${item.title}»...`);
    try {
        const response = await api(item.url);
        if (!response.ok) throw new Error();
        const blob = await response.blob();
        let cover = null;
        if (item.cover) { try { cover = await urlToDataURL(item.cover); } catch (e) {} }
        const artist = parseArtist(item.title) ? "" : (item.artist || "");
        await putTrack(item.title, blob, { cover: cover, artist: artist });
        setStatus(`Сохранено: ${item.title}`);
    } catch (e) {
        setStatus("Не удалось сохранить трек");
    }
}

document.getElementById("searchInput").addEventListener("keydown", e => {
    if (e.key === "Enter") searchTrack();
});
document.getElementById("searchInput").addEventListener("focus", renderSearchHistory);
document.getElementById("searchInput").addEventListener("input", () => {
    if (!document.getElementById("searchInput").value.trim()) renderSearchHistory();
    else document.getElementById("searchHistory").classList.remove("show");
});

// ---------- История поиска (последние 10 запросов, локально) ----------
function getSearchHistory() {
    try { const a = JSON.parse(localStorage.getItem("fommySearchHistory") || "[]"); return Array.isArray(a) ? a.slice(0,10) : []; }
    catch (e) { return []; }
}
function rememberSearch(query) {
    if (!query) return;
    const next = [query, ...getSearchHistory().filter(x => x.toLowerCase() !== query.toLowerCase())].slice(0,10);
    try { localStorage.setItem("fommySearchHistory", JSON.stringify(next)); } catch (e) {}
    renderSearchHistory();
}
function renderSearchHistory() {
    const box = document.getElementById("searchHistory");
    const input = document.getElementById("searchInput");
    if (!box || input.value.trim()) { if (box) box.classList.remove("show"); return; }
    const items = getSearchHistory();
    if (!items.length) { box.classList.remove("show"); box.innerHTML = ""; return; }
    box.innerHTML = '<div class="search-history-head"><span class="muted">Недавние запросы</span><button class="small-btn" id="clearSearchHistory">Очистить</button></div>';
    items.forEach(q => {
        const b = document.createElement("button"); b.className = "history-chip"; b.textContent = q;
        b.onclick = () => { input.value = q; searchTrack(); };
        box.appendChild(b);
    });
    box.querySelector("#clearSearchHistory").onclick = () => { try { localStorage.removeItem("fommySearchHistory"); } catch(e){} renderSearchHistory(); };
    box.classList.add("show");
}

async function sendStat(title) {
    try {
        await api(`/stat?title=${encodeURIComponent(title)}`, { method: "POST" });
        loadStats();
    } catch (e) {}
}

// ---------- Офлайн-треки ----------
async function saveOffline() {
    if (!currentTrack) return;
    setStatus("Сохраняю в память телефона...");
    try {
        let blob = currentTrack.blob;
        if (!blob) {
            const response = await fetch(currentTrack.url);
            if (!response.ok) throw new Error();
            blob = await response.blob();
        }
        let cover = null;
        if (currentTrack.cover) { try { cover = await urlToDataURL(currentTrack.cover); } catch (e) {} }
        const artist = parseArtist(currentTrack.title) ? "" : (currentTrack.artist || "");
        await putTrack(currentTrack.title, blob, { cover: cover, artist: artist });
        setStatus("Сохранено в офлайн!");
    } catch (e) {
        setStatus("Не удалось сохранить трек");
    }
}

async function putTrack(title, blob, extra) {
    try {
        const existing = offlineTracks.find(t => t.title === title);
        const added = existing && existing.added ? existing.added : Date.now();
        await putRec("tracks", {
            title: title, audio: blob, added: added,
            cover: (extra && extra.cover) || (existing && existing.cover) || null,
            artist: (extra && extra.artist) || (existing && existing.artist) || ""
        });
    } catch (e) {
        setStatus("Не хватило памяти или доступ запрещён");
        throw e;
    }
    await loadOfflineTracks();
}

document.getElementById("fileInput").addEventListener("change", async e => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    let added = 0;
    for (const file of files) {
        try {
            await putTrack(file.name.replace(/\.[^.]+$/, ""), file);
            added++;
        } catch (err) {}
    }
    if (added) setStatus(`Добавлено треков: ${added}`);
});

function offlineQueueItems() {
    return sortedOffline().map(t => ({ type: "offline", title: t.title, blob: t.audio, cover: t.cover }));
}

function playAllOffline() {
    startQueue(offlineQueueItems(), 0);
}

function makeRow(label, onPlay, buttons) {
    const row = document.createElement("div");
    row.className = "row tr";
    const play = document.createElement("button");
    play.className = "track-btn";
    const baseTitle = label.replace(/ \(\d+×\)$/, "");
    const ot = offlineTracks.find(o => o.title === baseTitle);
    play.appendChild(thumb(baseTitle, ot && ot.cover));
    const tt = document.createElement("span");
    tt.className = "tt";
    tt.textContent = label;
    play.appendChild(tt);
    play.onclick = onPlay;
    row.appendChild(play);
    buttons.forEach(b => {
        const btn = document.createElement("button");
        btn.className = "small-btn " + b.cls;
        btn.innerHTML = ICON[b.text] || b.text;
        btn.onclick = b.onClick;
        row.appendChild(btn);
    });
    return row;
}

function fmtBytes(bytes) {
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " КБ";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " МБ";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " ГБ";
}

async function updateStorageInfo() {
    const el = document.getElementById("storageInfo");
    if (!el) return;
    const audioBytes = offlineTracks.reduce((s, t) => s + (t.audio && t.audio.size ? t.audio.size : 0), 0);
    let txt = `Аудио офлайн: ${fmtBytes(audioBytes)} · треков: ${offlineTracks.length}`;
    if (navigator.storage && navigator.storage.estimate) {
        try {
            const est = await navigator.storage.estimate();
            if (est && est.usage != null && est.quota) {
                txt += ` (всего занято ${fmtBytes(est.usage)} из ${fmtBytes(est.quota)})`;
            }
        } catch (e) {}
    }
    el.textContent = txt;
}

async function loadOfflineTracks() {
    offlineTracks = await getAll("tracks");
    document.getElementById("pillTracks").textContent = "Офлайн: " + offlineTracks.length;
    renderOffline();
    renderArtists();
    loadPlaylists();
    updateStorageInfo();
}

const openArtists = new Set();
function renderArtists() {
    const box = document.getElementById("artists");
    const groups = new Map();
    offlineTracks.forEach(t => {
        const a = artistOf(t);
        if (!groups.has(a)) groups.set(a, []);
        groups.get(a).push(t);
    });
    const q = (document.getElementById("artistFilter").value || "").trim().toLowerCase();
    const cmp = (a, b) => a.localeCompare(b, "ru", { sensitivity: "base" });
    let names = Array.from(groups.keys()).sort(cmp);
    if (q) {
        names = names.filter(name =>
            name.toLowerCase().includes(q) ||
            groups.get(name).some(t => t.title.toLowerCase().includes(q))
        );
    }
    box.innerHTML = names.length ? "" : (q ? "Ничего не найдено" : "Сохрани треки офлайн, и они сгруппируются по авторам.");
    names.forEach(name => {
        const tracks = groups.get(name).sort((a, b) => cmp(a.title, b.title));
        const items = tracks.map(t => ({ type: "offline", title: t.title, blob: t.audio, cover: t.cover }));
        const d = document.createElement("details");
        d.open = openArtists.has(name);
        d.addEventListener("toggle", () => { if (d.open) openArtists.add(name); else openArtists.delete(name); });
        const sum = document.createElement("summary");
        const withCover = tracks.find(t => t.cover);
        sum.appendChild(thumb(name, withCover && withCover.cover));
        const nm = document.createElement("span");
        nm.className = "tt";
        nm.textContent = `${name} (${tracks.length})`;
        sum.appendChild(nm);
        d.appendChild(sum);
        const act = document.createElement("div");
        act.className = "row actions";
        const all = document.createElement("button");
        all.className = "primary";
        all.innerHTML = svg("play") + "Играть всё";
        all.onclick = () => startQueue(items, 0);
        act.appendChild(all);
        d.appendChild(act);
        tracks.forEach((t, idx) => d.appendChild(makeRow(t.title, () => startQueue(items, idx), [])));
        box.appendChild(d);
    });
}

const FAV_NAME = "Избранное";
let favFilterOnly = false;

function isFav(title) {
    const fav = playlists.find(p => p.name === FAV_NAME);
    return !!(fav && fav.tracks.includes(title));
}

function updatePlayerFavBtn(title) {
    const btn = document.getElementById("playerFavBtn");
    if (!btn) return;
    const hasOffline = offlineTracks.some(t => t.title === title);
    btn.style.display = hasOffline ? "block" : "none";
    btn.classList.toggle("on", hasOffline && isFav(title));
}

async function toggleFavorite(title) {
    let fav = playlists.find(p => p.name === FAV_NAME);
    if (!fav) {
        fav = { name: FAV_NAME, tracks: [] };
    }
    if (fav.tracks.includes(title)) {
        fav.tracks = fav.tracks.filter(t => t !== title);
        setStatus("Убрано из «Избранного»");
    } else {
        fav.tracks.push(title);
        setStatus("Добавлено в «Избранное»");
    }
    await putRec("playlists", fav);
    await loadPlaylists();
    renderOffline();
    updatePlayerFavBtn(document.getElementById("trackTitle").innerText);
}

function toggleCurrentFav() {
    const title = document.getElementById("trackTitle").innerText;
    if (title) toggleFavorite(title);
}

function toggleFavFilter() {
    favFilterOnly = !favFilterOnly;
    document.getElementById("favFilterBtn").classList.toggle("primary", favFilterOnly);
    renderOffline();
}

function renderOffline() {
    const list = document.getElementById("offlineList");
    const q = (document.getElementById("libFilter").value || "").trim().toLowerCase();
    const sorted = sortedOffline().filter(t =>
        (!favFilterOnly || isFav(t.title)) &&
        (!q || t.title.toLowerCase().includes(q) || artistOf(t).toLowerCase().includes(q))
    );
    const items = sorted.map(t => ({ type: "offline", title: t.title, blob: t.audio, cover: t.cover }));
    list.innerHTML = sorted.length ? "" : ((q || favFilterOnly) ? "Ничего не найдено" : "Пока пусто");
    sorted.forEach((track, idx) => {
        list.appendChild(makeRow(
            trackLabel(track.title),
            () => startQueue(items, idx),
            [
                { text: "♥", cls: "fav-btn" + (isFav(track.title) ? " on" : ""), onClick: () => toggleFavorite(track.title) },
                { text: "⋯", cls: "add-btn", onClick: () => editTrack(track.title) }
            ]
        ));
    });
}

let editTarget = "";
function editTrack(title) {
    const t = offlineTracks.find(x => x.title === title);
    if (!t) return;
    editTarget = title;
    document.getElementById("editTitle").value = t.title;
    document.getElementById("editArtist").value = t.artist || "";
    document.getElementById("editModal").classList.add("open");
}

function editAction(kind) {
    const t = editTarget;
    closeModal("editModal");
    if (kind === "cover") pickCover(t);
    else if (kind === "playlist") addToPlaylist(t);
    else if (kind === "delete") deleteTrack(t);
}

async function saveTrackEdit() {
    const t = offlineTracks.find(x => x.title === editTarget);
    if (!t) { closeModal("editModal"); return; }
    const newTitle = document.getElementById("editTitle").value.trim();
    const newArtist = document.getElementById("editArtist").value.trim();
    if (!newTitle) return;
    if (newTitle !== editTarget && offlineTracks.some(x => x.title === newTitle)) {
        setStatus("Трек с таким названием уже есть");
        return;
    }
    const updated = Object.assign({}, t, { title: newTitle, artist: newArtist });
    if (newTitle !== editTarget) {
        await delRec("tracks", editTarget);
    }
    await putRec("tracks", updated);
    if (newTitle !== editTarget) {
        for (const p of playlists) {
            if (p.tracks.includes(editTarget)) {
                p.tracks = p.tracks.map(x => x === editTarget ? newTitle : x);
                await putRec("playlists", p);
            }
        }
        try {
            const c = getPlays();
            if (c[editTarget] != null) {
                c[newTitle] = (c[newTitle] || 0) + c[editTarget];
                delete c[editTarget];
                localStorage.setItem("playCounts", JSON.stringify(c));
            }
        } catch (e) {}
        if (document.getElementById("trackTitle").innerText === editTarget) {
            document.getElementById("trackTitle").innerText = newTitle;
        }
    }
    closeModal("editModal");
    await loadOfflineTracks();
}

async function deleteTrack(title) {
    await delRec("tracks", title);
    loadOfflineTracks();
}

// ---------- Плейлисты (хранятся на телефоне) ----------
document.getElementById("playlistSelect").addEventListener("change", e => {
    selectedPlaylist = e.target.value;
});

async function createPlaylist() {
    const input = document.getElementById("playlistName");
    const name = input.value.trim();
    if (!name) return;
    const all = await getAll("playlists");
    if (all.some(p => p.name === name)) {
        setStatus("Такой плейлист уже есть");
        return;
    }
    await putRec("playlists", { name: name, tracks: [] });
    input.value = "";
    selectedPlaylist = name;
    setStatus(`Плейлист «${name}» создан`);
    loadPlaylists();
}

async function loadPlaylists() {
    playlists = await getAll("playlists");
    const have = new Set(offlineTracks.map(t => t.title));

    const select = document.getElementById("playlistSelect");
    select.innerHTML = "";
    playlists.forEach(p => {
        const o = document.createElement("option");
        o.value = p.name;
        o.textContent = p.name;
        select.appendChild(o);
    });
    if (!playlists.some(p => p.name === selectedPlaylist)) {
        selectedPlaylist = playlists.length ? playlists[0].name : "";
    }
    select.value = selectedPlaylist;

    const box = document.getElementById("playlists");
    box.innerHTML = playlists.length ? "" : "Плейлистов пока нет";
    playlists.forEach(p => {
        const tracks = p.tracks.filter(t => have.has(t));

        const d = document.createElement("details");
        d.open = openPlaylists.has(p.name);
        d.addEventListener("toggle", () => {
            if (d.open) openPlaylists.add(p.name); else openPlaylists.delete(p.name);
        });

        const sum = document.createElement("summary");
        sum.textContent = `${p.name} (${tracks.length})`;
        d.appendChild(sum);

        const actions = document.createElement("div");
        actions.className = "row actions";
        const playAll = document.createElement("button");
        playAll.className = "primary"; playAll.innerHTML = svg("play") + "Играть всё";
        playAll.onclick = () => playPlaylist(p.name, 0);
        const del = document.createElement("button");
        del.className = "del-btn";
        del.innerText = "Удалить плейлист";
        del.onclick = () => deletePlaylist(p.name);
        actions.appendChild(playAll);
        actions.appendChild(del);
        d.appendChild(actions);

        tracks.forEach((t, idx) => {
            d.appendChild(makeRow(
                t,
                () => playPlaylist(p.name, idx),
                [{ text: "✕", cls: "del-btn", onClick: () => removeFromPlaylist(p.name, t) }]
            ));
        });
        box.appendChild(d);
    });
}

async function addToPlaylist(title) {
    const p = playlists.find(x => x.name === selectedPlaylist);
    if (!p) {
        setStatus("Сначала создай плейлист");
        return;
    }
    if (p.tracks.includes(title)) {
        setStatus("Этот трек уже в плейлисте");
        return;
    }
    p.tracks.push(title);
    await putRec("playlists", p);
    setStatus(`Добавлено в «${p.name}»`);
    loadPlaylists();
}

async function removeFromPlaylist(name, title) {
    const p = playlists.find(x => x.name === name);
    if (!p) return;
    p.tracks = p.tracks.filter(t => t !== title);
    await putRec("playlists", p);
    loadPlaylists();
}

async function deletePlaylist(name) {
    await delRec("playlists", name);
    loadPlaylists();
}

function playPlaylist(name, index) {
    const p = playlists.find(x => x.name === name);
    if (!p) return;
    const items = p.tracks
        .map(t => offlineTracks.find(o => o.title === t))
        .filter(Boolean)
        .map(o => ({ type: "offline", title: o.title, blob: o.audio, cover: o.cover }));
    if (!items.length) {
        setStatus("В плейлисте пока нет треков");
        return;
    }
    startQueue(items, index);
}

// ---------- Треки, загруженные через чат с ботом ----------
async function loadUploads() {
    const list = document.getElementById("uploadsList");
    try {
        const res = await api("/my_uploads");
        const items = await res.json();
        if (!res.ok) throw new Error();
        uploadItems = items;
        renderUploads();
    } catch (e) {
        list.innerText = "Недоступно (нет интернета)";
    }
}

function renderUploads() {
    const list = document.getElementById("uploadsList");
    const sorted = sortList(uploadItems, u => u.title, u => u.id);
    const queueItems = sorted.map(u => ({ type: "upload", id: u.id, title: u.title }));
    list.innerHTML = sorted.length ? "" : "Пока пусто";
    sorted.forEach((item, idx) => {
        list.appendChild(makeRow(
            trackLabel(item.title),
            () => startQueue(queueItems, idx),
            [{
                text: "✕", cls: "del-btn",
                onClick: async () => {
                    await api(`/my_uploads/${item.id}`, { method: "DELETE" }).catch(() => {});
                    loadUploads();
                }
            }]
        ));
    });
}

// ---------- Статистика ----------
function fmtDur(sec) {
    sec = sec || 0;
    if (sec < 60) return sec + " сек";
    if (sec < 3600) return Math.round(sec / 60) + " мин";
    return Math.floor(sec / 3600) + " ч " + Math.round((sec % 3600) / 60) + " мин";
}

async function loadStats() {
    const box = document.getElementById("statsText");
    try {
        const res = await api("/stats");
        const d = await res.json();
        if (!res.ok) throw new Error();
        box.innerHTML = [["Сегодня", "day"], ["Неделя", "week"], ["Месяц", "month"]]
            .map(([l, k]) => `<div class="sc"><span>${l}</span><b>${fmtDur(d["sec_" + k])}</b><span>запусков: ${d[k]}</span></div>`)
            .join("");
    } catch (e) {
        box.innerText = "Статистика недоступна (нет интернета)";
    }
}

let trackStats = [];
async function loadTrackStats() {
    try {
        const res = await api("/track_stats");
        const d = await res.json();
        if (!res.ok) throw new Error();
        trackStats = d;
        renderTrackStats();
    } catch (e) {
        document.getElementById("trackStats").innerText = "Недоступно (нет интернета)";
    }
}

function renderTrackStats() {
    const box = document.getElementById("trackStats");
    if (!trackStats.length) { box.innerText = "Пока нет данных"; return; }
    const least = document.getElementById("statSort").value === "least";
    const arr = trackStats.slice().sort((a, b) => least ? a.seconds - b.seconds : b.seconds - a.seconds);
    box.innerHTML = "";
    arr.forEach(t => {
        const row = document.createElement("div");
        row.className = "srow";
        const ot = offlineTracks.find(o => o.title === t.title);
        row.appendChild(thumb(t.title, ot && ot.cover));
        const tt = document.createElement("span");
        tt.className = "tt";
        tt.textContent = t.title;
        const sm = document.createElement("div");
        sm.className = "sm";
        sm.innerText = fmtDur(t.seconds);
        const sub = document.createElement("span");
        sub.innerText = `запусков: ${t.plays}`;
        sm.appendChild(sub);
        row.appendChild(tt);
        row.appendChild(sm);
        box.appendChild(row);
    });
}
document.getElementById("statSort").addEventListener("change", renderTrackStats);

// ---------- Учёт времени прослушивания ----------
let listenTitle = "";
let lastT = 0;
let acc = 0;
let flushing = false;
function pendingGet() { try { return JSON.parse(localStorage.getItem("pendingListen") || "{}"); } catch (e) { return {}; } }
function pendingSet(o) { try { localStorage.setItem("pendingListen", JSON.stringify(o)); } catch (e) {} }
let playStart = 0;
let pendingPlayTitle = "";
function getCalendarData() {
    try { return JSON.parse(localStorage.getItem("fommyListenCalendar") || "{}"); } catch (e) { return {}; }
}
function recordCalendarSeconds(seconds) {
    if (!(seconds > 0)) return;
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}`;
    const data = getCalendarData();
    data[key] = (data[key] || 0) + seconds;
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 45);
    Object.keys(data).forEach(k => { if (new Date(k) < cutoff) delete data[k]; });
    try { localStorage.setItem("fommyListenCalendar", JSON.stringify(data)); } catch (e) {}
}
function renderListenCalendar() {
    const grid = document.getElementById("calendarGrid");
    if (!grid) return;
    const data = getCalendarData();
    const today = new Date();
    const days = [];
    let total = 0, max = 0;
    for (let i=34; i>=0; i--) {
        const d = new Date(today); d.setDate(today.getDate()-i);
        const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
        const sec = Math.round(data[key] || 0); total += sec; max = Math.max(max,sec);
        days.push({d,key,sec});
    }
    grid.innerHTML = "";
    const todayKey = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,"0")}-${String(today.getDate()).padStart(2,"0")}`;
    days.forEach(({d,key,sec}) => {
        const cell = document.createElement("div");
        const level = sec <= 0 ? 0 : sec < 600 ? 1 : sec < 1800 ? 2 : 3;
        cell.className = "calendar-day" + (key === todayKey ? " today" : "");
        cell.dataset.level = level;
        cell.title = `${d.toLocaleDateString("ru-RU")}: ${fmtDur(sec)}`;
        cell.setAttribute("aria-label", cell.title);
        grid.appendChild(cell);
    });
    const totalEl = document.getElementById("calendarTotal");
    if (totalEl) totalEl.textContent = total < 3600 ? `${Math.round(total/60)} мин` : `${(total/3600).toFixed(1)} ч`;
}
function tickListen() {
    if (playStart) {
        const n = Date.now();
        const elapsed = Math.max(0, Math.min(30, (n - playStart) / 1000));
        acc += elapsed;
        recordCalendarSeconds(elapsed);
        playStart = n;
    }
}
function commitListen() {
    tickListen();
    const whole = Math.floor(acc);
    if (listenTitle && whole >= 1) {
        const pnd = pendingGet();
        pnd[listenTitle] = (pnd[listenTitle] || 0) + whole;
        pendingSet(pnd);
        acc -= whole;
    }
}
async function flushListen() {
    if (flushing) return;
    flushing = true;
    try {
        const pnd = pendingGet();
        let sentAny = false;
        for (const title of Object.keys(pnd)) {
            const part = Math.min(pnd[title], 3000);
            const res = await api(`/listen?title=${encodeURIComponent(title)}&seconds=${part}`, { method: "POST" });
            if (!res.ok) break;
            sentAny = true;
            const cur = pendingGet();
            cur[title] = (cur[title] || 0) - part;
            if (cur[title] <= 0) delete cur[title];
            pendingSet(cur);
        }
        if (sentAny && document.getElementById("tab-stats").classList.contains("active")) {
            loadStats();
            loadTrackStats();
        }
    } catch (e) {}
    flushing = false;
}
player.addEventListener("playing", () => { if (!playStart) playStart = Date.now(); });
player.addEventListener("waiting", () => { tickListen(); playStart = 0; });
player.addEventListener("seeking", () => { tickListen(); playStart = 0; });
player.addEventListener("pause", () => { tickListen(); playStart = 0; commitListen(); flushListen(); });
player.addEventListener("ended", () => { tickListen(); playStart = 0; commitListen(); flushListen(); });
player.addEventListener("playing", () => setStatus(""));
player.addEventListener("playing", () => {
    if (!pendingPlayTitle) return;
    const t = pendingPlayTitle;
    pendingPlayTitle = "";
    addPlay(t);
    sendStat(t);
    prefetchNext();
});

// Пока играет текущий трек из поиска, сервер заранее скачивает следующий
const prefetched = new Set();
function prefetchNext() {
    const nxt = queue[qi + 1];
    if (!nxt || nxt.type !== "search" || prefetched.has(nxt.url)) return;
    prefetched.add(nxt.url);
    const ac = new AbortController();
    fetch(nxt.url, { signal: ac.signal }).then(() => ac.abort()).catch(() => {});
}
player.addEventListener("error", async () => {
    let msg = "Не удалось воспроизвести трек";
    try {
        const src = player.currentSrc || player.src;
        if (src && src.indexOf("/play/") !== -1) {
            const r = await fetch(src, { headers: { Range: "bytes=0-0" } });
            if (r.status === 429) msg = "Слишком много загрузок подряд, подожди минуту";
        }
    } catch (e) {}
    setStatus(msg);
});
document.addEventListener("visibilitychange", () => { if (document.hidden) { commitListen(); flushListen(); } });
setInterval(() => { commitListen(); flushListen(); if (document.getElementById("tab-stats").classList.contains("active")) renderListenCalendar(); }, 20000);
try { tg.setHeaderColor("#0a1422"); tg.setBackgroundColor("#0a1422"); } catch (e) {}

document.querySelectorAll("nav button").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll("nav button").forEach(b => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.id === "tab-" + btn.dataset.tab));
        window.scrollTo(0, 0);
        if (btn.dataset.tab === "stats") { commitListen(); renderListenCalendar(); flushListen().finally(() => { loadStats(); loadTrackStats(); loadFriendsStats(); }); }
    });
});

const playBtn = document.getElementById("playBtn");
const seek = document.getElementById("seek");
const fmt = t => isFinite(t) ? Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0") : "0:00";
playBtn.onclick = () => { if (player.paused) player.play().catch(() => {}); else player.pause(); };
player.addEventListener("play", () => { playBtn.innerHTML = svg("pause"); document.body.classList.add("player-playing"); });
player.addEventListener("pause", () => { playBtn.innerHTML = svg("play"); document.body.classList.remove("player-playing"); });
player.addEventListener("playing", maybeShowPlayerRemark);
player.addEventListener("loadedmetadata", () => { document.getElementById("tDur").innerText = fmt(player.duration); });
player.addEventListener("timeupdate", () => {
    document.getElementById("tCur").innerText = fmt(player.currentTime);
    if (player.duration) seek.value = (player.currentTime / player.duration) * 1000;
});
seek.addEventListener("input", () => { if (player.duration) player.currentTime = (seek.value / 1000) * player.duration; });

// ---------- Обои ----------
const WALLS = {
    navy: "linear-gradient(160deg,#0a1422,#0d2233 55%,#0a2a26)",
    deep: "radial-gradient(circle at 50% -10%,#16507a 0,#0a1422 65%)",
    forest: "linear-gradient(200deg,#0a1a18,#0f3a30 60%,#0a1422)",
    aurora: "radial-gradient(circle at 15% 10%,#0f6b52 0,transparent 45%),radial-gradient(circle at 90% 35%,#1b4d7a 0,transparent 50%),#0a1422",
    newyear: "radial-gradient(circle at 20% 8%,rgba(255,255,255,.16) 0,transparent 2%),radial-gradient(circle at 75% 18%,rgba(255,255,255,.14) 0,transparent 1.6%),radial-gradient(circle at 45% 32%,rgba(255,255,255,.12) 0,transparent 1.4%),linear-gradient(180deg,#071428,#0f2a3f 60%,#0a3a30)",
    night: "linear-gradient(180deg,#04070d,#0b1626)"
};
function getWall() { try { return localStorage.getItem("wall") || "navy"; } catch (e) { return "navy"; } }
function applyWall() {
    const id = getWall();
    const el = document.getElementById("wall");
    let img = null;
    try { img = localStorage.getItem("wallImg"); } catch (e) {}
    el.style.backgroundImage = (id === "img" && img) ? `url(${img})` : WALLS[id] || WALLS.navy;
    const box = document.getElementById("swatches");
    box.innerHTML = "";
    const ids = Object.keys(WALLS).concat(img ? ["img"] : []);
    ids.forEach(k => {
        const b = document.createElement("button");
        b.className = "sw" + (k === id ? " on" : "");
        b.style.backgroundImage = k === "img" ? `url(${img})` : WALLS[k];
        b.setAttribute("aria-label", "Обои " + k);
        b.onclick = () => setWall(k);
        box.appendChild(b);
    });
}
function setWall(id) {
    try { localStorage.setItem("wall", id); } catch (e) {}
    applyWall();
}
document.getElementById("wallInput").addEventListener("change", e => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
        const k = Math.min(1, 1200 / Math.max(img.width, img.height));
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        try {
            localStorage.setItem("wallImg", c.toDataURL("image/jpeg", 0.78));
            setWall("img");
            document.getElementById("wallMsg").innerText = "";
        } catch (err) {
            document.getElementById("wallMsg").innerText = "Не удалось сохранить фото, попробуй другое.";
        }
    };
    img.onerror = () => { document.getElementById("wallMsg").innerText = "Не удалось открыть файл."; };
    img.src = url;
});
applyWall();

const sortSelect = document.getElementById("sortSelect");
sortSelect.value = sortMode;
sortSelect.addEventListener("change", () => {
    sortMode = sortSelect.value;
    try { localStorage.setItem("sortMode", sortMode); } catch (e) {}
    renderOffline();
    renderUploads();
});

document.getElementById("libFilter").addEventListener("input", renderOffline);
document.getElementById("artistFilter").addEventListener("input", renderArtists);

// ---------- Telegram-профиль, приватность и друзья ----------
// ---------- Темы Fommy: выбор хранится локально ----------
function getFommyTheme() {
    try { const v = localStorage.getItem("fommyTheme"); return ["default","warm","retro"].includes(v) ? v : "default"; }
    catch (e) { return "default"; }
}
function setFommyTheme(theme) {
    if (!["default","warm","retro"].includes(theme)) theme = "default";
    try { localStorage.setItem("fommyTheme", theme); } catch (e) {}
    applyFommyTheme();
}
function applyFommyTheme() {
    const theme = getFommyTheme();
    document.body.dataset.theme = theme;
    document.querySelectorAll("[data-theme-choice]").forEach(b => b.classList.toggle("active", b.dataset.themeChoice === theme));
    try {
        const colors = { default:["#0a1422","#0a1422"], warm:["#241d19","#241d19"], retro:["#17131b","#17131b"] }[theme];
        tg.setHeaderColor(colors[0]); tg.setBackgroundColor(colors[1]);
    } catch (e) {}
}
document.querySelectorAll("[data-theme-choice]").forEach(b => b.addEventListener("click", () => setFommyTheme(b.dataset.themeChoice)));
applyFommyTheme();

function initTgProfile() {
    const u = tg.initDataUnsafe && tg.initDataUnsafe.user;
    if (u) {
        const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Пользователь";
        document.getElementById("tgName").textContent = fullName;
        document.getElementById("tgUsername").textContent = u.username ? "@" + u.username : `ID: ${u.id}`;
        const ava = document.getElementById("tgAvatar");
        if (u.photo_url) {
            ava.style.backgroundImage = `url("${String(u.photo_url).replace(/["\\\n\r]/g, "")}")`;
            ava.textContent = "";
        } else {
            ava.textContent = (fullName[0] || "?").toUpperCase();
        }
    }
    const toggle = document.getElementById("privacyToggle");
    try { toggle.checked = localStorage.getItem("hideListening") === "1"; } catch (e) {}
    toggle.addEventListener("change", async () => {
        const hidden = toggle.checked;
        try { localStorage.setItem("hideListening", hidden ? "1" : "0"); } catch (e) {}
        try {
            await api(`/privacy?hidden=${hidden ? 1 : 0}`, { method: "POST" });
        } catch (e) {}
    });
    api("/privacy").then(r => r.ok ? r.json() : null).then(d => {
        if (d && d.invite) inviteUrl = d.invite;
        if (d && typeof d.hidden === "boolean") {
            toggle.checked = d.hidden;
            try { localStorage.setItem("hideListening", d.hidden ? "1" : "0"); } catch (e) {}
        }
    }).catch(() => {});
}

let inviteUrl = "";
function shareInvite() {
    if (!inviteUrl) { setStatus("Ссылка ещё не готова, попробуй через пару секунд"); return; }
    const link = "https://t.me/share/url?url=" + encodeURIComponent(inviteUrl) + "&text=" + encodeURIComponent("Добавляйся ко мне в друзья в музыкальном боте!");
    if (tg.openTelegramLink) tg.openTelegramLink(link); else window.open(link, "_blank");
}

async function loadFriendsStats() {
    const box = document.getElementById("friendsList");
    try {
        const res = await api("/friends_stats");
        if (!res.ok) throw new Error();
        const list = await res.json();
        if (!Array.isArray(list) || !list.length) {
            box.innerText = "Друзей пока нет. Нажми «Пригласить друга» и отправь ссылку.";
            return;
        }
        box.innerHTML = "";
        list.forEach(f => {
            const row = document.createElement("div");
            row.className = "srow";
            row.appendChild(thumb(f.name || "Друг", f.photo_url || null));
            const meta = document.createElement("div");
            meta.className = "meta";
            const nm = document.createElement("div");
            nm.className = "tt";
            nm.style.fontWeight = "600";
            nm.textContent = f.name + (f.username ? ` (@${f.username})` : "");
            const tr = document.createElement("div");
            tr.className = "muted tt";
            tr.textContent = f.last_track || "Недавно слушал(а)";
            meta.append(nm, tr);
            const sm = document.createElement("div");
            sm.className = "sm";
            sm.innerText = fmtDur(f.seconds || 0);
            row.append(meta, sm);
            box.appendChild(row);
        });
    } catch (e) {
        box.innerText = "Не удалось загрузить список друзей";
    }
}

// ---------- Новогоднее оформление ----------
let nyOn = true;
try { nyOn = localStorage.getItem("newYear") !== "0"; } catch (e) {}
const snowCv = document.getElementById("snow");
const sctx = snowCv.getContext("2d");
let flakes = [];
let snowRaf = 0;
function sizeSnow() { snowCv.width = window.innerWidth; snowCv.height = window.innerHeight; }
function startSnow() {
    if (snowRaf || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    sizeSnow();
    flakes = Array.from({ length: 42 }, () => ({
        x: Math.random() * snowCv.width, y: Math.random() * snowCv.height,
        r: 1 + Math.random() * 2.2, v: 0.4 + Math.random() * 0.9, d: Math.random() * 6.28
    }));
    const tick = () => {
        sctx.clearRect(0, 0, snowCv.width, snowCv.height);
        sctx.fillStyle = "rgba(255,255,255,.8)";
        for (const f of flakes) {
            f.y += f.v; f.d += 0.01; f.x += Math.sin(f.d) * 0.4;
            if (f.y > snowCv.height + 4) { f.y = -4; f.x = Math.random() * snowCv.width; }
            sctx.beginPath(); sctx.arc(f.x, f.y, f.r, 0, 6.283); sctx.fill();
        }
        snowRaf = requestAnimationFrame(tick);
    };
    tick();
}
function stopSnow() { cancelAnimationFrame(snowRaf); snowRaf = 0; sctx.clearRect(0, 0, snowCv.width, snowCv.height); }
function applyNY() {
    document.body.classList.toggle("ny", nyOn);
    if (nyOn) startSnow(); else stopSnow();
}
(function buildGarland() {
    const g = document.getElementById("garland");
    const cols = ["#ff5d5d", "#ffd166", "#5be3a5", "#6ab7ff"];
    for (let i = 0; i < 16; i++) {
        const b = document.createElement("i");
        b.style.setProperty("--c", cols[i % 4]);
        b.style.animationDelay = (i * 0.25) + "s";
        g.appendChild(b);
    }
    const now = new Date();
    const year = now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
    document.getElementById("pillNy").textContent = "Новый " + year;
})();
document.addEventListener("visibilitychange", () => {
    if (!nyOn) return;
    if (document.hidden) { cancelAnimationFrame(snowRaf); snowRaf = 0; } else startSnow();
});
window.addEventListener("resize", () => { if (snowRaf) sizeSnow(); });
const nyToggle = document.getElementById("nyToggle");
nyToggle.checked = nyOn;
nyToggle.addEventListener("change", () => {
    nyOn = nyToggle.checked;
    try { localStorage.setItem("newYear", nyOn ? "1" : "0"); } catch (e) {}
    applyNY();
});
applyNY();

initTgProfile();
loadStats();
renderListenCalendar();
renderSearchHistory();
loadFriendsStats();
loadUploads();