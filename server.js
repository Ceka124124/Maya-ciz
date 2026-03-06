'use strict';
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const crypto  = require('crypto');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout:  30000,
  maxHttpBufferSize: 2e6,
});

/* ═══════════════════════════════════════════════
   ÇİZ & BUL  —  Multiplayer Drawing Game Server
   
   FLOW:
   lobby → (round: pick_word → drawing → reveal) × N → scores
   
   RULES:
   • 2–8 players per room
   • Each round one player draws, others guess
   • Drawer picks from 3 random words
   • Correct guess = points for guesser + drawer
   • Points decay over time (faster guess = more points)
   • Hint letters revealed over time
   • 3 rounds total, highest score wins
═══════════════════════════════════════════════ */

// ── Word bank ──
const WORDS = {
  kolay: [
    'elma','araba','ev','kedi','köpek','ağaç','güneş','ay','yıldız','çiçek',
    'balık','kuş','masa','sandalye','kitap','kalem','top','bisiklet','uçak','gemi',
    'pizza','hamburger','dondurma','kek','çay','kahve','telefon','bilgisayar','saat','şapka',
    'ayakkabı','gözlük','çanta','anahtar','mum','balon','kalp','yılan','kurbağa','tavşan',
  ],
  orta: [
    'müzik','dans','futbol','yüzme','tenis','basketbol','voleybol','satranç','bulmaca','resim',
    'fırın','hastane','okul','market','sinema','kütüphane','müze','plaj','orman','dağ',
    'gökkuşağı','fırtına','kar','yağmur','rüzgar','deprem','volkan','tsunami','kasırga','çöl',
    'aslan','kaplan','fil','zürafa','penguen','yunus','ahtapot','timsah','kartal','baykuş',
  ],
  zor: [
    'demokrasi','felsefe','evrim','kara delik','yapay zeka','kuantum','antimadde','nöroplastisite',
    'biyolüminesans','hologram','nanoteknoloji','termodinamik','elektromanyetik','fotosenkez',
    'metamorfoz','simbiyoz','ekosistem','atmosfer','gravitasyon','paralel evren',
  ],
};

function pickWords(difficulty = 'orta', n = 3) {
  const pool = [...(WORDS.kolay || []), ...(WORDS[difficulty] || [])];
  const shuffled = pool.sort(() => Math.random() - .5);
  return shuffled.slice(0, n);
}

// ── Constants ──
const ROOMS      = new Map();
let   roomSeq    = 1;
const timers     = new Map();

const DRAW_TIME  = 80;   // seconds
const PICK_TIME  = 15;   // word pick time
const REVEAL_TIME= 5;    // reveal phase
const ROUNDS     = 3;
const MAX_SCORE  = 500;
const MIN_SCORE  = 50;

const AVATARS = ['🎨','🦊','🐺','🦄','🐸','🎭','🦋','🐼','🦁','🐨','🦀','🐙'];
const COLORS  = ['#e74c3c','#3498db','#2ecc71','#f39c12','#9b59b6','#1abc9c','#e67e22','#e91e63'];

// ── Room factory ──
function makeRoom(id) {
  return {
    id,
    players:    [],      // { id, name, avatar, color, score, roundScore, guessed, connected }
    phase:      'lobby', // lobby | pick_word | drawing | reveal | scores
    round:      0,
    maxRounds:  ROUNDS,
    drawerIdx:  0,
    word:       null,
    wordOptions:[],
    hints:      [],      // revealed indices
    messages:   [],
    strokes:    [],      // all strokes this round for reconnect
    currentStroke: null,
    timeLeft:   0,
    timerStart: 0,
    created:    Date.now(),
  };
}

function findOrCreate() {
  for (const [, r] of ROOMS)
    if (r.phase === 'lobby' && r.players.length < 8) return r;
  const id = `R${roomSeq++}`, r = makeRoom(id);
  ROOMS.set(id, r); return r;
}

// ── Helpers ──
function pub(room, ev, data)  { io.to(`r:${room.id}`).emit(ev, data); }
function pubOthers(room, sid, ev, data) { io.to(`r:${room.id}`).except(sid).emit(ev, data); }

function pushMsg(room, msg) {
  msg.id = msg.id || crypto.randomUUID();
  msg.ts = Date.now();
  room.messages.push(msg);
  if (room.messages.length > 300) room.messages.shift();
  pub(room, 'msg', msg);
}

function sysMsg(room, body, type = 'system') { pushMsg(room, { type, body }); }

function active(room)   { return room.players.filter(p => p.connected); }
function drawer(room)   { return room.players[room.drawerIdx % Math.max(1,room.players.length)]; }
function byId(room, id) { return room.players.find(p => p.id === id); }

function setTimer(room, ms, cb) {
  clearRoomTimer(room);
  const handle = setTimeout(() => {
    if (!ROOMS.has(room.id)) return;
    timers.delete(room.id);
    cb();
  }, ms);
  timers.set(room.id, handle);
}
function clearRoomTimer(room) {
  clearTimeout(timers.get(room.id));
  timers.delete(room.id);
}

function maskWord(word, hints) {
  return word.split('').map((ch, i) =>
    ch === ' ' ? ' ' : (hints.includes(i) ? ch : '_')
  ).join('');
}

// ── State snapshots ──
function snap(room, forId = null) {
  const d  = drawer(room);
  const me = room.players.find(p => p.id === forId);
  const isDrawer = d?.id === forId;
  return {
    id:         room.id,
    phase:      room.phase,
    round:      room.round,
    maxRounds:  room.maxRounds,
    drawerPid:  d?.id,
    drawerName: d?.name,
    timeLeft:   room.timeLeft,
    timerStart: room.timerStart,
    // Word: drawer sees full word, guessers see masked (unless revealed phase)
    word: room.word
      ? (isDrawer || room.phase === 'reveal' || room.phase === 'scores'
          ? room.word
          : maskWord(room.word, room.hints))
      : null,
    wordLen:    room.word?.length,
    hints:      room.hints,
    wordOptions: isDrawer && room.phase === 'pick_word' ? room.wordOptions : [],
    players: room.players.map(p => ({
      id:          p.id,
      name:        p.name,
      avatar:      p.avatar,
      color:       p.color,
      score:       p.score,
      roundScore:  p.roundScore,
      guessed:     p.guessed,
      connected:   p.connected,
      isDrawer:    p.id === d?.id,
    })),
  };
}

function broadcast(room) {
  for (const p of room.players) {
    const s = io.sockets.sockets.get(p.id);
    if (s) s.emit('state', snap(room, p.id));
  }
}

// ── GAME FLOW ──
function startRound(room) {
  room.round++;
  if (room.round > room.maxRounds) return endGame(room);

  // Next drawer
  const act = active(room);
  if (!act.length) return;
  // cycle through all players as drawers across rounds
  const drawerPlayer = act[(room.round - 1) % act.length];
  room.drawerIdx = room.players.indexOf(drawerPlayer);

  // Reset round state
  room.word    = null;
  room.hints   = [];
  room.strokes = [];
  room.wordOptions = [];
  for (const p of room.players) { p.guessed = false; p.roundScore = 0; }

  // Clear canvas
  pub(room, 'clear_canvas', {});
  sysMsg(room, `🎨 Tur ${room.round}/${room.maxRounds} — ${drawerPlayer.name} çiziyor!`, 'round');
  broadcast(room);

  // Pick word phase
  room.phase       = 'pick_word';
  room.wordOptions = pickWords('orta', 3);
  room.timeLeft    = PICK_TIME;
  room.timerStart  = Date.now();
  broadcast(room);

  setTimer(room, PICK_TIME * 1000, () => {
    // Auto-pick if drawer didn't
    if (room.phase === 'pick_word') {
      const auto = room.wordOptions[Math.floor(Math.random() * room.wordOptions.length)];
      startDrawing(room, auto);
    }
  });
}

function startDrawing(room, word) {
  room.word      = word;
  room.hints     = [];
  room.phase     = 'drawing';
  room.timeLeft  = DRAW_TIME;
  room.timerStart= Date.now();
  room.strokes   = [];

  const d = drawer(room);
  sysMsg(room, `✏️ ${d?.name} çizmeye başlıyor! Kelime: ${word.length} harf`, 'draw_start');
  broadcast(room);

  // Schedule hints every 20s
  const totalHints = Math.min(Math.floor(word.replace(/ /g,'').length / 2), 4);
  const hintInterval = Math.floor(DRAW_TIME / (totalHints + 1));
  for (let h = 1; h <= totalHints; h++) {
    setTimeout(() => {
      if (room.phase !== 'drawing' || !room.word) return;
      revealHint(room);
    }, hintInterval * h * 1000);
  }

  setTimer(room, DRAW_TIME * 1000, () => {
    if (room.phase === 'drawing') endRound(room, false);
  });
}

function revealHint(room) {
  if (!room.word) return;
  const chars  = room.word.split('');
  const hidden = chars.map((ch, i) => ch !== ' ' && !room.hints.includes(i) ? i : -1).filter(i => i >= 0);
  if (!hidden.length) return;
  const pick = hidden[Math.floor(Math.random() * hidden.length)];
  room.hints.push(pick);
  pub(room, 'hint', { hints: room.hints, masked: maskWord(room.word, room.hints) });
}

function handleGuess(room, playerId, guess) {
  const p = byId(room, playerId);
  if (!p || p.id === drawer(room)?.id || p.guessed) return false;
  if (room.phase !== 'drawing' || !room.word) return false;

  const norm = s => s.toLowerCase().trim().replace(/[^a-züğışöçğü]/gi,'');
  if (norm(guess) !== norm(room.word)) {
    // Wrong guess — show in chat (partially masked if close)
    pushMsg(room, { type: 'guess', body: guess, name: p.name, avatar: p.avatar, color: p.color, pid: playerId });
    return false;
  }

  // Correct!
  p.guessed = true;
  const elapsed    = (Date.now() - room.timerStart) / 1000;
  const timeRatio  = Math.max(0, 1 - elapsed / DRAW_TIME);
  const pts        = Math.round(MIN_SCORE + (MAX_SCORE - MIN_SCORE) * timeRatio);
  p.score         += pts;
  p.roundScore    += pts;

  // Drawer also gets points
  const d = drawer(room);
  if (d) {
    const drawerPts = Math.round(pts * .5);
    d.score      += drawerPts;
    d.roundScore += drawerPts;
  }

  pushMsg(room, { type: 'correct', body: `${p.avatar} ${p.name} doğru bildi! +${pts} puan`, name: p.name, pts });
  pub(room, 'correct_guess', { pid: playerId, pts });
  broadcast(room);

  // Check if all guessed
  const guessers = active(room).filter(pl => pl.id !== d?.id);
  if (guessers.length > 0 && guessers.every(pl => pl.guessed)) {
    setTimeout(() => endRound(room, true), 800);
  }
  return true;
}

function endRound(room, allGuessed) {
  if (room.phase !== 'drawing') return;
  clearRoomTimer(room);
  room.phase = 'reveal';

  const msg = allGuessed
    ? `🎉 Herkes bildi! Kelime: "${room.word}"`
    : `⏰ Süre doldu! Kelime: "${room.word}"`;
  sysMsg(room, msg, 'reveal');
  pub(room, 'reveal_word', { word: room.word });
  broadcast(room);

  setTimer(room, REVEAL_TIME * 1000, () => {
    const act = active(room);
    if (act.length < 2) return;
    // Next round or end
    if (room.round >= room.maxRounds * act.length || room.round >= room.maxRounds) {
      endGame(room);
    } else {
      startRound(room);
    }
  });
}

function endGame(room) {
  clearRoomTimer(room);
  room.phase = 'scores';
  const sorted = [...room.players].sort((a,b) => b.score - a.score);
  const winner = sorted[0];
  sysMsg(room, `🏆 Oyun bitti! Kazanan: ${winner?.avatar} ${winner?.name} (${winner?.score} puan)`, 'game_end');
  broadcast(room);
}

/* ══════════════════════════════════
   SOCKET
══════════════════════════════════ */
io.on('connection', socket => {

  socket.on('join', ({ name, roomId: rId } = {}, cb) => {
    const nm = (name || 'Misafir').slice(0, 20).trim();
    if (!nm) return cb?.({ ok: false, e: 'Ad gerekli' });

    let room;
    if (rId && ROOMS.has(rId)) {
      room = ROOMS.get(rId);
    } else {
      room = findOrCreate();
    }

    if (room.players.length >= 8 && room.phase === 'lobby') {
      room = makeRoom(`R${roomSeq++}`);
      ROOMS.set(room.id, room);
    }

    // Reconnect check
    const existing = room.players.find(p => p.name === nm && !p.connected);
    let player;
    if (existing) {
      existing.id        = socket.id;
      existing.connected = true;
      player = existing;
    } else {
      if (room.phase !== 'lobby') return cb?.({ ok: false, e: 'Oyun devam ediyor' });
      const slot = room.players.length;
      player = {
        id: socket.id, name: nm, slot,
        avatar:     AVATARS[slot % AVATARS.length],
        color:      COLORS[slot % COLORS.length],
        score:      0,
        roundScore: 0,
        guessed:    false,
        connected:  true,
      };
      room.players.push(player);
    }

    socket.join(`r:${room.id}`);
    socket.data.rid = room.id;
    socket.data.pid = socket.id;

    // Send current canvas strokes on reconnect
    if (room.strokes.length) socket.emit('canvas_restore', { strokes: room.strokes });
    socket.emit('history', room.messages.slice(-80));
    socket.emit('state', snap(room, socket.id));

    sysMsg(room, `${player.avatar} ${nm} odaya katıldı!`, 'join');
    broadcast(room);
    cb?.({ ok: true, roomId: room.id, pid: socket.id, avatar: player.avatar, color: player.color });
  });

  socket.on('start', ({} = {}, cb) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room) return cb?.({ ok: false });
    if (room.phase !== 'lobby') return cb?.({ ok: false, e: 'Zaten başladı' });
    if (room.players.length < 2) return cb?.({ ok: false, e: 'En az 2 oyuncu gerek' });
    room.round = 0;
    startRound(room);
    cb?.({ ok: true });
  });

  // Word pick
  socket.on('pick_word', ({ word } = {}, cb) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'pick_word') return cb?.({ ok: false });
    if (drawer(room)?.id !== socket.id) return cb?.({ ok: false, e: 'Siz çizici değilsiniz' });
    if (!room.wordOptions.includes(word)) return cb?.({ ok: false, e: 'Geçersiz kelime' });
    clearRoomTimer(room);
    startDrawing(room, word);
    cb?.({ ok: true });
  });

  // Drawing events — streamed to all others
  socket.on('draw_start', (data) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    room.currentStroke = { color: data.color, width: data.width, points: [{ x: data.x, y: data.y }] };
    pubOthers(room, socket.id, 'draw_start', data);
  });

  socket.on('draw_move', (data) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    if (room.currentStroke) room.currentStroke.points.push({ x: data.x, y: data.y });
    pubOthers(room, socket.id, 'draw_move', data);
  });

  socket.on('draw_end', (data) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    if (room.currentStroke) {
      room.strokes.push(room.currentStroke);
      room.currentStroke = null;
    }
    pubOthers(room, socket.id, 'draw_end', data);
  });

  socket.on('draw_fill', (data) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    room.strokes.push({ type: 'fill', color: data.color, x: data.x, y: data.y });
    pubOthers(room, socket.id, 'draw_fill', data);
  });

  socket.on('clear_canvas', ({} = {}) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    room.strokes = [];
    pub(room, 'clear_canvas', {});
  });

  socket.on('undo', ({} = {}) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'drawing') return;
    if (drawer(room)?.id !== socket.id) return;
    // Remove last stroke
    if (room.strokes.length) room.strokes.pop();
    pub(room, 'canvas_restore', { strokes: room.strokes });
  });

  // Guess
  socket.on('guess', ({ text } = {}) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room) return;
    const p = byId(room, socket.id);
    if (!p) return;
    const body = (text || '').trim().slice(0, 100);
    if (!body) return;
    if (room.phase !== 'drawing') {
      pushMsg(room, { type: 'chat', body, name: p.name, avatar: p.avatar, color: p.color, pid: socket.id });
      return;
    }
    handleGuess(room, socket.id, body);
  });

  // Chat (non-drawing)
  socket.on('chat', ({ text } = {}) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room) return;
    const p = byId(room, socket.id);
    if (!p) return;
    const body = (text || '').trim().slice(0, 200);
    if (!body) return;
    pushMsg(room, { type: 'chat', body, name: p.name, avatar: p.avatar, color: p.color, pid: socket.id });
  });

  // Emoji react
  socket.on('emoji', ({ emoji } = {}) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room) return;
    const p = byId(room, socket.id);
    pub(room, 'emoji', { emoji, pid: socket.id, name: p?.name, avatar: p?.avatar });
  });

  socket.on('new_game', ({} = {}, cb) => {
    const room = ROOMS.get(socket.data.rid);
    if (!room || room.phase !== 'scores') return cb?.({ ok: false });
    room.phase  = 'lobby';
    room.round  = 0;
    room.strokes= [];
    room.word   = null;
    room.messages = [];
    for (const p of room.players) { p.score = 0; p.roundScore = 0; p.guessed = false; }
    pub(room, 'clear_canvas', {});
    broadcast(room);
    sysMsg(room, '🔄 Yeni oyun — hazır olun!');
    cb?.({ ok: true });
  });

  socket.on('disconnect', () => {
    const room = ROOMS.get(socket.data.rid);
    if (!room) return;
    const p = byId(room, socket.id);
    if (!p) return;
    p.connected = false;
    sysMsg(room, `${p.avatar} ${p.name} bağlantısı kesildi...`);

    // If drawer disconnected, end round
    if (room.phase === 'drawing' && drawer(room)?.id === socket.id) {
      clearRoomTimer(room);
      room.phase = 'reveal';
      pub(room, 'reveal_word', { word: room.word });
      sysMsg(room, `Çizici ayrıldı! Kelime: "${room.word}"`, 'reveal');
      broadcast(room);
      setTimer(room, 3000, () => {
        if (active(room).length >= 2) startRound(room);
        else { room.phase = 'lobby'; broadcast(room); }
      });
    }
    broadcast(room);
    setTimeout(() => {
      const r = ROOMS.get(room?.id);
      if (r && r.players.every(pl => !pl.connected)) ROOMS.delete(room.id);
    }, 300_000);
  });
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🎨  Çiz & Bul  →  http://localhost:${PORT}`));
