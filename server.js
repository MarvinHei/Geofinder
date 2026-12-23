const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

// --- .env laden (ohne zusätzliche Abhängigkeit) ---
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT) || 3000;
const MAPS_KEY = process.env.GOOGLE_MAPS_API_KEY || '';

const MAX_PLAYERS = 12;
const MAX_TERMS = 30;
const GRACE_MS = 15000; // Zeit zum Wiederverbinden (z. B. Seite neu laden)
const LOBBY_KEEP_MS = 5 * 60 * 1000; // so lange bleibt ein getrennter Spieler in der Lobby stehen
const AUTO_ADVANCE_MS = 2500; // Pause, nachdem alle abgestimmt haben
const EMPTY_LOBBY_TTL_MS = 10 * 60 * 1000;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.get('/config', (req, res) => res.json({ mapsKey: MAPS_KEY }));

// Ländergrenzen (Natural Earth über world-atlas), ergänzt um ISO-2-Codes.
// Dienen den Sperrflächen auf der Karte und der schnellen Länderbestimmung ohne externen Dienst.
const iso = require('i18n-iso-countries');
iso.registerLocale(require('i18n-iso-countries/langs/de.json'));
const topojson = require('topojson-client');

const borderTopo = JSON.parse(fs.readFileSync(require.resolve('world-atlas/countries-50m.json'), 'utf8'));
{
  const byName = { Kosovo: 'XK', 'N. Cyprus': 'CY', Somaliland: 'SO' };
  for (const g of borderTopo.objects.countries.geometries) {
    const name = (g.properties && g.properties.name) || '';
    g.properties = { iso2: iso.numericToAlpha2(g.id) || byName[name] || '' };
  }
  delete borderTopo.objects.land;
}
const bordersJson = JSON.stringify(borderTopo);
const borderIndex = topojson.feature(borderTopo, borderTopo.objects.countries).features
  .filter((f) => f.geometry && f.properties.iso2)
  .map((f) => {
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    let minX = 180, minY = 90, maxX = -180, maxY = -90;
    for (const poly of polys) for (const [x, y] of poly[0]) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { iso2: f.properties.iso2, polys, box: [minX, minY, maxX, maxY] };
  });

function inRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** ISO-Code laut Grenzdaten oder '' (Meer/unbekannt). */
function countryAt(lat, lng) {
  for (const c of borderIndex) {
    if (lng < c.box[0] || lng > c.box[2] || lat < c.box[1] || lat > c.box[3]) continue;
    for (const poly of c.polys) {
      let inside = false;
      for (const ring of poly) if (inRing(ring, lng, lat)) inside = !inside;
      if (inside) return c.iso2;
    }
  }
  return '';
}

const countryInfo = (code) => ({ code, name: iso.getName(code, 'de') || (code === 'XK' ? 'Kosovo' : code) });

/** Land, wenn es auch im Umkreis (~8 km) eindeutig ist – die Grenzdaten sind dafür zu grob. Sonst null. */
function sureCountry(lat, lng) {
  const center = countryAt(lat, lng);
  if (!center) return null;
  const dLat = 0.07;
  const dLng = 0.07 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    if (countryAt(lat + a * dLat, lng + b * dLng) !== center) return null;
  }
  return countryInfo(center);
}

app.get('/geo/countries.json', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400').type('application/json').send(bordersJson);
});
app.use('/flags', express.static(
  path.join(path.dirname(require.resolve('flag-icons/package.json')), 'flags', '4x3'), { maxAge: '7d' }));
app.get('/geo/topojson-client.js', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(require.resolve('topojson-client/dist/topojson-client.min.js'));
});
app.use(express.static(path.join(__dirname, 'public')));

/** @type {Map<string, any>} */
const lobbies = new Map();

const newId = () => crypto.randomBytes(8).toString('hex');

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from(crypto.randomBytes(5), (b) => chars[b % chars.length]).join('');
  } while (lobbies.has(code));
  return code;
}

function cleanName(name) {
  return String(name || '').replace(/\s+/g, ' ').trim().slice(0, 20);
}

function createLobby(mode) {
  const lobby = {
    code: newCode(),
    mode: mode === 'spotter' ? 'spotter' : 'finder', // finder = Geofinder, spotter = Earthspotter
    spot: null, // Earthspotter: { locations, index, guesses, history, totals }
    hostId: null,
    phase: 'lobby', // lobby | playing | voting (Geofinder) | reveal (Earthspotter) | results
    round: 0,
    players: new Map(),
    terms: [],
    suggestions: [], // Vorschläge der Mitspieler, die der Host übernehmen oder ablehnen kann
    // countryMode: all | allow (nur diese Länder) | block (diese Länder nicht); countries: ISO-Codes
    settings: { minutes: 10, countryMode: 'all', countries: [], showProgress: true, rounds: 5, roundSeconds: 90, moving: true },
    endsAt: null,
    roundTimer: null,
    captures: {}, // playerId -> termId -> view
    voting: null, // { queue, index, votes, results, autoTimer }
    emptySince: null,
  };
  lobbies.set(lobby.code, lobby);
  return lobby;
}

function addPlayer(lobby, name) {
  const player = { id: newId(), name, socketId: null, connected: true, done: false, graceTimer: null, removeTimer: null };
  lobby.players.set(player.id, player);
  if (!lobby.hostId) lobby.hostId = player.id;
  return player;
}

function scores(lobby) {
  const result = {};
  for (const p of lobby.players.values()) result[p.id] = 0;
  if (lobby.mode === 'spotter') {
    if (lobby.spot) for (const [id, pts] of Object.entries(lobby.spot.totals)) if (result[id] !== undefined) result[id] = pts;
    return result;
  }
  if (lobby.voting) {
    for (const r of lobby.voting.results) {
      if (r.accepted && result[r.playerId] !== undefined) result[r.playerId] += r.bonus ? 2 : 1;
    }
  }
  return result;
}

function eligibleVoters(lobby) {
  const current = lobby.voting.queue[lobby.voting.index];
  return [...lobby.players.values()].filter((p) => p.connected && p.id !== current.playerId);
}

function stateFor(lobby, pid) {
  const sc = scores(lobby);
  const termText = (id) => (lobby.terms.find((t) => t.id === id) || {}).text || '?';
  const playerName = (id) => (lobby.players.get(id) || {}).name || '?';

  const state = {
    mode: lobby.mode,
    code: lobby.code,
    phase: lobby.phase,
    round: lobby.round,
    serverNow: Date.now(),
    you: { id: pid, isHost: lobby.hostId === pid },
    players: [...lobby.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      isHost: p.id === lobby.hostId,
      done: p.done,
      guessed: !!(lobby.spot && lobby.phase === 'playing' && lobby.spot.guesses[p.id]),
      // Fortschritt der anderen bleibt während der Suche verborgen, wenn der Host das so eingestellt hat
      found: lobby.phase === 'playing' && !lobby.settings.showProgress && p.id !== pid
        ? null : Object.keys(lobby.captures[p.id] || {}).length,
      score: sc[p.id] || 0,
    })),
    terms: lobby.terms,
    suggestions: lobby.suggestions.map((s) => ({ ...s, byName: playerName(s.by) })),
    settings: lobby.settings,
    endsAt: lobby.endsAt,
  };

  if (lobby.mode === 'spotter' && lobby.spot) {
    const sp = lobby.spot;
    const withNames = (round) => ({
      answer: round.answer,
      guesses: round.guesses.map((g) => ({ ...g, name: playerName(g.playerId) })),
    });
    const loc = sp.locations[sp.index];
    if (lobby.phase === 'playing') {
      // Die Koordinaten des Ortes bleiben bis zur Auflösung auf dem Server
      state.spot = {
        round: sp.index + 1, total: sp.locations.length, pano: loc.pano,
        myGuess: sp.guesses[pid] || null,
      };
    }
    if (lobby.phase === 'reveal') {
      state.spot = {
        round: sp.index + 1, total: sp.locations.length, pano: loc.pano,
        last: sp.index + 1 >= sp.locations.length,
        ...withNames(sp.history[sp.history.length - 1]),
      };
    }
    if (lobby.phase === 'results') state.spotHistory = sp.history.map(withNames);
  }

  if (lobby.mode === 'finder' && lobby.phase === 'playing') {
    // termId -> Land (leer, solange noch nicht ermittelt)
    state.myCaptures = Object.fromEntries(
      Object.entries(lobby.captures[pid] || {}).map(([termId, view]) =>
        [termId, { name: view.country || '', code: view.countryCode || '' }]));
  }

  if (lobby.phase === 'voting') {
    const v = lobby.voting;
    const cur = v.queue[v.index];
    const votes = Object.values(v.votes);
    state.voting = {
      index: v.index,
      total: v.queue.length,
      termId: cur.termId,
      term: termText(cur.termId),
      playerId: cur.playerId,
      playerName: playerName(cur.playerId),
      view: lobby.captures[cur.playerId][cur.termId],
      yes: votes.filter(Boolean).length,
      no: votes.filter((x) => !x).length,
      eligible: eligibleVoters(lobby).length,
      myVote: v.votes[pid] === undefined ? null : v.votes[pid],
      bonus: !!v.bonus,
    };
  }

  if (lobby.phase === 'results') {
    state.results = (lobby.voting ? lobby.voting.results : []).map((r) => ({
      ...r,
      term: termText(r.termId),
      playerName: playerName(r.playerId),
      view: (lobby.captures[r.playerId] || {})[r.termId] || null,
    }));
  }
  return state;
}

function broadcast(lobby) {
  for (const p of lobby.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', stateFor(lobby, p.id));
  }
}

// --- Land eines Ortes bestimmen (OpenStreetMap/Nominatim) ---

const countryCache = new Map();
let geoQueue = Promise.resolve();

/** Liefert { code: 'DE', name: 'Deutschland' } oder null, wenn das Land nicht bestimmbar ist. */
function lookupCountry(lat, lng) {
  // Fernab jeder Grenze reichen die eigenen Grenzdaten – sofort und ohne externen Dienst
  const sure = sureCountry(lat, lng);
  if (sure) return Promise.resolve(sure);
  const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
  if (countryCache.has(key)) return Promise.resolve(countryCache.get(key));
  // Nur in Grenznähe/an Küsten: OpenStreetMap fragen, nacheinander und mit Abstand
  const coarse = () => { const code = countryAt(lat, lng); return code ? countryInfo(code) : null; };
  const run = geoQueue.then(async () => {
    if (countryCache.has(key)) return countryCache.get(key);
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=3&accept-language=de&lat=${lat}&lon=${lng}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Geofinder/1.0 (self-hosted game)' },
        signal: AbortSignal.timeout(4000),
      });
      const data = await res.json();
      const addr = data && data.address;
      if (!addr || !addr.country_code) return coarse();
      const found = { code: addr.country_code.toUpperCase(), name: addr.country || addr.country_code.toUpperCase() };
      if (countryCache.size > 5000) countryCache.clear();
      countryCache.set(key, found);
      return found;
    } catch (err) {
      console.log(`Länderabfrage fehlgeschlagen (${err && err.name}), nutze Grenzdaten`);
      return coarse();
    }
  });
  geoQueue = run.then(() => new Promise((r) => setTimeout(r, 1000)));
  return run;
}

// --- Spielablauf ---

function startGame(lobby) {
  lobby.phase = 'playing';
  lobby.round++;
  lobby.captures = {};
  lobby.voting = null;
  for (const p of lobby.players.values()) p.done = false;
  lobby.endsAt = Date.now() + lobby.settings.minutes * 60 * 1000;
  clearTimeout(lobby.roundTimer);
  lobby.roundTimer = setTimeout(() => endRound(lobby, 'Zeit abgelaufen'), lobby.settings.minutes * 60 * 1000);
  console.log(`[${lobby.code}] Runde ${lobby.round} gestartet: ${lobby.settings.minutes} min, ${lobby.players.size} Spieler`);
}

// ---------- Earthspotter: Ort erraten ----------

function haversineKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 5000 Punkte für einen Volltreffer, danach fällt die Punktzahl mit der Entfernung ab. */
const spotPoints = (km) => (km < 0.15 ? 5000 : Math.round(5000 * Math.exp(-km / 2000)));

function startSpotter(lobby, locations) {
  lobby.round += 1;
  lobby.spot = { locations, index: -1, guesses: {}, history: [], totals: {} };
  for (const p of lobby.players.values()) p.done = false;
  console.log(`[${lobby.code}] Earthspotter gestartet: ${locations.length} Runden, ${lobby.players.size} Spieler`);
  nextSpot(lobby);
}

function nextSpot(lobby) {
  const sp = lobby.spot;
  sp.index += 1;
  clearTimeout(lobby.roundTimer);
  lobby.roundTimer = null;
  lobby.endsAt = null;
  if (sp.index >= sp.locations.length) {
    sp.index = sp.locations.length - 1;
    lobby.phase = 'results';
    return;
  }
  sp.guesses = {};
  lobby.phase = 'playing';
  const ms = lobby.settings.roundSeconds * 1000;
  lobby.endsAt = Date.now() + ms;
  lobby.roundTimer = setTimeout(() => {
    revealSpot(lobby);
    broadcast(lobby);
  }, ms);
}

function revealSpot(lobby) {
  if (lobby.mode !== 'spotter' || lobby.phase !== 'playing') return;
  const sp = lobby.spot;
  clearTimeout(lobby.roundTimer);
  lobby.roundTimer = null;
  lobby.endsAt = null;
  lobby.phase = 'reveal';
  const loc = sp.locations[sp.index];
  const code = countryAt(loc.lat, loc.lng);
  const guesses = [...lobby.players.values()].map((p) => {
    const g = sp.guesses[p.id];
    if (!g) return { playerId: p.id, lat: null, lng: null, km: null, points: 0 };
    const km = haversineKm(loc, g);
    return { playerId: p.id, lat: g.lat, lng: g.lng, km, points: spotPoints(km) };
  }).sort((a, b) => b.points - a.points);
  for (const g of guesses) sp.totals[g.playerId] = (sp.totals[g.playerId] || 0) + g.points;
  sp.history.push({
    answer: { lat: loc.lat, lng: loc.lng, country: code ? countryInfo(code).name : '', countryCode: code },
    guesses,
  });
}

function checkAllGuessed(lobby) {
  if (lobby.mode !== 'spotter' || lobby.phase !== 'playing') return false;
  const active = [...lobby.players.values()].filter((p) => p.connected);
  if (active.length > 0 && active.every((p) => lobby.spot.guesses[p.id])) {
    revealSpot(lobby);
    return true;
  }
  return false;
}

function endRound(lobby, reason) {
  if (lobby.phase !== 'playing') return;
  console.log(`[${lobby.code}] Runde ${lobby.round} beendet: ${reason}`);
  clearTimeout(lobby.roundTimer);
  lobby.roundTimer = null;
  lobby.endsAt = null;

  // Reihenfolge: Begriff für Begriff, darin Spieler für Spieler
  const queue = [];
  for (const term of lobby.terms) {
    for (const p of lobby.players.values()) {
      if (lobby.captures[p.id] && lobby.captures[p.id][term.id]) {
        queue.push({ termId: term.id, playerId: p.id });
      }
    }
  }
  lobby.voting = { queue, index: 0, votes: {}, bonus: false, results: [], autoTimer: null };
  lobby.phase = queue.length ? 'voting' : 'results';
  broadcast(lobby);
}

function finalizeCurrentVote(lobby) {
  if (lobby.phase !== 'voting') return;
  const v = lobby.voting;
  clearTimeout(v.autoTimer);
  v.autoTimer = null;
  const cur = v.queue[v.index];
  const votes = Object.values(v.votes);
  const yes = votes.filter(Boolean).length;
  const no = votes.length - yes;
  // Gleichstand zählt für den Finder. Ohne mögliche Abstimmende (Solo-Spiel) gilt der Fund.
  const accepted = votes.length > 0 ? yes >= no : eligibleVoters(lobby).length === 0;
  v.results.push({ termId: cur.termId, playerId: cur.playerId, yes, no, accepted, bonus: accepted && !!v.bonus });
  v.index++;
  v.votes = {};
  v.bonus = false;
  if (v.index >= v.queue.length) lobby.phase = 'results';
  broadcast(lobby);
}

function checkAllVoted(lobby) {
  if (lobby.phase !== 'voting') return;
  const v = lobby.voting;
  const voters = eligibleVoters(lobby);
  if (voters.length > 0 && voters.every((p) => v.votes[p.id] !== undefined) && !v.autoTimer) {
    const index = v.index;
    v.autoTimer = setTimeout(() => {
      v.autoTimer = null;
      if (lobby.phase === 'voting' && lobby.voting === v && v.index === index) finalizeCurrentVote(lobby);
    }, AUTO_ADVANCE_MS);
  }
}

function checkAllDone(lobby) {
  if (lobby.phase !== 'playing') return false;
  const active = [...lobby.players.values()].filter((p) => p.connected);
  if (active.length > 0 && active.every((p) => p.done)) {
    endRound(lobby, 'alle fertig');
    return true;
  }
  return false;
}

function transferHostIfNeeded(lobby) {
  const host = lobby.players.get(lobby.hostId);
  if (host && host.connected) return;
  const next = [...lobby.players.values()].find((p) => p.connected);
  if (next) lobby.hostId = next.id;
}

function handleGone(lobby, player, left = false) {
  // Spieler ist weg: aktiv verlassen (left) oder Verbindung länger getrennt.
  // Wer nur getrennt ist, bleibt noch eine Weile als „offline“ stehen und kann zurückkehren.
  clearTimeout(player.removeTimer);
  player.removeTimer = null;
  if (lobby.phase === 'lobby' && !left) {
    player.removeTimer = setTimeout(() => {
      player.removeTimer = null;
      if (!player.connected && lobbies.get(lobby.code) === lobby && lobby.phase === 'lobby') handleGone(lobby, player, true);
    }, LOBBY_KEEP_MS);
  }
  if (lobby.phase === 'lobby' && left) {
    lobby.players.delete(player.id);
    if (lobby.hostId === player.id) lobby.hostId = null;
    const next = [...lobby.players.values()].find((p) => p.connected) || [...lobby.players.values()][0];
    if (!lobby.hostId && next) lobby.hostId = next.id;
  }
  transferHostIfNeeded(lobby);
  if (![...lobby.players.values()].some((p) => p.connected)) {
    lobby.emptySince = lobby.emptySince || Date.now();
  }
  // Bewusst kein checkAllDone: Verliert jemand die Verbindung, darf das die Runde nicht vorzeitig beenden.
  checkAllVoted(lobby);
  broadcast(lobby);
}

function deleteLobby(lobby) {
  clearTimeout(lobby.roundTimer);
  if (lobby.voting) clearTimeout(lobby.voting.autoTimer);
  for (const p of lobby.players.values()) { clearTimeout(p.graceTimer); clearTimeout(p.removeTimer); }
  lobbies.delete(lobby.code);
}

setInterval(() => {
  for (const lobby of lobbies.values()) {
    const anyone = [...lobby.players.values()].some((p) => p.connected);
    if (anyone) lobby.emptySince = null;
    else if (!lobby.emptySince) lobby.emptySince = Date.now();
    else if (Date.now() - lobby.emptySince > EMPTY_LOBBY_TTL_MS) deleteLobby(lobby);
  }
}, 60 * 1000).unref();

// --- Sockets ---

function validView(view) {
  if (!view || typeof view !== 'object') return null;
  const num = (x, min, max) => typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max;
  if (typeof view.pano !== 'string' || !view.pano || view.pano.length > 300) return null;
  if (!num(view.heading, -3600, 3600) || !num(view.pitch, -90, 90) || !num(view.zoom, 0, 10)) return null;
  if (!num(view.lat, -90, 90) || !num(view.lng, -180, 180)) return null;
  return {
    pano: view.pano,
    heading: view.heading,
    pitch: view.pitch,
    zoom: view.zoom,
    lat: view.lat,
    lng: view.lng,
    country: '',
  };
}

io.on('connection', (socket) => {
  const ctx = () => {
    const lobby = lobbies.get(socket.data.code);
    const player = lobby && lobby.players.get(socket.data.pid);
    return lobby && player ? { lobby, player } : null;
  };
  const reply = (cb, payload) => typeof cb === 'function' && cb(payload);

  function attach(lobby, player) {
    clearTimeout(player.graceTimer);
    player.graceTimer = null;
    clearTimeout(player.removeTimer);
    player.removeTimer = null;
    // Alte Verbindung desselben Spielers (z. B. zweiter Tab) lösen
    if (player.socketId && player.socketId !== socket.id) {
      const old = io.sockets.sockets.get(player.socketId);
      if (old) {
        old.data = {};
        old.emit('kicked');
      }
    }
    player.socketId = socket.id;
    player.connected = true;
    lobby.emptySince = null;
    socket.data.code = lobby.code;
    socket.data.pid = player.id;
    if (!lobby.hostId) lobby.hostId = player.id;
  }

  socket.on('lobby:create', ({ name, mode } = {}, cb) => {
    name = cleanName(name);
    if (!name) return reply(cb, { error: 'Bitte gib einen Namen ein.' });
    const lobby = createLobby(mode);
    const player = addPlayer(lobby, name);
    attach(lobby, player);
    reply(cb, { code: lobby.code, playerId: player.id });
    broadcast(lobby);
  });

  socket.on('lobby:join', ({ code, name, playerId } = {}, cb) => {
    const lobby = lobbies.get(String(code || '').trim().toUpperCase());
    if (!lobby) return reply(cb, { error: 'Diese Lobby gibt es nicht (mehr).' });

    let player = playerId && lobby.players.get(playerId);
    if (!player) {
      name = cleanName(name);
      if (!name) return reply(cb, { error: 'Bitte gib einen Namen ein.' });
      // Rückkehr ohne gespeicherte Sitzung: getrennten Spieler mit demselben Namen wieder übernehmen
      player = [...lobby.players.values()]
        .find((p) => !p.connected && p.name.toLowerCase() === name.toLowerCase()) || null;
    }
    if (!player) {
      if (lobby.phase !== 'lobby') return reply(cb, { error: 'In dieser Lobby läuft gerade eine Runde.' });
      if (lobby.players.size >= MAX_PLAYERS) return reply(cb, { error: 'Die Lobby ist voll.' });
      player = addPlayer(lobby, name);
    }
    attach(lobby, player);
    reply(cb, { code: lobby.code, playerId: player.id });
    broadcast(lobby);
  });

  socket.on('lobby:leave', () => {
    const c = ctx();
    socket.data = {};
    if (!c) return;
    c.player.connected = false;
    c.player.socketId = null;
    handleGone(c.lobby, c.player, true);
  });

  socket.on('player:kick', ({ id } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby' || c.lobby.hostId !== c.player.id || id === c.player.id) return;
    const target = c.lobby.players.get(id);
    if (!target) return;
    clearTimeout(target.graceTimer);
    const s = target.socketId && io.sockets.sockets.get(target.socketId);
    if (s) {
      s.data = {};
      s.emit('kicked', { reason: 'host' });
    }
    c.lobby.players.delete(id);
    broadcast(c.lobby);
  });

  socket.on('host:transfer', ({ id } = {}) => {
    const c = ctx();
    if (!c || c.lobby.hostId !== c.player.id) return;
    const target = c.lobby.players.get(id);
    if (!target || !target.connected) return;
    c.lobby.hostId = id;
    broadcast(c.lobby);
  });

  socket.on('term:add', ({ text } = {}, cb) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby') return;
    text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!text) return;
    // Der Host legt Begriffe direkt fest, alle anderen schlagen vor
    const isHost = c.lobby.hostId === c.player.id;
    const same = (t) => t.text.toLowerCase() === text.toLowerCase();
    if (c.lobby.terms.some(same)) return reply(cb, { error: 'Diesen Begriff gibt es schon.' });
    if (isHost) {
      if (c.lobby.terms.length >= MAX_TERMS) return reply(cb, { error: `Maximal ${MAX_TERMS} Begriffe.` });
      c.lobby.suggestions = c.lobby.suggestions.filter((t) => !same(t));
      c.lobby.terms.push({ id: newId(), text, by: c.player.id });
    } else {
      if (c.lobby.suggestions.some(same)) return reply(cb, { error: 'Das wurde schon vorgeschlagen.' });
      if (c.lobby.suggestions.length >= MAX_TERMS) return reply(cb, { error: `Maximal ${MAX_TERMS} offene Vorschläge.` });
      c.lobby.suggestions.push({ id: newId(), text, by: c.player.id });
    }
    reply(cb, { suggested: !isHost });
    broadcast(c.lobby);
  });

  socket.on('term:remove', ({ id } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby') return;
    const term = c.lobby.terms.find((t) => t.id === id);
    if (!term) return;
    if (c.lobby.hostId !== c.player.id) return;
    c.lobby.terms = c.lobby.terms.filter((t) => t.id !== id);
    broadcast(c.lobby);
  });

  socket.on('suggestion:accept', ({ id } = {}, cb) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby' || c.lobby.hostId !== c.player.id) return;
    const s = c.lobby.suggestions.find((t) => t.id === id);
    if (!s) return;
    if (c.lobby.terms.length >= MAX_TERMS) return reply(cb, { error: `Maximal ${MAX_TERMS} Begriffe.` });
    c.lobby.suggestions = c.lobby.suggestions.filter((t) => t.id !== id);
    c.lobby.terms.push(s);
    broadcast(c.lobby);
  });

  // Ablehnen durch den Host oder Zurückziehen durch den Vorschlagenden
  socket.on('suggestion:remove', ({ id } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby') return;
    const s = c.lobby.suggestions.find((t) => t.id === id);
    if (!s || (c.lobby.hostId !== c.player.id && s.by !== c.player.id)) return;
    c.lobby.suggestions = c.lobby.suggestions.filter((t) => t.id !== id);
    broadcast(c.lobby);
  });

  socket.on('settings:update', ({ minutes, countryMode, countries, showProgress, rounds, roundSeconds, moving } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby' || c.lobby.hostId !== c.player.id) return;
    const settings = c.lobby.settings;
    if (minutes !== undefined) {
      minutes = Math.round(Number(minutes));
      if (Number.isFinite(minutes) && minutes >= 1 && minutes <= 60) settings.minutes = minutes;
    }
    if (['all', 'allow', 'block'].includes(countryMode)) settings.countryMode = countryMode;
    if (typeof showProgress === 'boolean') settings.showProgress = showProgress;
    if (typeof moving === 'boolean') settings.moving = moving;
    if (rounds !== undefined) {
      rounds = Math.round(Number(rounds));
      if (Number.isFinite(rounds) && rounds >= 1 && rounds <= 10) settings.rounds = rounds;
    }
    if (roundSeconds !== undefined) {
      roundSeconds = Math.round(Number(roundSeconds));
      if (Number.isFinite(roundSeconds) && roundSeconds >= 15 && roundSeconds <= 600) settings.roundSeconds = roundSeconds;
    }
    if (Array.isArray(countries)) {
      settings.countries = [...new Set(countries.filter((x) => typeof x === 'string' && /^[A-Z]{2}$/.test(x)))].slice(0, 260);
    }
    broadcast(c.lobby);
  });

  socket.on('game:start', ({ locations } = {}, cb) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'lobby' || c.lobby.hostId !== c.player.id) return;
    if (c.lobby.mode === 'spotter') {
      // Die Orte sucht der Browser des Hosts über Street View und schickt sie mit
      const num = (x, max) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max;
      const clean = (Array.isArray(locations) ? locations : [])
        .filter((l) => l && typeof l.pano === 'string' && l.pano.length > 0 && l.pano.length <= 200 && num(l.lat, 90) && num(l.lng, 180))
        .map((l) => ({ pano: l.pano, lat: l.lat, lng: l.lng }));
      if (clean.length !== c.lobby.settings.rounds) return reply(cb, { error: 'Es konnten nicht genug Orte gefunden werden.' });
      startSpotter(c.lobby, clean);
      reply(cb, {});
      return broadcast(c.lobby);
    }
    if (c.lobby.terms.length === 0) return reply(cb, { error: 'Legt zuerst mindestens einen Begriff fest.' });
    if (c.lobby.settings.countryMode === 'allow' && c.lobby.settings.countries.length === 0) {
      return reply(cb, { error: 'Wähle mindestens ein erlaubtes Land aus.' });
    }
    startGame(c.lobby);
    broadcast(c.lobby);
  });

  socket.on('capture:save', async ({ termId, view } = {}, cb) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'playing') return reply(cb, { error: 'Die Runde ist vorbei.' });
    if (!c.lobby.terms.some((t) => t.id === termId)) return;
    const clean = validView(view);
    if (!clean) return reply(cb, { error: 'Ansicht konnte nicht gespeichert werden.' });

    const { lobby, player } = c;
    const round = lobby.round;
    const stillValid = () => lobby.phase === 'playing' && lobby.round === round;
    const store = () => {
      (lobby.captures[player.id] = lobby.captures[player.id] || {})[termId] = clean;
      reply(cb, {});
      broadcast(lobby);
    };

    const { countryMode, countries } = lobby.settings;
    if (countryMode === 'all') {
      // Ohne Länderregel sofort speichern, das Land wird nachgetragen
      store();
      lookupCountry(clean.lat, clean.lng).then((found) => {
        if (found && stillValid() && (lobby.captures[player.id] || {})[termId] === clean) {
          clean.country = found.name;
          clean.countryCode = found.code;
          broadcast(lobby);
        }
      });
      return;
    }

    // Mit Länderregel erst prüfen, dann speichern
    const found = await lookupCountry(clean.lat, clean.lng);
    if (!stillValid()) return reply(cb, { error: 'Die Runde ist vorbei.' });
    if (!found) return reply(cb, { error: 'Das Land konnte nicht ermittelt werden – versuch es gleich noch einmal.' });
    const listed = countries.includes(found.code);
    if (countryMode === 'allow' ? !listed : listed) {
      return reply(cb, { error: `${found.name} ist in dieser Runde nicht erlaubt.` });
    }
    clean.country = found.name;
    clean.countryCode = found.code;
    store();
  });

  // Prüft, ob am aktuellen Street-View-Standort gespielt werden darf (für die Sperre beim Betreten)
  socket.on('country:check', async ({ lat, lng } = {}, cb) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'playing' || c.lobby.settings.countryMode === 'all') return reply(cb, {});
    const ok = (x, max) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max;
    if (!ok(lat, 90) || !ok(lng, 180)) return reply(cb, {});
    const found = await lookupCountry(lat, lng);
    if (!found) return reply(cb, {});
    const { countryMode, countries } = c.lobby.settings;
    const listed = countries.includes(found.code);
    reply(cb, { name: found.name, allowed: countryMode === 'allow' ? listed : !listed });
  });

  socket.on('capture:remove', ({ termId } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'playing') return;
    if (c.lobby.captures[c.player.id]) delete c.lobby.captures[c.player.id][termId];
    broadcast(c.lobby);
  });

  socket.on('player:done', ({ done } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'playing' || c.lobby.mode !== 'finder') return;
    c.player.done = !!done;
    if (!checkAllDone(c.lobby)) broadcast(c.lobby);
  });

  socket.on('game:end', () => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'playing' || c.lobby.hostId !== c.player.id) return;
    if (c.lobby.mode === 'spotter') {
      revealSpot(c.lobby);
      return broadcast(c.lobby);
    }
    endRound(c.lobby, 'vom Host beendet');
  });

  socket.on('spot:guess', ({ lat, lng } = {}) => {
    const c = ctx();
    if (!c || c.lobby.mode !== 'spotter' || c.lobby.phase !== 'playing') return;
    const num = (x, max) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max;
    if (!num(lat, 90) || !num(lng, 180) || c.lobby.spot.guesses[c.player.id]) return;
    c.lobby.spot.guesses[c.player.id] = { lat, lng };
    checkAllGuessed(c.lobby);
    broadcast(c.lobby);
  });

  socket.on('spot:next', () => {
    const c = ctx();
    if (!c || c.lobby.mode !== 'spotter' || c.lobby.phase !== 'reveal' || c.lobby.hostId !== c.player.id) return;
    nextSpot(c.lobby);
    broadcast(c.lobby);
  });

  socket.on('vote:cast', ({ accept } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'voting') return;
    const v = c.lobby.voting;
    if (v.queue[v.index].playerId === c.player.id) return; // eigene Funde nicht bewerten
    v.votes[c.player.id] = !!accept;
    checkAllVoted(c.lobby);
    broadcast(c.lobby);
  });

  // Host kann dem aktuellen Fund einen Extrapunkt geben (nicht dem eigenen)
  socket.on('vote:bonus', ({ on } = {}) => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'voting' || c.lobby.hostId !== c.player.id) return;
    const v = c.lobby.voting;
    if (v.queue[v.index].playerId === c.player.id) return;
    v.bonus = !!on;
    broadcast(c.lobby);
  });

  socket.on('vote:next', () => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'voting' || c.lobby.hostId !== c.player.id) return;
    finalizeCurrentVote(c.lobby);
  });

  socket.on('game:restart', () => {
    const c = ctx();
    if (!c || c.lobby.phase !== 'results' || c.lobby.hostId !== c.player.id) return;
    const lobby = c.lobby;
    lobby.phase = 'lobby';
    lobby.spot = null;
    lobby.captures = {};
    lobby.voting = null;
    // Wer nicht mehr verbunden ist, fliegt beim Zurückkehren in die Lobby raus
    for (const p of [...lobby.players.values()]) {
      p.done = false;
      if (!p.connected) lobby.players.delete(p.id);
    }
    broadcast(lobby);
  });

  socket.on('disconnect', () => {
    const c = ctx();
    if (!c || c.player.socketId !== socket.id) return;
    const { lobby, player } = c;
    player.connected = false;
    player.socketId = null;
    broadcast(lobby);
    player.graceTimer = setTimeout(() => {
      player.graceTimer = null;
      if (!player.connected && lobbies.get(lobby.code) === lobby) handleGone(lobby, player);
    }, GRACE_MS);
  });
});

server.listen(PORT, () => {
  console.log(`Geofinder läuft auf http://localhost:${PORT}`);
  if (!MAPS_KEY) {
    console.log('Hinweis: Kein GOOGLE_MAPS_API_KEY gesetzt – Street View läuft nur im eingeschränkten Entwicklermodus.');
  }
});
