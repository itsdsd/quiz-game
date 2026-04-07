const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.static(path.join(__dirname, 'public')));

const questions = require('./data/questions.json');

// ── Config ─────────────────────────────────────────────────────
const LOBBY_COUNTDOWN   = 30;  // seconds before game starts after 80% ready
const QUESTION_TIMEOUT  = 60;  // seconds per question before auto-skip
const ANSWER_PAUSE      = 10;  // seconds after correct answer before next question
const TIMEOUT_PAUSE     = 3;   // seconds to show "time's up" before moving on
const READY_THRESHOLD   = 0.8; // fraction of players that must be ready

// ── Room management ─────────────────────────────────────────────
const rooms = {};

function createRoom(key) {
  return {
    key,
    players: {},    // socketId → { username, score, ready }
    state: 'lobby', // lobby | countdown | playing | answer_pause | finished
    currentQuestion: 0,
    timers: {},
  };
}

function publicPlayers(room) {
  return Object.entries(room.players).map(([id, p]) => ({
    id,
    username: p.username,
    score: p.score,
    ready: p.ready,
  }));
}

function broadcastRoom(room) {
  const players = publicPlayers(room);
  io.to(room.key).emit('room_update', {
    state: room.state,
    players,
    playerCount: players.length,
    readyCount: players.filter(p => p.ready).length,
  });
}

function clearTimers(room) {
  Object.values(room.timers).forEach(t => {
    clearTimeout(t);
    clearInterval(t);
  });
  room.timers = {};
}

// ── Game flow ───────────────────────────────────────────────────
function startLobbyCountdown(room) {
  if (room.state !== 'lobby') return;
  room.state = 'countdown';
  broadcastRoom(room);

  let secs = LOBBY_COUNTDOWN;
  io.to(room.key).emit('lobby_countdown', { seconds: secs });

  room.timers.lobby = setInterval(() => {
    secs--;
    if (secs <= 0) {
      clearInterval(room.timers.lobby);
      startGame(room);
    } else {
      io.to(room.key).emit('lobby_countdown', { seconds: secs });
    }
  }, 1000);
}

function startGame(room) {
  clearTimers(room);
  room.state = 'playing';
  room.currentQuestion = 0;
  Object.values(room.players).forEach(p => { p.score = 0; p.ready = false; });
  io.to(room.key).emit('game_start');
  showQuestion(room);
}

function showQuestion(room) {
  if (room.currentQuestion >= questions.length) {
    endGame(room);
    return;
  }

  room.state = 'playing';
  const q = questions[room.currentQuestion];

  io.to(room.key).emit('question', {
    number: room.currentQuestion + 1,
    total: questions.length,
    image: q.image,
    timeLimit: QUESTION_TIMEOUT,
  });

  // Auto-skip when time runs out
  room.timers.questionTimeout = setTimeout(() => {
    io.to(room.key).emit('time_up', { answer: q.answer });
    room.timers.skipDelay = setTimeout(() => {
      room.currentQuestion++;
      showQuestion(room);
    }, TIMEOUT_PAUSE * 1000);
  }, QUESTION_TIMEOUT * 1000);
}

function endGame(room) {
  clearTimers(room);
  room.state = 'finished';

  const leaderboard = Object.values(room.players)
    .sort((a, b) => b.score - a.score)
    .map(p => ({ username: p.username, score: p.score }));

  io.to(room.key).emit('game_over', { leaderboard });
}

// ── Socket events ───────────────────────────────────────────────
io.on('connection', (socket) => {
  let roomKey = null;
  let username = null;

  socket.on('join', (data) => {
    const key  = String(data.roomKey  || '').trim().toUpperCase().replace(/\s+/g, '');
    const name = String(data.username || '').trim();

    if (!key || !name) {
      socket.emit('join_error', { message: 'Room key and username are required.' });
      return;
    }
    if (name.length > 20) {
      socket.emit('join_error', { message: 'Username must be 20 characters or fewer.' });
      return;
    }

    if (!rooms[key]) rooms[key] = createRoom(key);
    const room = rooms[key];

    if (!['lobby', 'countdown'].includes(room.state)) {
      socket.emit('join_error', { message: 'Game already in progress. Wait for the next round.' });
      return;
    }

    const takenByOther = Object.entries(room.players)
      .some(([id, p]) => p.username.toLowerCase() === name.toLowerCase() && id !== socket.id);
    if (takenByOther) {
      socket.emit('join_error', { message: 'That name is already taken in this room.' });
      return;
    }

    roomKey  = key;
    username = name;

    room.players[socket.id] = { username: name, score: 0, ready: false };
    socket.join(key);

    socket.emit('joined', { roomKey: key, username: name, state: room.state });

    if (room.state === 'countdown') {
      // Send them the current countdown state so they see the timer immediately
      socket.emit('lobby_countdown', { seconds: 1 }); // server will continue emitting
    }

    broadcastRoom(room);
  });

  socket.on('toggle_ready', () => {
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    if (room.state !== 'lobby') return;

    const player = room.players[socket.id];
    if (!player) return;

    player.ready = !player.ready;
    broadcastRoom(room);

    const players = Object.values(room.players);
    const readyRatio = players.filter(p => p.ready).length / players.length;
    if (readyRatio >= READY_THRESHOLD && players.length >= 1) {
      startLobbyCountdown(room);
    }
  });

  socket.on('submit_answer', ({ answer }) => {
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    if (room.state !== 'playing') return;

    const player = room.players[socket.id];
    if (!player) return;

    const q = questions[room.currentQuestion];
    const submitted = String(answer || '').trimEnd().toLowerCase();
    const correct   = q.answer.trimEnd().toLowerCase();

    if (submitted === correct) {
      clearTimers(room);
      player.score++;
      room.state = 'answer_pause';

      io.to(roomKey).emit('correct_answer', {
        username: player.username,
        answer:   q.answer,
        players:  publicPlayers(room),
      });

      let pauseSecs = ANSWER_PAUSE;
      io.to(roomKey).emit('next_countdown', { seconds: pauseSecs });

      room.timers.pause = setInterval(() => {
        pauseSecs--;
        if (pauseSecs <= 0) {
          clearInterval(room.timers.pause);
          room.currentQuestion++;
          showQuestion(room);
        } else {
          io.to(roomKey).emit('next_countdown', { seconds: pauseSecs });
        }
      }, 1000);
    } else {
      socket.emit('wrong_answer');
    }
  });

  socket.on('play_again', () => {
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    if (room.state !== 'finished') return;

    clearTimers(room);
    room.state = 'lobby';
    room.currentQuestion = 0;
    Object.values(room.players).forEach(p => { p.score = 0; p.ready = false; });

    io.to(roomKey).emit('reset_to_lobby');
    broadcastRoom(room);
  });

  socket.on('disconnect', () => {
    if (!roomKey || !rooms[roomKey]) return;
    const room = rooms[roomKey];
    delete room.players[socket.id];

    const remaining = Object.keys(room.players).length;

    if (remaining === 0) {
      // Last player left — kill the room entirely
      clearTimers(room);
      delete rooms[roomKey];
      return;
    }

    // If countdown was running, check if ready% still meets threshold
    if (room.state === 'countdown') {
      const players = Object.values(room.players);
      const readyRatio = players.filter(p => p.ready).length / players.length;
      if (readyRatio < READY_THRESHOLD) {
        // Cancel countdown, go back to lobby
        clearTimers(room);
        room.state = 'lobby';
        io.to(room.key).emit('reset_to_lobby');
      }
    }

    broadcastRoom(room);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Quiz Game server running → http://localhost:${PORT}`);
});
