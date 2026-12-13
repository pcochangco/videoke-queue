// Videoke Queue — zero-dependency Node server.
// One "player" phone (connected to the speaker) plays YouTube karaoke videos;
// everyone else joins the room from their own phone and adds songs.
// Real-time updates use Server-Sent Events (SSE). State lives in memory.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const YT_API_KEY = process.env.YT_API_KEY || '';
const MAX_PER_SINGER = Number(process.env.MAX_PER_SINGER || 3);
const ROOM_IDLE_MS = 12 * 60 * 60 * 1000; // drop rooms idle for 12h
const SEARCH_CACHE_MS = 24 * 60 * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');

/** @type {Map<string, any>} */
const rooms = new Map();
const searchCache = new Map();

// ---------- helpers ----------
const id = (n = 9) => crypto.randomBytes(n).toString('base64url');

function newRoomCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += letters[crypto.randomInt(letters.length)];
    if (!rooms.has(code)) return code;
  }
}

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 10_000) req.destroy();
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });
}

function parseVideoId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtu.be') return u.pathname.slice(1, 12) || null;
    if (host === 'youtube.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
      const m = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

async function videoTitle(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${videoId}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = await r.json();
    return { title: j.title, channel: j.author_name };
  } catch {
    return null;
  }
}

// Check a pasted video: can it play inside the app? Uses videos.list (1 unit from the
// 10,000 pool, not the 100 daily searches). Falls back to oEmbed without a key.
async function videoCheck(videoId, region) {
  if (!YT_API_KEY) {
    const meta = await videoTitle(videoId);
    return meta ? { ok: true, ...meta } : { ok: false, reason: 'unavailable' };
  }
  try {
    const params = new URLSearchParams({ part: 'snippet,status,contentDetails', id: videoId, key: YT_API_KEY });
    const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) { const meta = await videoTitle(videoId); return meta ? { ok: true, ...meta } : { ok: false, reason: 'unavailable' }; }
    const v = (await r.json()).items?.[0];
    if (!v) return { ok: false, reason: 'unavailable' };
    const title = decode(v.snippet?.title), channel = decode(v.snippet?.channelTitle);
    const rr = v.contentDetails?.regionRestriction;
    if (v.status?.privacyStatus === 'private') return { ok: false, reason: 'private', title };
    if (v.status?.embeddable === false) return { ok: false, reason: 'embed', title };
    if (v.contentDetails?.contentRating?.ytRating === 'ytAgeRestricted') return { ok: false, reason: 'age', title };
    if (region && rr && ((rr.blocked || []).includes(region) || (rr.allowed && !rr.allowed.includes(region)))) return { ok: false, reason: 'region', title };
    return { ok: true, title, channel };
  } catch {
    const meta = await videoTitle(videoId);
    return meta ? { ok: true, ...meta } : { ok: false, reason: 'unavailable' };
  }
}
const WHY = {
  embed: "The owner of this video doesn't allow it to play outside YouTube.",
  age: "Age-restricted videos can't play outside YouTube.",
  region: "This video isn't available in your country.",
  private: 'This video is private.',
  unavailable: "Couldn't find that video. It may be private, deleted, or blocked from playing outside YouTube.",
};

const decode = (s) =>
  String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// Length + view count, like YouTube shows. videos.list costs 1 unit for up to
// 50 videos and doesn't use the separate 100/day search allowance.
function isoDuration(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
  if (!m) return null;
  const [h, mi, se] = [m[1], m[2], m[3]].map((x) => Number(x || 0));
  const ss = String(se).padStart(2, '0');
  return h ? `${h}:${String(mi).padStart(2, '0')}:${ss}` : `${mi}:${ss}`;
}
async function addDetails(results) {
  if (!results.length) return;
  try {
    const params = new URLSearchParams({ part: 'contentDetails,statistics', id: results.map((r) => r.videoId).join(','), key: YT_API_KEY });
    const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params}`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return;
    const j = await r.json();
    const byId = new Map((j.items || []).map((v) => [v.id, v]));
    for (const res of results) {
      const v = byId.get(res.videoId);
      if (!v) continue;
      res.duration = isoDuration(v.contentDetails?.duration);
      res.views = v.statistics?.viewCount ? Number(v.statistics.viewCount) : null;
    }
  } catch {}
}

// Region-flavored "popular karaoke" feed shown before anyone searches.
const POPULAR_QUERY = {
  PH: 'OPM karaoke hits videoke', ID: 'karaoke lagu populer', MY: 'karaoke lagu popular', TH: 'คาราโอเกะ เพลงฮิต',
  VN: 'karaoke nhạc hot', JP: 'カラオケ 人気曲', KR: '노래방 인기곡', TW: 'KTV 熱門歌曲', HK: 'KTV 熱門歌曲',
  SG: 'karaoke hits', IN: 'karaoke songs hindi', US: 'karaoke hits', GB: 'karaoke hits', AU: 'karaoke hits',
};

// When the daily search allowance runs out, stop calling YouTube until it resets
// (midnight US Pacific time) instead of hammering it with failing requests.
let quotaUntil = 0;
function nextPacificMidnight() {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
  let t = Math.ceil(Date.now() / 3600000) * 3600000; // next whole hour (UTC)
  for (let i = 0; i < 26; i++, t += 3600000) if (Number(fmt.format(t)) === 0) return t;
  return Date.now() + 6 * 3600000;
}
const quotaError = () => ({ error: 'Daily search limit reached. Paste a YouTube link instead.', quota: true, resetAt: new Date(quotaUntil).toISOString() });

// One cached YouTube search (search.list + videos.list for length/views).
async function ytSearch(query, region, max, cacheMs, page = '') {
  const key = `${region}|${max}|${page}|${query.toLowerCase()}`;
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < cacheMs) return { results: cached.results, next: cached.next, cached: true };
  if (Date.now() < quotaUntil) return quotaError();
  const params = new URLSearchParams({
    part: 'snippet', type: 'video', maxResults: String(max), q: query,
    videoEmbeddable: 'true', videoSyndicated: 'true', key: YT_API_KEY,
  });
  if (region) params.set('regionCode', region);
  if (page) params.set('pageToken', page);
  try {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    if (!r.ok) {
      console.error('YouTube search error:', r.status, j?.error?.errors?.[0]?.reason, j?.error?.message);
      if (JSON.stringify(j).toLowerCase().includes('quota')) { quotaUntil = nextPacificMidnight(); return quotaError(); }
      return { error: 'Search failed. Paste a YouTube link instead.' };
    }
    const results = (j.items || []).map((it) => ({
      videoId: it.id.videoId,
      title: decode(it.snippet.title),
      channel: decode(it.snippet.channelTitle),
      thumb: it.snippet.thumbnails?.high?.url || it.snippet.thumbnails?.medium?.url || it.snippet.thumbnails?.default?.url,
      publishedAt: it.snippet.publishedAt,
    }));
    await addDetails(results);
    const next = j.nextPageToken || null;
    searchCache.set(key, { at: Date.now(), results, next });
    return { results, next };
  } catch {
    return { error: 'Search failed. Paste a YouTube link instead.' };
  }
}

// ---------- room logic ----------
function touch(room) { room.lastActive = Date.now(); }

// Fair order: round-robin by singer. Each pending item gets a "round" equal to
// how many songs that singer has already sung (or is singing) plus how many of
// their queued songs are ahead of it; sort by (round, addedAt). So someone who
// hasn't sung yet always goes before someone singing their 2nd song.
// Reserved items (host-bumped) always go first.
function orderedQueue(room) {
  // Default: first come, first served (reserved songs still go first).
  if (!room.fairTurns) {
    return [...room.queue].sort((a, b) => (b.reserved - a.reserved) || a.addedAt - b.addedAt);
  }
  const seen = new Map();
  for (const h of [...room.history, room.current]) {
    if (h) seen.set(h.singerId, (seen.get(h.singerId) || 0) + 1);
  }
  const withRound = [...room.queue]
    .sort((a, b) => a.addedAt - b.addedAt)
    .map((item) => {
      const r = seen.get(item.singerId) || 0;
      seen.set(item.singerId, r + 1);
      return { item, round: item.reserved ? -1 : r };
    });
  withRound.sort((a, b) => a.round - b.round || a.item.addedAt - b.item.addedAt);
  return withRound.map((x) => x.item);
}

function publicState(room) {
  const singerName = (sid) => room.singers.get(sid)?.name || '?';
  const pub = (it) => it && {
    id: it.id, videoId: it.videoId, title: it.title, channel: it.channel,
    singerId: it.singerId, singer: singerName(it.singerId), reserved: !!it.reserved,
  };
  return {
    code: room.code,
    current: pub(room.current),
    queue: orderedQueue(room).map(pub),
    history: room.history.slice(-20).reverse().map(pub),
    singers: [...room.singers.values()].map((s) => ({ id: s.id, name: s.name })),
    maxPerSinger: MAX_PER_SINGER,
    fairTurns: !!room.fairTurns,
    searchEnabled: !!YT_API_KEY,
    playerOnline: room.playerClients > 0,
  };
}

function broadcast(room) {
  touch(room);
  const payload = `data: ${JSON.stringify(publicState(room))}\n\n`;
  for (const res of room.clients) res.write(payload);
}

function advance(room) {
  if (room.current) room.history.push(room.current);
  const next = orderedQueue(room)[0] || null;
  if (next) room.queue = room.queue.filter((q) => q.id !== next.id);
  room.current = next;
  broadcast(room);
}

function auth(room, body) {
  const isHost = body.hostToken && body.hostToken === room.hostToken;
  const singer = room.singers.get(body.singerId);
  const isSinger = !!(singer && singer.token && singer.token === body.singerToken);
  return { isHost, isSinger, singer: isSinger ? singer : null };
}

// ---------- API ----------
async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (req.method === 'GET' && parts[1] === 'ping') return send(res, 200, { ok: true });

  if (req.method === 'GET' && (parts[1] === 'search' || parts[1] === 'popular')) {
    if (!YT_API_KEY) return send(res, 503, { error: 'Search is not set up. Paste a YouTube link instead.' });
    const region = /^[A-Z]{2}$/.test(url.searchParams.get('region') || '') ? url.searchParams.get('region') : '';
    let query, max = 15, cacheMs = SEARCH_CACHE_MS;
    if (parts[1] === 'popular') {
      query = POPULAR_QUERY[region] || 'karaoke hits';
      max = 24; cacheMs = 12 * 60 * 60 * 1000;
    } else {
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      if (!q) return send(res, 400, { error: 'Type a song name.' });
      query = /karaoke|videoke|minus one|instrumental/i.test(q) ? q : `${q} karaoke`;
    }
    const page = String(url.searchParams.get('page') || '').slice(0, 64).replace(/[^\w-]/g, '');
    const out = await ytSearch(query, region, max, cacheMs, page);
    return out.error ? send(res, 503, out) : send(res, 200, out);
  }

  if (req.method === 'POST' && parts[1] === 'rooms' && parts.length === 2) {
    const code = newRoomCode();
    const room = {
      code, hostToken: id(18), singers: new Map(), queue: [], current: null, history: [],
      clients: new Set(), playerClients: 0, lastActive: Date.now(),
      fairTurns: false, // host can turn on from the speaker phone
    };
    rooms.set(code, room);
    return send(res, 200, { code, hostToken: room.hostToken });
  }

  if (parts[1] !== 'rooms' || !parts[2]) return send(res, 404, { error: 'Not found' });

  // After a server restart (free hosting sleeps), the speaker screen re-creates
  // its room with the same code and the queue it remembers.
  if (req.method === 'POST' && parts[3] === 'restore') {
    const code = parts[2].toUpperCase();
    const body = await readJson(req);
    if (!/^[A-Z2-9]{4}$/.test(code) || typeof body.hostToken !== 'string' || body.hostToken.length < 10) return send(res, 400, { error: 'Bad restore.' });
    const existing = rooms.get(code);
    if (existing) return existing.hostToken === body.hostToken ? send(res, 200, { ok: true, existed: true }) : send(res, 409, { error: 'Room code in use.' });
    const st = body.state && typeof body.state === 'object' ? body.state : {};
    const str = (v, n) => String(v ?? '').slice(0, n);
    const room = {
      code, hostToken: body.hostToken, singers: new Map(), queue: [], current: null, history: [],
      clients: new Set(), playerClients: 0, lastActive: Date.now(), fairTurns: !!st.fairTurns,
    };
    for (const sg of (Array.isArray(st.singers) ? st.singers : []).slice(0, 200)) {
      if (sg && /^[\w-]{4,20}$/.test(sg.id || '')) room.singers.set(sg.id, { id: sg.id, token: null, name: str(sg.name, 24) || 'Singer' });
    }
    const item = (it, i) => {
      const videoId = parseVideoId(it?.videoId); if (!videoId) return null;
      let sid = /^[\w-]{4,20}$/.test(it.singerId || '') ? it.singerId : null;
      if (!sid || !room.singers.has(sid)) { sid = sid || id(6); room.singers.set(sid, { id: sid, token: null, name: str(it.singer, 24) || 'Singer' }); }
      return { id: /^[\w-]{4,20}$/.test(it.id || '') ? it.id : id(6), videoId, title: str(it.title, 200), channel: str(it.channel, 100),
        singerId: sid, addedAt: Date.now() - 100000 + i, reserved: !!it.reserved };
    };
    room.current = st.current ? item(st.current, 0) : null;
    room.queue = (Array.isArray(st.queue) ? st.queue : []).slice(0, 300).map((it, i) => item(it, i + 1)).filter(Boolean);
    room.history = (Array.isArray(st.history) ? st.history : []).slice(0, 20).reverse().map((it, i) => item(it, i)).filter(Boolean);
    rooms.set(code, room);
    console.log(`Room ${code} restored (${room.queue.length} queued)`);
    return send(res, 200, { ok: true, restored: true });
  }

  const room = rooms.get(parts[2].toUpperCase());
  if (!room) return send(res, 404, { error: 'Room not found. It may have ended — ask the host for a new link.' });
  const action = parts[3];

  // Live updates stream
  if (req.method === 'GET' && action === 'events') {
    const isPlayer = url.searchParams.get('hostToken') === room.hostToken;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    room.clients.add(res);
    if (isPlayer) room.playerClients++;
    broadcast(room);
    const keepAlive = setInterval(() => res.write(': ka\n\n'), 20000);
    req.on('close', () => {
      clearInterval(keepAlive);
      room.clients.delete(res);
      if (isPlayer) { room.playerClients--; broadcast(room); }
    });
    return;
  }

  if (req.method === 'GET' && !action) return send(res, 200, publicState(room));
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });

  const body = await readJson(req);
  const { isHost, isSinger, singer } = auth(room, body);
  const authSinger = singer;

  if (action === 'join') {
    const name = String(body.name || '').trim().slice(0, 24);
    if (!name) return send(res, 400, { error: 'Enter your name.' });
    // Re-joining with an existing identity just renames.
    if (isSinger) { singer.name = name; broadcast(room); return send(res, 200, { singerId: singer.id, singerToken: singer.token }); }
    // After a restore: a guest comes back with the id/token it saved. Restored singers have no token yet.
    const claimId = String(body.singerId || ''), claimTok = String(body.singerToken || '');
    if (/^[\w-]{4,20}$/.test(claimId) && claimTok.length >= 10) {
      const ex = room.singers.get(claimId);
      if (!ex || !ex.token) {
        const s = { id: claimId, token: claimTok, name: ex?.name || name };
        room.singers.set(s.id, s); broadcast(room);
        return send(res, 200, { singerId: s.id, singerToken: s.token, reclaimed: true });
      }
    }
    const s = { id: id(6), token: id(18), name };
    room.singers.set(s.id, s);
    broadcast(room);
    return send(res, 200, { singerId: s.id, singerToken: s.token });
  }

  if (action === 'add') {
    // The speaker phone can add songs for anyone by name (one-phone groups).
    const forName = isHost ? String(body.singerName || '').trim().slice(0, 24) : '';
    let singer = authSinger;
    if (forName) {
      singer = [...room.singers.values()].find((s) => s.name.toLowerCase() === forName.toLowerCase());
      if (!singer) {
        singer = { id: id(6), token: null, name: forName }; // no phone of their own
        room.singers.set(singer.id, singer);
      }
    }
    if (!singer) return send(res, 401, { error: 'Join the room first.' });
    const videoId = parseVideoId(body.videoId || body.url);
    if (!videoId) return send(res, 400, { error: "That doesn't look like a YouTube link." });
    const mine = room.queue.filter((q) => q.singerId === singer.id).length;
    if (!isHost && mine >= MAX_PER_SINGER) return send(res, 429, { error: `You already have ${MAX_PER_SINGER} songs in line. Wait for your turn!` });
    let title = body.title ? String(body.title).slice(0, 200) : null;
    let channel = body.channel ? String(body.channel).slice(0, 100) : null;
    if (!title) {
      const region = /^[A-Z]{2}$/.test(body.region || '') ? body.region : '';
      const chk = await videoCheck(videoId, region);
      if (!chk.ok) return send(res, 400, { error: WHY[chk.reason] || WHY.unavailable, reason: chk.reason, title: chk.title || null });
      ({ title, channel } = chk);
    }
    const item = { id: id(6), videoId, title, channel, singerId: singer.id, addedAt: Date.now(), reserved: false };
    room.queue.push(item);
    broadcast(room);
    const pos = orderedQueue(room).findIndex((q) => q.id === item.id) + 1;
    return send(res, 200, { ok: true, position: pos });
  }

  if (action === 'remove') {
    const item = room.queue.find((q) => q.id === body.itemId);
    if (!item) return send(res, 404, { error: 'Song not in queue.' });
    if (!isHost && !(isSinger && item.singerId === singer.id)) return send(res, 403, { error: 'You can only remove your own songs.' });
    room.queue = room.queue.filter((q) => q.id !== item.id);
    broadcast(room);
    return send(res, 200, { ok: true });
  }

  if (action === 'settings') {
    if (!isHost) return send(res, 403, { error: 'Only the speaker phone can change settings.' });
    if (typeof body.fairTurns === 'boolean') room.fairTurns = body.fairTurns;
    broadcast(room);
    return send(res, 200, { ok: true, fairTurns: room.fairTurns });
  }

  // Speaker phone jumps to a queued song: it plays now, and every song that
  // was ahead of it in line is removed.
  if (action === 'jump') {
    if (!isHost) return send(res, 403, { error: 'Only the speaker phone can do that.' });
    const order = orderedQueue(room);
    const idx = order.findIndex((q) => q.id === body.itemId);
    if (idx < 0) return send(res, 404, { error: 'Song not in queue.' });
    const removed = new Set(order.slice(0, idx + 1).map((q) => q.id));
    const target = order[idx];
    room.queue = room.queue.filter((q) => !removed.has(q.id));
    if (room.current) room.history.push(room.current);
    room.current = target;
    broadcast(room);
    return send(res, 200, { ok: true, removed: idx });
  }

  if (action === 'reserve') {
    if (!isHost) return send(res, 403, { error: 'Only the host can do that.' });
    const item = room.queue.find((q) => q.id === body.itemId);
    if (!item) return send(res, 404, { error: 'Song not in queue.' });
    item.reserved = !item.reserved;
    broadcast(room);
    return send(res, 200, { ok: true });
  }

  // Move to next song. `fromItemId` guards against double-advancing when the
  // player's "ended" event and a skip tap arrive at the same time.
  if (action === 'next') {
    const cur = room.current;
    if (body.fromItemId !== undefined && (cur?.id || null) !== (body.fromItemId || null)) {
      return send(res, 200, { ok: true, stale: true });
    }
    const ownSong = cur && isSinger && cur.singerId === singer.id;
    if (!isHost && !ownSong) return send(res, 403, { error: 'Only the host or the current singer can skip.' });
    advance(room);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'Not found' });
}

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };

function serveStatic(req, res, url) {
  let p = url.pathname;
  // /r/CODE (guest link) and / both serve the single-page app
  if (p === '/' || p.startsWith('/r/') || p === '/host') p = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    api(req, res, url).catch((e) => { console.error(e); send(res, 500, { error: 'Server error' }); });
  } else {
    serveStatic(req, res, url);
  }
});

// Clean up idle rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && now - room.lastActive > ROOM_IDLE_MS) rooms.delete(code);
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Videoke Queue running on http://localhost:${PORT}`));
