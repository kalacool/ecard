/**
 * 皇帝牌 E-Card — 3D 牌桌（Three.js）
 * 只負責「畫」：牌桌、蓋下的牌、翻牌動畫、鏡頭。規則與連線完全不碰。
 * 對外：window.Table3D.update({opp, me, win}) / setLevel(lv, mine) / setEnabled(bool)
 * 載入失敗或不支援 WebGL → 不啟用，畫面維持原本的 2D 牌桌。
 */
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.min.js';

const CARD_W = 0.62, CARD_D = 0.88, CARD_T = 0.014;
const SLOT_OPP = new THREE.Vector3(0, 0, -0.78);
const SLOT_ME = new THREE.Vector3(0, 0, 0.84);
const INFO = {
  E: { k: '皇', n: '皇帝', ic: '👑', ink: '#9a6c0c', rim: '#e0b648' },
  C: { k: '民', n: '市民', ic: '👤', ink: '#2a3b55', rim: '#b08a3a' },
  S: { k: '奴', n: '奴隸', ic: '⛓', ink: '#8d1f26', rim: '#c8323a' }
};

// ---------- 貼圖（全部用 canvas 畫，不需要圖檔） ----------
function canvasTex(w, h, draw, renderer) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  return t;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
function faceTex(card, renderer) {
  const i = INFO[card];
  return canvasTex(256, 364, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h);
    gr.addColorStop(0, '#f8f1df'); gr.addColorStop(1, '#e0d3b1');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    g.lineWidth = 10; g.strokeStyle = i.rim; roundRect(g, 8, 8, w - 16, h - 16, 18); g.stroke();
    g.lineWidth = 2; g.strokeStyle = 'rgba(176,138,58,.6)'; roundRect(g, 22, 22, w - 44, h - 44, 12); g.stroke();
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '64px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
    g.fillText(i.ic, w / 2, 88);
    g.fillStyle = i.ink;
    g.font = '900 128px "Noto Serif TC","PingFang TC","Songti TC",serif';
    g.fillText(i.k, w / 2, 196);
    g.fillStyle = '#555';
    g.font = '600 34px "Noto Sans TC","PingFang TC",sans-serif';
    g.fillText(i.n, w / 2, 296);
  }, renderer);
}
function backTex(renderer) {
  return canvasTex(256, 364, (g, w, h) => {
    g.fillStyle = '#5a1418'; g.fillRect(0, 0, w, h);
    g.save(); g.translate(w / 2, h / 2); g.rotate(Math.PI / 4);
    g.fillStyle = '#6e1a1f';
    for (let x = -h; x < h; x += 24) g.fillRect(x, -h, 12, 2 * h);
    g.restore();
    g.lineWidth = 10; g.strokeStyle = '#b08a3a'; roundRect(g, 8, 8, w - 16, h - 16, 18); g.stroke();
    g.fillStyle = 'rgba(212,167,58,.75)'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '96px serif'; g.fillText('✦', w / 2, h / 2 + 4);
  }, renderer);
}
function feltTex(renderer) {
  return canvasTex(1024, 1024, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 40, w / 2, h / 2, w * 0.62);
    gr.addColorStop(0, '#16553b'); gr.addColorStop(0.7, '#0c3524'); gr.addColorStop(1, '#061a12');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
    const img = g.getImageData(0, 0, w, h), d = img.data;   // 絨布雜訊
    for (let p = 0; p < d.length; p += 4) { const n = (Math.random() - 0.5) * 14; d[p] += n; d[p + 1] += n; d[p + 2] += n; }
    g.putImageData(img, 0, 0);
  }, renderer);
}
function shadowTex(renderer) {
  return canvasTex(128, 128, (g, w, h) => {
    const gr = g.createRadialGradient(w / 2, h / 2, 6, w / 2, h / 2, w / 2);
    gr.addColorStop(0, 'rgba(0,0,0,.55)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gr; g.fillRect(0, 0, w, h);
  }, renderer);
}

// ---------- 主體 ----------
function createTable(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'low-power' });
  const mobile = /iPhone|iPad|Android/i.test(navigator.userAgent);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, mobile ? 2 : 1.75));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;border-radius:inherit';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#061a12');
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 30);
  const camBase = new THREE.Vector3(0, 4.3, 1.45);
  const lookAt = new THREE.Vector3(0, 0, 0.06);

  scene.add(new THREE.HemisphereLight('#fff6e0', '#0b2a1d', 1.1));
  const key = new THREE.DirectionalLight('#fff1d6', 1.6);
  key.position.set(1.2, 4, 2.2);
  scene.add(key);

  // 桌面
  const felt = new THREE.Mesh(new THREE.PlaneGeometry(7, 7),
    new THREE.MeshStandardMaterial({ map: feltTex(renderer), roughness: 1, metalness: 0 }));
  felt.rotation.x = -Math.PI / 2;
  scene.add(felt);

  // 牌位虛線框
  const slotOutline = (pos) => {
    const w = CARD_W + 0.08, d = CARD_D + 0.08;
    const pts = [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2], [-w / 2, -d / 2]]
      .map(([x, z]) => new THREE.Vector3(pos.x + x, 0.002, pos.z + z));
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineDashedMaterial({ color: '#ffffff', transparent: true, opacity: 0.16, dashSize: 0.05, gapSize: 0.04 }));
    line.computeLineDistances();
    scene.add(line);
  };
  slotOutline(SLOT_OPP); slotOutline(SLOT_ME);

  // 共用材質
  const texBack = backTex(renderer), texShadow = shadowTex(renderer);
  const faceTexCache = {};
  const getFace = (c) => faceTexCache[c] || (faceTexCache[c] = faceTex(c, renderer));
  const edgeMat = new THREE.MeshStandardMaterial({ color: '#d8c79a', roughness: 0.7 });
  const cardGeo = new THREE.BoxGeometry(CARD_W, CARD_T, CARD_D);
  const ringGeo = new THREE.PlaneGeometry(CARD_W + 0.16, CARD_D + 0.16);

  // 一張牌 = group（陰影 + 光暈 + 牌本體），翻面靠 body.rotation.z
  function makeCard(card) {
    const topMat = new THREE.MeshStandardMaterial({ map: card ? getFace(card) : texBack, roughness: 0.55 });
    const botMat = new THREE.MeshStandardMaterial({ map: texBack, roughness: 0.55 });
    const body = new THREE.Mesh(cardGeo, [edgeMat, edgeMat, topMat, botMat, edgeMat, edgeMat]);
    const shadow = new THREE.Mesh(new THREE.PlaneGeometry(CARD_W * 1.5, CARD_D * 1.4),
      new THREE.MeshBasicMaterial({ map: texShadow, transparent: true, depthWrite: false }));
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.001;
    const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: '#9fe0a0', transparent: true, opacity: 0, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.0015;
    const lift = new THREE.Group();
    lift.add(body);
    const g = new THREE.Group();
    g.add(shadow); g.add(ring); g.add(lift);
    return { g, lift, body, topMat, botMat, shadow, ring, card };
  }

  // 補間動畫
  const tweens = [];
  const ease = (t) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  function tween(ms, fn, done) { tweens.push({ t0: performance.now(), ms, fn, done }); }

  const slots = { opp: { val: null, c: null, pos: SLOT_OPP }, me: { val: null, c: null, pos: SLOT_ME } };

  function removeCard(s) {
    const c = s.c; s.c = null;
    if (!c) return;
    const y0 = c.g.position.y;
    tween(220, (t) => { c.g.position.y = y0 + 0.25 * t; c.g.scale.setScalar(1 - 0.3 * t); c.topMat.opacity = 1 - t; },
      () => scene.remove(c.g));
    c.topMat.transparent = c.botMat.transparent = true;
  }

  function setSlot(name, val) {
    const s = slots[name];
    if (s.val === val) return;
    const prev = s.val;
    s.val = val;
    if (!val) { removeCard(s); return; }
    const faceUpWanted = val !== 'X';

    // 牌背 → 翻開
    if (prev === 'X' && faceUpWanted && s.c) {
      const c = s.c;
      c.topMat.map = getFace(val); c.topMat.needsUpdate = true;   // 底面朝上時，翻到正面看到的是 topMat
      c.body.rotation.z = Math.PI;
      tween(560, (t) => {
        const e = ease(t);
        c.body.rotation.z = Math.PI * (1 - e);
        c.lift.position.y = Math.sin(Math.PI * t) * 0.32;
        c.shadow.material.opacity = 1 - 0.5 * Math.sin(Math.PI * t);
      });
      shake(0.012, 220);
      return;
    }
    // 新放上一張
    if (s.c) removeCard(s);
    const c = makeCard(faceUpWanted ? val : null);
    s.c = c;
    c.g.position.copy(s.pos);
    if (!faceUpWanted) c.body.rotation.z = 0;     // 牌背：topMat 就是牌背貼圖
    const fromZ = name === 'opp' ? -0.9 : 0.9;
    c.g.position.z = s.pos.z + fromZ;
    c.lift.position.y = 0.55;
    c.body.rotation.y = name === 'opp' ? 0.35 : -0.35;
    scene.add(c.g);
    tween(340, (t) => {
      const e = ease(t);
      c.g.position.z = s.pos.z + fromZ * (1 - e);
      c.lift.position.y = 0.55 * (1 - e);
      c.body.rotation.y = (name === 'opp' ? 0.35 : -0.35) * (1 - e);
    }, () => shake(0.006, 120));
  }

  function setWin(win) {
    const glow = (s, on, good) => {
      if (!s.c) return;
      s.c.ring.material.color.set(good ? '#9fe0a0' : '#ff6a6a');
      s.c.ring.material.opacity = on ? 0.55 : 0;
      s.c.topMat.color.set(on && !good ? '#8a8a8a' : '#ffffff');
    };
    if (win === 1) { glow(slots.me, true, true); glow(slots.opp, true, false); }
    else if (win === -1) { glow(slots.opp, true, true); glow(slots.me, true, false); }
    else { glow(slots.me, false, true); glow(slots.opp, false, true); }
  }

  // 鏡頭：呼吸感＋緊張時晃動
  let shakeAmp = 0, shakeUntil = 0, level = 0, mine = false;
  function shake(amp, ms) { shakeAmp = Math.max(shakeAmp, amp); shakeUntil = Math.max(shakeUntil, performance.now() + ms); }

  function resize() {
    const r = container.getBoundingClientRect();
    if (!r.width || !r.height) return;
    renderer.setSize(r.width, r.height, false);
    camera.aspect = r.width / r.height;
    // 依比例調整距離，讓兩個牌位都在畫面內
    const fit = Math.max(1, 0.9 / camera.aspect);
    camera.position.copy(camBase).multiplyScalar(fit);
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(container);
  resize();

  let enabled = true, raf = 0;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    for (let i = tweens.length - 1; i >= 0; i--) {
      const tw = tweens[i], t = Math.min(1, (now - tw.t0) / tw.ms);
      tw.fn(t);
      if (t >= 1) { tweens.splice(i, 1); if (tw.done) tw.done(); }
    }
    const fit = Math.max(1, 0.9 / camera.aspect);
    camera.position.copy(camBase).multiplyScalar(fit);
    camera.position.x += Math.sin(now / 2400) * 0.025;
    camera.position.y += Math.sin(now / 3100) * 0.02;
    let amp = now < shakeUntil ? shakeAmp : 0;
    if (mine && level >= 2) amp = Math.max(amp, level === 3 ? 0.014 : 0.005);
    if (amp) { camera.position.x += (Math.random() - 0.5) * amp; camera.position.y += (Math.random() - 0.5) * amp; }
    else shakeAmp = 0;
    camera.lookAt(lookAt);
    renderer.render(scene, camera);
  }
  raf = requestAnimationFrame(frame);

  return {
    update(st) {
      st = st || {};
      setSlot('opp', st.opp || null);
      setSlot('me', st.me || null);
      setWin(st.win == null ? 0 : st.win);
    },
    setLevel(lv, m) { level = lv; mine = !!m; },
    setEnabled(on) {
      enabled = on;
      renderer.domElement.style.display = on ? '' : 'none';
      if (on && !raf) raf = requestAnimationFrame(frame);
      if (!on && raf) { cancelAnimationFrame(raf); raf = 0; }
    },
    get enabled() { return enabled; }
  };
}

// ---------- 啟用 ----------
(function boot() {
  const felt = document.querySelector('.felt');
  const host = document.getElementById('table3d');
  if (!felt || !host) return;
  try {
    const t = document.createElement('canvas');
    if (!(t.getContext('webgl2') || t.getContext('webgl'))) return;
    const table = createTable(host);
    const on = localStorage.getItem('ecard_3d') !== 'off';
    window.Table3D = {
      update: (st) => table.update(st),
      setLevel: (lv, m) => table.setLevel(lv, m),
      setEnabled(v) {
        table.setEnabled(v);
        felt.classList.toggle('has3d', v);
        try { localStorage.setItem('ecard_3d', v ? 'on' : 'off'); } catch (e) {}
        window.dispatchEvent(new Event('table3d-change'));
      },
      get enabled() { return table.enabled; }
    };
    window.Table3D.setEnabled(on);
    table.update(window.__t3state || {});
  } catch (e) {
    console.warn('[3D] disabled:', e);
  }
})();
