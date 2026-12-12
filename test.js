// API tests: node test.js  (starts the server on a random port)
const { spawn } = require('child_process');
const assert = require('assert');
const http = require('http');

const PORT = 3900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, YT_API_KEY: '' }, stdio: 'pipe' });

async function call(path, body) {
  const r = await fetch(base + '/api' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

function sse(path) {
  const events = [];
  const req = http.get(base + path, (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (line) events.push(JSON.parse(line.slice(6)));
      }
    });
  });
  return { events, close: () => req.destroy() };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  for (let i = 0; i < 50; i++) { try { await call('/ping'); break; } catch { await wait(100); } }
  let passed = 0; const ok = (name) => { passed++; console.log('  ✓', name); };

  const { json: room } = await call('/rooms', {});
  assert.match(room.code, /^[A-Z2-9]{4}$/); ok('create room');
  const R = `/rooms/${room.code}`;

  const host = (await call(R + '/join', { name: 'Host', hostToken: room.hostToken })).json;
  const jun = (await call(R + '/join', { name: 'Jun' })).json;
  const ana = (await call(R + '/join', { name: 'Ana' })).json;
  assert(jun.singerToken && ana.singerToken); ok('guests join');

  assert.strictEqual((await call(R + '/join', { name: '  ' })).status, 400); ok('empty name rejected');

  const player = sse(`/api${R}/events?hostToken=${room.hostToken}`);
  const guestStream = sse(`/api${R}/events`);
  await wait(150);
  assert(guestStream.events.at(-1).playerOnline, 'player online'); ok('SSE stream + player presence');

  // Titles supplied (avoids network). Jun adds 3, Ana adds 1 later → Ana should be 2nd.
  const add = (who, v, title) => call(R + '/add', { ...who, videoId: v, title });
  assert.strictEqual((await add(jun, 'aaaaaaaaaaa', 'Jun 1')).status, 200);
  await add(jun, 'bbbbbbbbbbb', 'Jun 2');
  await add(jun, 'ccccccccccc', 'Jun 3');
  const r4 = await add(jun, 'ddddddddddd', 'Jun 4');
  assert.strictEqual(r4.status, 429); ok('per-singer limit (3)');
  const anaAdd = await add(ana, 'eeeeeeeeeee', 'Ana 1');
  assert.strictEqual(anaAdd.json.position, 4); ok('default is first come, first served (Ana 4th)');

  assert.strictEqual((await call(R + '/settings', { ...ana, fairTurns: true })).status, 403); ok('guest cannot change settings');
  await call(R + '/settings', { hostToken: room.hostToken, fairTurns: true });
  const fairState = (await call(R)).json;
  assert.strictEqual(fairState.fairTurns, true);
  assert.strictEqual(fairState.queue[1].title, 'Ana 1'); ok('fair turns on → Ana moves to 2nd');

  assert.strictEqual((await call(R + '/add', { ...jun, url: 'https://youtu.be/xyzxyzxyz12', title: 'Link' })).status, 429);
  assert.strictEqual((await call(R + '/add', { ...ana, url: 'not a link' })).status, 400); ok('bad link rejected');
  assert.strictEqual((await call(R + '/add', { videoId: 'aaaaaaaaaaa', title: 'x' })).status, 401); ok('must join to add');

  let st = (await call(R)).json;
  assert.deepStrictEqual(st.queue.map((q) => q.title), ['Jun 1', 'Ana 1', 'Jun 2', 'Jun 3']); ok('queue order');

  // Ana can't skip (nothing current) / can't remove Jun's song
  const jun2 = st.queue[2].id;
  assert.strictEqual((await call(R + '/remove', { ...ana, itemId: jun2 })).status, 403); ok('cannot remove others\' songs');
  assert.strictEqual((await call(R + '/next', { ...ana, fromItemId: null })).status, 403); ok('guest cannot skip others');

  // Player starts → Jun 1 current
  await call(R + '/next', { hostToken: room.hostToken, fromItemId: null });
  st = (await call(R)).json;
  assert.strictEqual(st.current.title, 'Jun 1');
  // Duplicate "ended" event with stale id does nothing
  const stale = await call(R + '/next', { hostToken: room.hostToken, fromItemId: 'nope' });
  assert(stale.json.stale); assert.strictEqual((await call(R)).json.current.title, 'Jun 1'); ok('stale advance ignored');

  // Jun skips his own song
  assert.strictEqual((await call(R + '/next', { ...jun, fromItemId: st.current.id })).status, 200);
  st = (await call(R)).json;
  assert.strictEqual(st.current.title, 'Ana 1');
  assert.strictEqual(st.history[0].title, 'Jun 1'); ok('singer skips own song → history');

  // Host reserves Jun 3 to the front
  const jun3 = st.queue.find((q) => q.title === 'Jun 3').id;
  await call(R + '/reserve', { hostToken: room.hostToken, itemId: jun3 });
  st = (await call(R)).json;
  assert.strictEqual(st.queue[0].title, 'Jun 3'); ok('host reserve moves to front');

  // Jun removes own
  await call(R + '/remove', { ...jun, itemId: jun2 });
  st = (await call(R)).json;
  assert(!st.queue.some((q) => q.id === jun2)); ok('remove own song');

  // One-phone groups: the speaker phone adds songs for people by name
  const forLiza = await call(R + '/add', { hostToken: room.hostToken, ...host, singerName: 'Liza', videoId: 'fffffffffff', title: 'Liza 1' });
  assert.strictEqual(forLiza.status, 200);
  await call(R + '/add', { hostToken: room.hostToken, ...host, singerName: 'liza', videoId: 'ggggggggggg', title: 'Liza 2' });
  st = (await call(R)).json;
  const lizas = st.queue.filter((q) => q.title.startsWith('Liza'));
  assert.strictEqual(lizas.length, 2);
  assert.strictEqual(lizas[0].singerId, lizas[1].singerId);
  assert.strictEqual(lizas[0].singer, 'Liza'); ok('speaker phone adds songs by name (same name = same singer)');
  assert.strictEqual((await call(R + '/add', { hostToken: room.hostToken, singerName: 'Ana', videoId: 'hhhhhhhhhhh', title: 'For Ana' })).status, 200);
  st = (await call(R)).json;
  assert.strictEqual(st.queue.find((q) => q.title === 'For Ana').singerId, ana.singerId); ok('name matches a joined guest');
  const lizaId = lizas[0].singerId;
  assert.strictEqual((await call(R + '/remove', { singerId: lizaId, singerToken: null, itemId: lizas[0].id })).status, 403); ok('phoneless singer cannot be impersonated');
  assert.strictEqual((await call(R + '/add', { ...ana, singerName: 'Liza', videoId: 'iiiiiiiiiii', title: 'x' })).json.position !== undefined, true);
  st = (await call(R)).json;
  assert.strictEqual(st.queue.find((q) => q.title === 'x').singerId, ana.singerId); ok('guests cannot add for others');

  // Jump: speaker phone taps the 3rd song → it plays, the 2 before it are removed
  st = (await call(R)).json;
  const before = st.queue.map((q) => q.id);
  assert.strictEqual((await call(R + '/jump', { ...ana, itemId: before[2] })).status, 403); ok('guest cannot jump');
  const prevCurrent = st.current.id;
  const jr = await call(R + '/jump', { hostToken: room.hostToken, itemId: before[2] });
  assert.strictEqual(jr.json.removed, 2);
  st = (await call(R)).json;
  assert.strictEqual(st.current.id, before[2]);
  assert.deepStrictEqual(st.queue.map((q) => q.id), before.slice(3));
  assert.strictEqual(st.history[0].id, prevCurrent); ok('jump plays song and removes the ones before it');

  await wait(100);
  assert(guestStream.events.length >= 8, 'live updates received'); ok(`live updates pushed (${guestStream.events.length})`);

  player.close(); await wait(150);
  assert.strictEqual((await call(R)).json.playerOnline, false); ok('player offline detected');

  assert.strictEqual((await call('/search?q=hello')).status, 503); ok('search disabled without key');
  assert.strictEqual((await call('/popular?region=PH')).status, 503); ok('popular feed disabled without key');
  assert.strictEqual((await call('/rooms/ZZZZ')).status, 404); ok('unknown room 404');

  // Restore after a server restart: speaker screen re-creates the room with the same code
  const R2 = '/rooms/QQ22';
  const state = { fairTurns: true, singers: [{ id: 'sing01', name: 'Ana' }, { id: 'sing02', name: 'Ben' }],
    current: { id: 'it0001', videoId: 'aaaaaaaaaaa', title: 'Now', singerId: 'sing01', singer: 'Ana' },
    queue: [{ id: 'it0002', videoId: 'bbbbbbbbbbb', title: 'Next', singerId: 'sing02', singer: 'Ben' }], history: [] };
  assert.strictEqual((await call(R2 + '/restore', { hostToken: 'short', state })).status, 400);
  assert.strictEqual((await call(R2 + '/restore', { hostToken: 'host-token-123456', state })).json.restored, true);
  let rs = (await call(R2)).json;
  assert.strictEqual(rs.current.title, 'Now'); assert.strictEqual(rs.queue[0].singer, 'Ben'); assert.strictEqual(rs.fairTurns, true); ok('restore room with same code + queue');
  assert.strictEqual((await call(R2 + '/restore', { hostToken: 'someone-else-999', state })).status, 409); ok('restore refused for a different host');
  assert.strictEqual((await call(R2 + '/next', { hostToken: 'host-token-123456', fromItemId: 'it0001' })).status, 200); ok('restored host token works');
  const back = await call(R2 + '/join', { name: 'Ben', singerId: 'sing02', singerToken: 'ben-token-abcdef' });
  assert.strictEqual(back.json.singerId, 'sing02');
  const again = await call(R2 + '/join', { name: 'Imposter', singerId: 'sing02', singerToken: 'other-token-zzzz' });
  assert.notStrictEqual(again.json.singerId, 'sing02'); ok('guest reclaims identity once; others cannot take it');

  const page = await fetch(base + '/r/' + room.code);
  assert.strictEqual(page.status, 200); assert((await page.text()).includes('Videoke Queue')); ok('guest link serves app');
  assert.strictEqual((await fetch(base + '/../server.js')).status, 404); ok('no path traversal');

  guestStream.close();
  console.log(`\n${passed} passed`);
  srv.kill(); process.exit(0);
})().catch((e) => { console.error('FAILED:', e); srv.kill(); process.exit(1); });
