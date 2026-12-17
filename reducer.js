/**
 * 皇帝牌 E-Card — 連線對戰規則計算（無伺服器版）
 *
 * Firebase 只負責存放雙方「寫入的事件」（喊注、出牌指紋、公開的牌），
 * 每個瀏覽器用這支純函式，依同一套規則＋Firebase 伺服器時間算出目前局面，
 * 所以兩邊看到的結果一定一致。
 *
 * 防偷看：出牌時只寫 sha256(牌 + ':' + 隨機亂數)；雙方都蓋牌後才公開牌與亂數，
 * 指紋對不上、或出了手上沒有的牌 → 判作弊輸；不公開 → 超時判輸。
 *
 * 資料結構 rooms/{code}:
 *   meta: { code, host, settings:{chips, think}, createdAt }
 *   p:    { 0:{uid,name}, 1:{uid,name} }
 *   presence: { 0:true, 1:true }
 *   g: { {g}: { startAt, rm:{0,1}, left:{i: ts},
 *               r: { {round}: { b:{i:{a, at}},
 *                               t:{ {trick}: { c:{i:{h, at}}, v:{i:{card, n, at}} } } } } } }
 */
(function (root) {
  'use strict';
  var R = {};
  R.ROUNDS = 12;
  R.SWAP_EVERY = 3;
  R.BETS = [10, 20, 30, 40, 50];
  R.CHIPS = [500, 1000, 3000];
  R.THINKS = [10, 20, 30, 60, 0];
  R.GRACE = 1000;        // 動作寫入時間可超過期限多少（網路延遲）
  R.SETTLE = 900;        // 期限＋寬限後再等多久才宣告超時（讓在途的寫入先到）
  R.REVEAL_MS = 2200;    // 掀牌後停留
  R.ROUND_END_MS = 4500; // 局結算停留
  R.REVEAL_LIMIT = 15000;// 雙方蓋牌後，公開牌的期限（正常是自動、1 秒內）

  // ---------- SHA-256（同步，僅 ASCII）----------
  function sha256(ascii) {
    function rr(v, a) { return (v >>> a) | (v << (32 - a)); }
    var mp = Math.pow, maxWord = mp(2, 32), result = '', words = [], bitLen = ascii.length * 8, i, j;
    var hash = sha256.h = sha256.h || [], k = sha256.k = sha256.k || [], pc = k.length, comp = {};
    for (var cand = 2; pc < 64; cand++) {
      if (!comp[cand]) {
        for (i = 0; i < 313; i += cand) comp[i] = cand;
        hash[pc] = (mp(cand, 0.5) * maxWord) | 0;
        k[pc++] = (mp(cand, 1 / 3) * maxWord) | 0;
      }
    }
    ascii += '\x80';
    while (ascii.length % 64 - 56) ascii += '\x00';
    for (i = 0; i < ascii.length; i++) {
      j = ascii.charCodeAt(i);
      if (j >> 8) return null;
      words[i >> 2] |= j << ((3 - i) % 4) * 8;
    }
    words[words.length] = ((bitLen / maxWord) | 0);
    words[words.length] = bitLen;
    for (j = 0; j < words.length;) {
      var w = words.slice(j, j += 16), old = hash;
      hash = hash.slice(0, 8);
      for (i = 0; i < 64; i++) {
        var w15 = w[i - 15], w2 = w[i - 2], a = hash[0], e = hash[4];
        var t1 = hash[7] + (rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)) + ((e & hash[5]) ^ ((~e) & hash[6])) + k[i] +
          (w[i] = (i < 16) ? w[i] : (w[i - 16] + (rr(w15, 7) ^ rr(w15, 18) ^ (w15 >>> 3)) + w[i - 7] +
            (rr(w2, 17) ^ rr(w2, 19) ^ (w2 >>> 10))) | 0);
        var t2 = (rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)) + ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(t1 + t2) | 0].concat(hash);
        hash[4] = (hash[4] + t1) | 0;
      }
      for (i = 0; i < 8; i++) hash[i] = (hash[i] + old[i]) | 0;
    }
    for (i = 0; i < 8; i++) for (j = 3; j + 1; j--) {
      var b = (hash[i] >> (j * 8)) & 255;
      result += ((b < 16) ? 0 : '') + b.toString(16);
    }
    return result;
  }
  R.sha256 = sha256;
  var hcache = {};
  R.commitHash = function (card, nonce) {
    var k = card + ':' + nonce;
    return hcache[k] || (hcache[k] = sha256(k));
  };

  function beats(x, y) {
    return (x === 'E' && y === 'C') || (x === 'C' && y === 'S') || (x === 'S' && y === 'E');
  }
  R.beats = beats;
  function get(o, k) { return o ? o[k] : undefined; }

  /** 取最新一場的編號（g/{n}/startAt 存在者中最大） */
  R.latestGame = function (room) {
    var g = room && room.g, best = -1;
    if (!g) return -1;
    Object.keys(g).forEach(function (k) {
      var n = Number(k);
      if (g[k] && g[k].startAt && n > best) best = n;
    });
    return best;
  };

  /**
   * 核心：由房間資料算出局面（絕對視角，index 0/1）
   * 回傳 { status, final, chips, log, cur } ；cur 為進行中的局面
   */
  R.reduceGame = function (room, gi, now) {
    var G = room.g[gi];
    var settings = room.meta.settings;
    var think = (settings.think || 0) * 1000;
    var dl = function (start) { return think ? start + think : Infinity; };
    var swap = gi % 2;
    var chips = [settings.chips, settings.chips];
    var log = [];
    var t0 = G.startAt;
    var rounds = G.r || {};
    var cur = null, final = null;

    for (var r = 1; r <= R.ROUNDS; r++) {
      var block = Math.floor((r - 1) / R.SWAP_EVERY);
      var E = ((block + swap) % 2 === 0) ? 0 : 1;
      var F = ((r - 1 + swap) % 2 === 0) ? 0 : 1;
      var RD = rounds[r] || {};
      var hands = [];
      hands[E] = ['E', 'C', 'C', 'C', 'C'];
      hands[1 - E] = ['S', 'C', 'C', 'C', 'C'];
      var st = { round: r, E: E, F: F, bet: 0, trick: 1, tricks: [], table: [null, null], hands: hands,
                 actor: -1, deadline: 0, phase: null, phaseStart: t0 };
      var res = null, end = 0, cursor = t0;

      // ---- 喊注 ----
      var bd = dl(t0), b = get(RD.b, F);
      if (b && R.BETS.indexOf(b.a) >= 0 && b.at <= bd + R.GRACE) {
        st.bet = b.a;
        cursor = Math.max(b.at, t0);
      } else if (now > bd + R.GRACE + R.SETTLE) {
        st.bet = R.BETS[0];
        res = { winner: 1 - F, reason: 'timeout', by: F };
        end = bd + R.GRACE + R.SETTLE;
      } else {
        st.phase = 'bet'; st.actor = F; st.deadline = bd; st.phaseStart = t0;
        cur = st; break;
      }

      // ---- 出牌 ----
      if (!res) {
        for (var t = 1; t <= 5; t++) {
          st.trick = t;
          st.table = [null, null];
          var TK = get(RD.t, t) || {}, C = TK.c || {}, V = TK.v || {};

          if (t === 5) { // 只剩皇帝對奴隸，自動打出
            var a5 = hands[0][0], b5 = hands[1][0];
            hands[0] = []; hands[1] = [];
            st.table = [a5, b5];
            var w5 = beats(a5, b5) ? 0 : (beats(b5, a5) ? 1 : -1);
            st.tricks.push({ cards: [a5, b5], winner: w5 });
            if (now < cursor + R.REVEAL_MS) { st.phase = 'reveal'; cur = st; break; }
            res = { winner: w5, reason: 'normal', by: -1 };
            end = cursor + R.REVEAL_MS;
            break;
          }

          var L = (t % 2 === 1) ? F : 1 - F, S2 = 1 - L;
          // 先出者蓋牌
          var d1 = dl(cursor), c1 = C[L];
          if (!(c1 && c1.at <= d1 + R.GRACE)) {
            if (now > d1 + R.GRACE + R.SETTLE) { res = { winner: S2, reason: 'timeout', by: L }; end = d1 + R.GRACE + R.SETTLE; break; }
            st.phase = 'place'; st.actor = L; st.deadline = d1; st.phaseStart = cursor; cur = st; break;
          }
          st.table[L] = 'X';
          // 後出者蓋牌
          var s2 = Math.max(c1.at, cursor), d2 = dl(s2), c2 = C[S2];
          if (!(c2 && c2.at <= d2 + R.GRACE)) {
            if (now > d2 + R.GRACE + R.SETTLE) { res = { winner: L, reason: 'timeout', by: S2 }; end = d2 + R.GRACE + R.SETTLE; break; }
            st.phase = 'place'; st.actor = S2; st.deadline = d2; st.phaseStart = s2; cur = st; break;
          }
          st.table[S2] = 'X';

          // 公開與驗證
          var rs = Math.max(c2.at, s2), rdl = rs + R.REVEAL_LIMIT;
          var ok = [false, false], bad = [false, false], cards = [null, null], badAt = 0;
          for (var i = 0; i < 2; i++) {
            var vv = V[i];
            if (vv && vv.at <= rdl + R.GRACE) {
              if (R.commitHash(vv.card, vv.n) === C[i].h && hands[i].indexOf(vv.card) >= 0) {
                ok[i] = true; cards[i] = vv.card;
              } else { bad[i] = true; badAt = Math.max(badAt, vv.at); }
            }
          }
          if (bad[0] || bad[1]) {
            var cheater = bad[L] ? L : S2;
            res = { winner: 1 - cheater, reason: 'cheat', by: cheater };
            end = badAt;
            break;
          }
          if (!(ok[0] && ok[1])) {
            if (now > rdl + R.GRACE + R.SETTLE) {
              var miss = !ok[L] ? L : S2;
              res = { winner: 1 - miss, reason: 'timeout', by: miss };
              end = rdl + R.GRACE + R.SETTLE;
              break;
            }
            st.phase = 'revealing'; st.revealOk = ok; cur = st; break;
          }
          var rd = Math.max(V[0].at, V[1].at, rs);
          hands[0].splice(hands[0].indexOf(cards[0]), 1);
          hands[1].splice(hands[1].indexOf(cards[1]), 1);
          st.table = [cards[0], cards[1]];
          var w = beats(cards[0], cards[1]) ? 0 : (beats(cards[1], cards[0]) ? 1 : -1);
          st.tricks.push({ cards: cards.slice(), winner: w });
          if (now < rd + R.REVEAL_MS) { st.phase = 'reveal'; cur = st; break; }
          if (w !== -1) { res = { winner: w, reason: 'normal', by: -1 }; end = rd + R.REVEAL_MS; break; }
          cursor = rd + R.REVEAL_MS;
        }
      }
      if (cur) break;

      // ---- 結算 ----
      var winner = res.winner, loser = 1 - winner;
      var mult = winner === (1 - E) ? 4 : 1;
      var amount = Math.min(st.bet * mult, chips[loser]);
      chips[loser] -= amount; chips[winner] += amount;
      var entry = { round: r, emperorIdx: E, firstIdx: F, bet: st.bet, winner: winner, amount: amount,
                    mult: mult, reason: res.reason, by: res.by };
      log.push(entry);
      var showUntil = end + R.ROUND_END_MS;
      if (now < showUntil) {
        st.phase = 'roundEnd'; st.result = entry; cur = st; break;
      }
      if (chips[0] <= 0 || chips[1] <= 0 || r === R.ROUNDS) {
        final = { winner: chips[0] > chips[1] ? 0 : (chips[1] > chips[0] ? 1 : -1), reason: 'done' };
        st.phase = 'over'; cur = st;
        break;
      }
      t0 = showUntil;
    }

    // 有人離開：立即結束，離開者判負
    var left = G.left || {};
    var leftIdx = -1;
    if (left[0] || left[1]) leftIdx = (left[0] && (!left[1] || left[0] <= left[1])) ? 0 : 1;
    if (leftIdx >= 0) {
      final = { winner: 1 - leftIdx, reason: 'left' };
      if (cur) cur.phase = 'over';
    }
    return { status: final ? 'over' : 'playing', final: final, chips: chips, log: log, cur: cur };
  };

  /** 轉成畫面用的「我的視角」（格式與 Apps Script 版 view_ 相同）*/
  R.view = function (room, now, meUid, secrets) {
    var P = room.p || {};
    var p = [P[0] || null, P[1] || null];
    var me = p[0] && p[0].uid === meUid ? 0 : (p[1] && p[1].uid === meUid ? 1 : -1);
    var opp = 1 - me;
    var pres = room.presence || {};
    var v = {
      code: room.meta.code, mode: 'pvp', settings: room.meta.settings, status: 'waiting', phase: null,
      round: 0, rounds: R.ROUNDS, swapEvery: R.SWAP_EVERY, betOptions: R.BETS, serverNow: now, me: me,
      graceMs: R.GRACE + R.SETTLE,
      players: p.map(function (x, i) { return x ? { name: x.name, chips: room.meta.settings.chips, isAI: false, left: false, online: !!pres[i] } : null; })
    };
    var gi = R.latestGame(room);
    if (!p[1] || gi < 0 || me < 0) return v;
    var G = room.g[gi];
    var out = R.reduceGame(room, gi, now);
    var st = out.cur;
    v.game = gi;
    v.status = out.status;
    v.players.forEach(function (x, i) { if (x) { x.chips = out.chips[i]; x.left = !!(G.left && G.left[i]); } });
    v.ver = now;
    if (!st) return v;
    v.phase = st.phase === 'revealing' ? 'place' : st.phase;
    v.revealing = st.phase === 'revealing';
    v.round = st.round;
    v.myRole = st.E === me ? 'E' : 'S';
    v.iAmFirst = st.F === me;
    v.iLead = ((st.trick % 2 === 1) ? st.F : 1 - st.F) === me;
    v.bet = st.bet;
    v.trick = st.trick;

    // 自己已蓋但尚未公開的牌：用本機保存的秘密顯示，並從手牌扣掉
    var hand = st.hands[me].slice();
    var tMe = st.table[me], tOpp = st.table[opp];
    var key = [room.meta.code, gi, st.round, st.trick, me].join('_');
    var sec = secrets ? secrets(key) : null;
    if (tMe === 'X' && sec) {
      tMe = sec.card;
      var k = hand.indexOf(sec.card);
      if (k >= 0) hand.splice(k, 1);
    }
    v.myHand = hand;
    v.oppCount = st.hands[opp].length - (tOpp === 'X' ? 1 : 0);
    v.table = { me: tMe, opp: tOpp };
    v.tricks = st.tricks.map(function (x) {
      return { me: x.cards[me], opp: x.cards[opp], res: x.winner < 0 ? 0 : (x.winner === me ? 1 : -1) };
    });
    v.myTurn = (st.phase === 'bet' || st.phase === 'place') && st.actor === me;
    v.oppTurn = (st.phase === 'bet' || st.phase === 'place') && st.actor === opp;
    v.deadline = (st.deadline && isFinite(st.deadline)) ? st.deadline : 0;
    v.thinkMs = (room.meta.settings.think || 0) * 1000;
    v.result = st.result ? {
      iWon: st.result.winner === me, amount: st.result.amount, mult: st.result.mult,
      reason: st.result.reason, timeoutByMe: st.result.by === me
    } : null;
    v.log = out.log.map(function (l) {
      return { round: l.round, myRole: l.emperorIdx === me ? 'E' : 'S', iCalled: l.firstIdx === me,
               bet: l.bet, iWon: l.winner === me, amount: l.amount, mult: l.mult,
               reason: l.reason, timeoutByMe: l.by === me };
    });
    v.final = out.final ? {
      result: out.final.winner < 0 ? 'draw' : (out.final.winner === me ? 'win' : 'lose'),
      reason: out.final.reason
    } : null;
    var rm = G.rm || {};
    v.rematch = { me: !!rm[me], opp: !!rm[opp] };
    // 給前端的待辦：需要公開自己的牌
    if (st.phase === 'revealing' && !st.revealOk[me]) {
      v.needReveal = { key: key, path: 'g/' + gi + '/r/' + st.round + '/t/' + st.trick + '/v/' + me };
    }
    v.paths = {
      bet: 'g/' + gi + '/r/' + st.round + '/b/' + me,
      commit: 'g/' + gi + '/r/' + st.round + '/t/' + st.trick + '/c/' + me,
      secretKey: key
    };
    return v;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = R;
  else root.ECardReducer = R;
})(this);
