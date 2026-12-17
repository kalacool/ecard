/* 對戰電腦模式：整個在瀏覽器裡跑，不連網路 */
(function (root) {
'use strict';
var __store = {};
var CacheService = { getScriptCache: function () { return {
  get: function (k) { return Object.prototype.hasOwnProperty.call(__store, k) ? __store[k] : null; },
  put: function (k, v) { __store[k] = v; } }; } };
var LockService = { getScriptLock: function () { return { waitLock: function () {}, releaseLock: function () {} }; } };
var Utilities = { getUuid: function () { return 'L' + Math.random().toString(36).slice(2) + Date.now().toString(36); } };
/**
 * 皇帝牌 E-Card — 對戰電腦用的本機引擎（與 Apps Script 版同一套規則）
 *
 * 規則：
 *  - 皇帝方：皇帝×1 + 市民×4；奴隸方：奴隸×1 + 市民×4
 *  - 皇帝 > 市民 > 奴隸 > 皇帝；市民對市民平手，繼續出下一張
 *  - 共 12 局，每 3 局交換陣營；每局輪流喊注（10~50），喊注者出第 1 手
 *  - 同一局內每一手輪流先出（第 1 手喊注者先，第 2 手對方先…）
 *  - 皇帝方贏 ×1，奴隸方贏 ×4（雙方隨機時期望值為 0）
 *  - 超時直接判該局輸（喊注階段超時以最低注 10 計算）
 *
 * 所有判定都在伺服器端，對手的牌在掀開前不會傳到瀏覽器。
 */

// ===== 設定 =====
var ROUNDS = 12;
var SWAP_EVERY = 3;
var BET_OPTIONS = [10, 20, 30, 40, 50];
var SLAVE_MULT = 4;            // 奴隸方獲勝倍率
var CHIP_OPTIONS = [500, 1000, 3000];
var THINK_OPTIONS = [10, 20, 30, 60, 0]; // 0 = 不限時
var REVEAL_MS = 2200;        // 掀牌後停留時間
var ROUND_END_MS = 4500;     // 每局結算畫面停留時間
var TIMEOUT_GRACE_MS = 1500; // 網路延遲寬限（最後一刻出牌的請求還在路上）
var ROOM_TTL_SEC = 21600;    // 房間保存 6 小時
var ONLINE_WINDOW_MS = 12000;
var AI_LEVELS = ['easy', 'normal', 'hard'];
var LEVEL_NAME = { easy: '簡單', normal: '普通', hard: '困難' };

// ===== 對外 API（前端以 google.script.run 呼叫）=====

function createRoom(opts) {
  opts = opts || {};
  var mode = opts.mode === 'ai' ? 'ai' : 'pvp';
  var settings = {
    chips: CHIP_OPTIONS.indexOf(Number(opts.chips)) >= 0 ? Number(opts.chips) : 1000,
    think: THINK_OPTIONS.indexOf(Number(opts.think)) >= 0 ? Number(opts.think) : 30
  };
  var aiLevel = AI_LEVELS.indexOf(opts.aiLevel) >= 0 ? opts.aiLevel : 'normal';

  return withLock_(function () {
    var code;
    do { code = genCode_(); } while (load_(code));
    var token = Utilities.getUuid();
    var room = {
      code: code, mode: mode, aiLevel: mode === 'ai' ? aiLevel : null,
      settings: settings, createdAt: now_(), status: 'waiting', swap: 0,
      players: [{ token: token, name: cleanName_(opts.name, '玩家A'), chips: 0, isAI: false }, null],
      rematch: [false, false], log: [], stats: newStats_()
    };
    if (mode === 'ai') {
      room.players[1] = { token: 'AI', name: '電腦（' + LEVEL_NAME[aiLevel] + '）', chips: 0, isAI: true };
      startGame_(room);
    }
    save_(room);
    return { code: code, token: token, state: view_(room, 0) };
  });
}

function joinRoom(code, name, token) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return withLock_(function () {
    var room = load_(code);
    if (!room) throw new Error('找不到房間 ' + code + '（可能打錯或已過期）');
    if (token) {
      var i = idxOf_(room, token);
      if (i >= 0) return { code: code, token: token, state: view_(room, i) };
    }
    if (room.mode === 'ai') throw new Error('這是電腦對戰房，無法加入');
    if (room.status !== 'waiting' || room.players[1]) throw new Error('房間已滿或已開始');
    var t = Utilities.getUuid();
    room.players[1] = { token: t, name: cleanName_(name, '玩家B'), chips: 0, isAI: false };
    startGame_(room);
    save_(room);
    return { code: code, token: t, state: view_(room, 1) };
  });
}

function getState(code, token) {
  var room = load_(code);
  if (!room) throw new Error('房間不存在或已過期');
  var idx = idxOf_(room, token);
  if (idx < 0) throw new Error('你不在這個房間');
  touch_(code, idx);
  // 先在副本上試算，需要推進狀態時才上鎖寫入
  if (advance_(JSON.parse(JSON.stringify(room)))) {
    room = withLock_(function () {
      var r = load_(code);
      if (r && advance_(r)) save_(r);
      return r;
    });
  }
  return view_(room, idx);
}

function act(code, token, action) {
  return withLock_(function () {
    var room = load_(code);
    if (!room) throw new Error('房間不存在或已過期');
    var idx = idxOf_(room, token);
    if (idx < 0) throw new Error('你不在這個房間');
    touch_(code, idx);
    advance_(room);
    var err = applyAction_(room, idx, action || {});
    save_(room);
    var v = view_(room, idx);
    if (err) v.error = err;
    return v;
  });
}

// ===== 動作 =====

function applyAction_(room, idx, a) {
  switch (a.type) {
    case 'bet': {
      if (room.status !== 'playing' || room.phase !== 'bet' || room.actor !== idx) return '現在不是你喊注';
      var amt = Number(a.amount);
      if (BET_OPTIONS.indexOf(amt) < 0) return '賭注不合法';
      doBet_(room, amt);
      return null;
    }
    case 'place': {
      if (room.status !== 'playing' || room.phase !== 'place' || room.actor !== idx) return '現在不是你出牌';
      if (room.hands[idx].indexOf(a.card) < 0) return '你沒有這張牌';
      doPlace_(room, idx, a.card);
      return null;
    }
    case 'rematch': {
      if (room.status !== 'over') return null;
      var opp = room.players[1 - idx];
      if (!opp || opp.left) return '對手已離開';
      room.rematch[idx] = true;
      if (opp.isAI) room.rematch[1 - idx] = true;
      if (room.rematch[0] && room.rematch[1]) {
        room.swap = 1 - (room.swap || 0); // 下一場換對方先當皇帝
        startGame_(room);
      }
      return null;
    }
    case 'leave': {
      room.players[idx].left = true;
      if (room.status === 'playing') endGame_(room, 'left', 1 - idx);
      else if (room.status === 'waiting') room.status = 'closed';
      return null;
    }
  }
  return '未知動作';
}

function startGame_(room) {
  room.status = 'playing';
  room.players.forEach(function (p) { p.chips = room.settings.chips; });
  room.log = [];
  room.rematch = [false, false];
  room.final = null;
  startRound_(room, 1);
}

function startRound_(room, r) {
  room.round = r;
  var block = Math.floor((r - 1) / SWAP_EVERY);
  room.emperorIdx = ((block + room.swap) % 2 === 0) ? 0 : 1;
  room.firstIdx = ((r - 1 + room.swap) % 2 === 0) ? 0 : 1;
  room.hands = [];
  room.hands[room.emperorIdx] = ['E', 'C', 'C', 'C', 'C'];
  room.hands[1 - room.emperorIdx] = ['S', 'C', 'C', 'C', 'C'];
  room.bet = 0;
  room.trick = 1;
  room.table = [null, null];
  room.tricks = [];
  room.result = null;
  room.until = 0;
  room.phase = 'bet';
  setActor_(room, room.firstIdx);
}

function setActor_(room, idx) {
  var t = now_();
  room.actor = idx;
  room.turnStart = t;
  room.deadline = room.settings.think > 0 ? t + room.settings.think * 1000 : 0;
  room.aiAt = room.players[idx].isAI ? t + 900 + Math.floor(Math.random() * 1800) : 0;
  // 最後一張牌自動打出
  if (room.phase === 'place' && room.hands[idx].length === 1) {
    doPlace_(room, idx, room.hands[idx][0]);
  }
}

function doBet_(room, amt) {
  room.bet = amt;
  room.phase = 'place';
  setActor_(room, leader_(room));
}

/** 本手由誰先出：奇數手 = 本局喊注者，偶數手 = 對方 */
function leader_(room) {
  return room.trick % 2 === 1 ? room.firstIdx : 1 - room.firstIdx;
}

function doPlace_(room, idx, card) {
  var k = room.hands[idx].indexOf(card);
  room.hands[idx].splice(k, 1);
  room.table[idx] = card;
  if (room.table[1 - idx] === null) setActor_(room, 1 - idx);
  else reveal_(room);
}

function beats_(x, y) {
  return (x === 'E' && y === 'C') || (x === 'C' && y === 'S') || (x === 'S' && y === 'E');
}

function reveal_(room) {
  var a = room.table[0], b = room.table[1];
  var w = beats_(a, b) ? 0 : (beats_(b, a) ? 1 : -1);
  recordStats_(room);
  room.tricks.push({ cards: [a, b], winner: w });
  room.trickWinner = w;
  room.phase = 'reveal';
  room.actor = -1; room.deadline = 0; room.aiAt = 0;
  room.until = now_() + REVEAL_MS;
}

function finishRound_(room, winner, reason) {
  var loser = 1 - winner;
  var slaveIdx = 1 - room.emperorIdx;
  var mult = winner === slaveIdx ? SLAVE_MULT : 1;
  var amount = Math.min(room.bet * mult, room.players[loser].chips);
  room.players[loser].chips -= amount;
  room.players[winner].chips += amount;
  room.result = { winner: winner, amount: amount, mult: mult, reason: reason, by: reason === 'timeout' ? loser : -1 };
  room.log.push({
    round: room.round, emperorIdx: room.emperorIdx, firstIdx: room.firstIdx, bet: room.bet,
    winner: winner, amount: amount, mult: mult, reason: reason, by: room.result.by
  });
  room.phase = 'roundEnd';
  room.actor = -1; room.deadline = 0; room.aiAt = 0;
  room.until = now_() + ROUND_END_MS;
}

function endGame_(room, reason, forcedWinner) {
  room.status = 'over';
  room.phase = 'over';
  room.actor = -1; room.deadline = 0; room.aiAt = 0;
  var w;
  if (forcedWinner !== undefined) w = forcedWinner;
  else {
    var c0 = room.players[0].chips, c1 = room.players[1].chips;
    w = c0 > c1 ? 0 : (c1 > c0 ? 1 : -1);
  }
  room.final = { winner: w, reason: reason };
  room.rematch = [false, false];
}

/** 依時間推進狀態（超時、AI 行動、掀牌停留、局間停留）。回傳是否有變化。 */
function advance_(room) {
  var changed = false;
  for (var guard = 0; guard < 30 && room.status === 'playing'; guard++) {
    var t = now_();
    if ((room.phase === 'bet' || room.phase === 'place') && room.deadline &&
        t > room.deadline + TIMEOUT_GRACE_MS && !room.players[room.actor].isAI) {
      if (!room.bet) room.bet = BET_OPTIONS[0];
      finishRound_(room, 1 - room.actor, 'timeout');
      changed = true; continue;
    }
    if (room.aiAt && t >= room.aiAt && room.actor >= 0 && room.players[room.actor].isAI) {
      aiAct_(room);
      changed = true; continue;
    }
    if (room.phase === 'reveal' && t >= room.until) {
      if (room.trickWinner === -1) {
        room.trick++;
        room.table = [null, null];
        room.phase = 'place';
        setActor_(room, leader_(room));
      } else {
        finishRound_(room, room.trickWinner, 'normal');
      }
      changed = true; continue;
    }
    if (room.phase === 'roundEnd' && t >= room.until) {
      if (room.round >= ROUNDS || room.players[0].chips <= 0 || room.players[1].chips <= 0) endGame_(room, 'done');
      else startRound_(room, room.round + 1);
      changed = true; continue;
    }
    break;
  }
  return changed;
}

// ===== 電腦 AI =====

function newStats_() {
  return { E: { risk: [0, 0, 0, 0, 0, 0], ev: [0, 0, 0, 0, 0, 0] },
           S: { risk: [0, 0, 0, 0, 0, 0], ev: [0, 0, 0, 0, 0, 0] } };
}

/** 記錄真人玩家（index 0）在第幾手打出皇帝/奴隸，供困難 AI 讀牌 */
function recordStats_(room) {
  if (room.mode !== 'ai') return;
  var h = 0, t = room.trick;
  if (t >= 5) return;
  var s = room.emperorIdx === h ? 'E' : 'S';
  var had = room.table[h] === s || room.hands[h].indexOf(s) >= 0;
  if (!had) return;
  room.stats[s].risk[t]++;
  if (room.table[h] === s) room.stats[s].ev[t]++;
}

/** 估計真人在第 t 手（尚未出過特殊牌的前提下）打出特殊牌的機率 */
function hazard_(room, s, t) {
  var base = 1 / (6 - t);
  var st = room.stats[s];
  return (st.ev[t] + 2 * base) / (st.risk[t] + 2);
}

function aiAct_(room) {
  var idx = room.actor;
  room.aiAt = 0;
  if (room.phase === 'bet') doBet_(room, aiBet_(room, idx));
  else if (room.phase === 'place') doPlace_(room, idx, aiCard_(room, idx));
}

function aiBet_(room, idx) {
  var lv = room.aiLevel;
  if (lv === 'easy') return pick_([30, 40, 50]);   // 簡單：不看局勢，愛押大
  return situate_(room, idx, baseBet_(room, idx, lv));
}

// 依籌碼與局勢調整喊注（普通、困難共用）
function situate_(room, idx, bet) {
  var me = room.players[idx].chips, opp = room.players[1 - idx].chips;
  var lead = me - opp, amEmp = room.emperorIdx === idx;
  var left = ROUNDS - room.round;               // 這局之後還剩幾局
  // 對手在剩下所有局（含本局）最多能追回多少
  var swing = 0;
  for (var r = room.round; r <= ROUNDS; r++) {
    var empIdx = (Math.floor((r - 1) / SWAP_EVERY) + room.swap) % 2 === 0 ? 0 : 1;
    swing += (empIdx === idx ? 50 * SLAVE_MULT : 50);
  }
  if (lead > swing) return 10;                 // 已經鎖定勝局，押最小
  var i = BET_OPTIONS.indexOf(bet);
  // 領先就收、落後就放；越接近終局越明顯
  var press = lead / (60 * (left + 1));
  i -= Math.max(-3, Math.min(3, Math.round(press * 2)));
  var desperate = lead < 0 && left <= 2 && -lead > swing / 3;
  if (desperate) i = 4;                         // 最後關頭落後很多：梭哈 50
  i = Math.max(0, Math.min(4, i));
  bet = BET_OPTIONS[i];
  // 皇帝方一次最多輸 4 倍：別讓單局輸掉超過手上籌碼的 40%（拚命時例外）
  if (amEmp && !desperate) {
    var cap = Math.max(10, Math.floor(me * 0.4 / SLAVE_MULT / 10) * 10);
    bet = Math.min(bet, cap);
  }
  return bet;
}

function baseBet_(room, idx, lv) {
  if (lv === 'hard') {
    // 真人越好讀，下注越大
    var s = room.emperorIdx === 0 ? 'E' : 'S';
    var dev = 0;
    for (var t = 1; t <= 4; t++) dev += Math.abs(hazard_(room, s, t) - 1 / (6 - t));
    var conf = Math.min(1, 0.3 + dev);
    var i = Math.round(conf * 4 + (Math.random() - 0.5) * 2);
    return BET_OPTIONS[Math.max(0, Math.min(4, i))];
  }
  return pick_(BET_OPTIONS);
}

function aiCard_(room, idx) {
  var hand = room.hands[idx];
  var sp = hand.indexOf('E') >= 0 ? 'E' : (hand.indexOf('S') >= 0 ? 'S' : null);
  if (!sp) return 'C';
  var n = hand.length;
  if (n === 1) return hand[0];
  var base = 1 / n, p = base, lv = room.aiLevel;
  if (lv === 'easy') {
    p = room.trick <= 2 ? 0.6 : base;         // 有「急著出」的壞習慣
  } else if (lv === 'hard') {
    var h = hazard_(room, sp === 'E' ? 'S' : 'E', room.trick);
    if (sp === 'E') p = base * Math.pow(Math.max(0.01, 1 - h) / (1 - base), 3);
    else p = base * Math.pow(h / base, 1.5);
    p = 0.8 * p + 0.2 * base;                 // 保留隨機性，避免被反讀
  }
  p = Math.max(0.03, Math.min(0.95, p));
  return Math.random() < p ? sp : 'C';
}

// ===== 給前端的視角（隱藏對手資訊）=====

function view_(room, me) {
  var opp = 1 - me;
  var v = {
    code: room.code, mode: room.mode, aiLevel: room.aiLevel, settings: room.settings,
    status: room.status, phase: room.phase || null, round: room.round || 0,
    rounds: ROUNDS, swapEvery: SWAP_EVERY, betOptions: BET_OPTIONS,
    ver: room.ver || 0, serverNow: now_(), me: me,
    players: room.players.map(function (p, i) {
      return p ? { name: p.name, chips: p.chips, isAI: !!p.isAI, left: !!p.left,
                   online: p.isAI ? true : isOnline_(room.code, i) } : null;
    })
  };
  if (room.status === 'playing' || room.status === 'over') {
    var reveal = room.phase === 'reveal' || room.phase === 'roundEnd' || room.phase === 'over';
    var tb = room.table || [null, null];
    v.myRole = room.emperorIdx === me ? 'E' : 'S';
    v.iAmFirst = room.firstIdx === me;          // 本局由我喊注
    v.iLead = leader_(room) === me;             // 這一手由我先出
    v.bet = room.bet;
    v.trick = room.trick;
    v.myHand = (room.hands && room.hands[me] || []).slice();
    v.oppCount = room.hands ? room.hands[opp].length : 0;
    v.table = { me: tb[me], opp: tb[opp] ? (reveal ? tb[opp] : 'X') : null };
    v.tricks = (room.tricks || []).map(function (x) {
      return { me: x.cards[me], opp: x.cards[opp], res: x.winner < 0 ? 0 : (x.winner === me ? 1 : -1) };
    });
    v.myTurn = room.actor === me;
    v.oppTurn = room.actor === opp;
    v.deadline = room.deadline || 0;
    v.thinkMs = room.settings.think * 1000;
    v.graceMs = TIMEOUT_GRACE_MS;
    v.result = room.result ? {
      iWon: room.result.winner === me, amount: room.result.amount, mult: room.result.mult,
      reason: room.result.reason, timeoutByMe: room.result.by === me
    } : null;
    v.log = (room.log || []).map(function (l) {
      return { round: l.round, myRole: l.emperorIdx === me ? 'E' : 'S', iCalled: l.firstIdx === me,
               bet: l.bet, iWon: l.winner === me, amount: l.amount, mult: l.mult,
               reason: l.reason, timeoutByMe: l.by === me };
    });
    v.final = room.final ? {
      result: room.final.winner < 0 ? 'draw' : (room.final.winner === me ? 'win' : 'lose'),
      reason: room.final.reason
    } : null;
    v.rematch = { me: !!room.rematch[me], opp: !!room.rematch[opp] };
  }
  return v;
}

// ===== 工具 =====

function now_() { return Date.now(); }
function pick_(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function cache_() { return CacheService.getScriptCache(); }
function load_(code) {
  if (!code) return null;
  var s = cache_().get('room_' + code);
  return s ? JSON.parse(s) : null;
}
function save_(room) {
  room.ver = (room.ver || 0) + 1;
  cache_().put('room_' + room.code, JSON.stringify(room), ROOM_TTL_SEC);
}
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}
function idxOf_(room, token) {
  if (!token) return -1;
  for (var i = 0; i < 2; i++) if (room.players[i] && room.players[i].token === token) return i;
  return -1;
}
function touch_(code, idx) { cache_().put('seen_' + code + '_' + idx, String(now_()), 600); }
function isOnline_(code, idx) {
  var s = cache_().get('seen_' + code + '_' + idx);
  return !!s && now_() - Number(s) < ONLINE_WINDOW_MS;
}
function genCode_() {
  var cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', s = '';
  for (var i = 0; i < 5; i++) s += cs.charAt(Math.floor(Math.random() * cs.length));
  return s;
}
function cleanName_(n, def) {
  var s = String(n || '').replace(/[<>&"']/g, '').trim().slice(0, 12);
  return s || def;
}

root.ECardEngine = { createRoom: createRoom, joinRoom: joinRoom, getState: getState, act: act };
})(this);
