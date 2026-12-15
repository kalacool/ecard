/**
 * 連線對戰：Firebase Realtime Database 介接
 * 對外提供與 Apps Script 版相同的介面：createRoom / joinRoom / getState / act
 */
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { initializeAuth, browserSessionPersistence, signInAnonymously, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getDatabase, ref, get, set, update, onValue, onDisconnect, serverTimestamp, remove }
  from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';

const R = window.ECardReducer;
const cfg = window.FIREBASE_CONFIG;
let db, uid = null, offset = 0;
let room = null, roomCode = null, unsubRoom = null, unsubConn = null, myIdx = -1;
const pending = {};      // 避免重複寫入
let startingNext = -1;

const secretGet = k => { try { return JSON.parse(localStorage.getItem('ecs_' + k)); } catch (e) { return null; } };
const secretSet = (k, v) => { try { localStorage.setItem('ecs_' + k, JSON.stringify(v)); } catch (e) {} };
const now = () => Date.now() + offset;

const ready = (async () => {
  if (!cfg || !cfg.apiKey) throw new Error('尚未設定 Firebase（firebase-config.js）');
  const app = initializeApp(cfg);
  // 身分只存在這個分頁：同一台電腦開兩個分頁也能互打；重新整理仍是同一人
  const auth = initializeAuth(app, { persistence: browserSessionPersistence });
  db = getDatabase(app);
  onValue(ref(db, '.info/serverTimeOffset'), s => { offset = s.val() || 0; });
  await new Promise((res, rej) => {
    const stop = onAuthStateChanged(auth, user => { if (user) { uid = user.uid; stop(); res(); } });
    signInAnonymously(auth).catch(rej);
  });
})();
ready.catch(e => console.warn('[online]', e));

function nice(e) {
  const m = (e && (e.code || e.message)) || String(e);
  if (/PERMISSION_DENIED|permission/i.test(m)) return new Error('寫入被拒絕（可能已超時或不是你的回合）');
  return e instanceof Error ? e : new Error(m);
}
function genCode() {
  const cs = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const a = new Uint32Array(5); crypto.getRandomValues(a);
  for (let i = 0; i < 5; i++) s += cs[a[i] % cs.length];
  return s;
}
function nonce() {
  const a = new Uint8Array(16); crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function cleanName(n, def) {
  const s = String(n || '').replace(/[<>&"'.#$\[\]\/]/g, '').trim().slice(0, 12);
  return s || def;
}

async function subscribe(code) {
  if (roomCode === code && unsubRoom) return;
  close();
  roomCode = code;
  await new Promise(res => {
    let first = true;
    unsubRoom = onValue(ref(db, 'rooms/' + code), s => {
      room = s.val();
      if (first) { first = false; res(); }
    });
  });
}
function presence(idx) {
  myIdx = idx;
  const pr = ref(db, `rooms/${roomCode}/presence/${idx}`);
  unsubConn = onValue(ref(db, '.info/connected'), s => {
    if (s.val() === true) onDisconnect(pr).remove().then(() => set(pr, true)).catch(() => {});
  });
}
function close() {
  if (unsubRoom) { unsubRoom(); unsubRoom = null; }
  if (unsubConn) { unsubConn(); unsubConn = null; }
  if (roomCode && myIdx >= 0 && db) remove(ref(db, `rooms/${roomCode}/presence/${myIdx}`)).catch(() => {});
  room = null; roomCode = null; myIdx = -1;
}

function view() {
  if (!room || !room.meta) throw new Error('房間不存在或已過期');
  const v = R.view(room, now(), uid, secretGet);
  sideEffects(v);
  return v;
}

/** 自動處理：公開自己的牌、雙方同意再來一場時開新局 */
function sideEffects(v) {
  if (v.needReveal && !pending[v.needReveal.path]) {
    const s = secretGet(v.needReveal.key);
    if (s) {
      pending[v.needReveal.path] = true;
      set(ref(db, `rooms/${roomCode}/${v.needReveal.path}`), { card: s.card, n: s.n, at: serverTimestamp() })
        .catch(e => console.warn('[reveal]', e));
    }
  }
  if (v.status === 'over' && v.rematch && v.rematch.me && v.rematch.opp && startingNext !== v.game + 1) {
    startingNext = v.game + 1;
    set(ref(db, `rooms/${roomCode}/g/${v.game + 1}/startAt`), serverTimestamp()).catch(() => {}); // 對方先寫成功也沒關係
  }
}

async function createRoom(opts) {
  await ready;
  const settings = {
    chips: R.CHIPS.includes(Number(opts.chips)) ? Number(opts.chips) : 1000,
    think: R.THINKS.includes(Number(opts.think)) ? Number(opts.think) : 30
  };
  for (let tries = 0; tries < 6; tries++) {
    const code = genCode();
    try {
      await update(ref(db, 'rooms/' + code), {
        meta: { code, host: uid, settings, createdAt: serverTimestamp() },
        'p/0': { uid, name: cleanName(opts.name, '玩家A') }
      });
    } catch (e) { continue; } // 房號撞到，換一個
    await subscribe(code);
    presence(0);
    return { code, token: uid, state: view() };
  }
  throw new Error('建立房間失敗，請再試一次');
}

async function joinRoom(code, name) {
  await ready;
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const snap = await get(ref(db, 'rooms/' + code));
  const r = snap.val();
  if (!r || !r.meta) throw new Error('找不到房間 ' + code);
  const p = r.p || {};
  for (const i of [0, 1]) {
    if (p[i] && p[i].uid === uid) { await subscribe(code); presence(i); return { code, token: uid, state: view() }; }
  }
  if (p[1]) throw new Error('房間已滿');
  try {
    await update(ref(db, 'rooms/' + code), {
      'p/1': { uid, name: cleanName(name, '玩家B') },
      'g/0/startAt': serverTimestamp()
    });
  } catch (e) { throw new Error('加入失敗（房間可能剛被別人加入）'); }
  await subscribe(code);
  presence(1);
  return { code, token: uid, state: view() };
}

async function getState(code) {
  if (code !== roomCode) throw new Error('房間不存在或已過期');
  return view();
}

async function act(code, token, a) {
  if (code !== roomCode) throw new Error('房間不存在或已過期');
  let v = view();
  const base = `rooms/${roomCode}/`;
  try {
    if (a.type === 'bet') {
      if (!(v.myTurn && v.phase === 'bet')) { v.error = '現在不是你喊注'; return v; }
      if (!R.BETS.includes(Number(a.amount))) { v.error = '賭注不合法'; return v; }
      if (pending[v.paths.bet]) return v;
      pending[v.paths.bet] = true;
      await set(ref(db, base + v.paths.bet), { a: Number(a.amount), at: serverTimestamp() });
    } else if (a.type === 'place') {
      if (!(v.myTurn && v.phase === 'place' && !v.revealing)) { v.error = '現在不是你出牌'; return v; }
      if (!v.myHand.includes(a.card)) { v.error = '你沒有這張牌'; return v; }
      if (pending[v.paths.commit]) return v;
      pending[v.paths.commit] = true;
      const n = nonce();
      secretSet(v.paths.secretKey, { card: a.card, n });
      await set(ref(db, base + v.paths.commit), { h: R.commitHash(a.card, n), at: serverTimestamp() });
    } else if (a.type === 'rematch') {
      if (v.status !== 'over') return v;
      const opp = v.players[1 - v.me];
      if (!opp || opp.left) { v.error = '對手已離開'; return v; }
      await set(ref(db, `${base}g/${v.game}/rm/${v.me}`), true);
    } else if (a.type === 'leave') {
      if (v.status === 'playing' && v.me >= 0) {
        await set(ref(db, `${base}g/${v.game}/left/${v.me}`), serverTimestamp()).catch(() => {});
      }
      close();
      return v;
    }
  } catch (e) {
    v = view();
    v.error = nice(e).message;
    return v;
  }
  return view();
}

window.OnlineBackend = { ready, createRoom, joinRoom, getState, act, close };
window.dispatchEvent(new Event('online-ready'));
