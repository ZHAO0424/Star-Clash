// 单位动作体检(浏览器里跑,要先开一局让 window.dbg.scene 存在):
//   tools/ 不对外公开:另起一个带 CORS 的静态服务(见 anim-audit-serve.mjs)再 import(import map 里的 three 照样生效)
// 对每个带骨骼动画的模型,用游戏自己的状态机(animateModel / playOnce)按 60fps 走一遍固定剧本:
//   站 → 走 → 站 → 攻击 → 站 → 受击 → 走中攻击 → 1.4 秒间隔连砍 → 受击后出手 → 死亡
// 每帧取全部骨骼的世界坐标(按身高归一),量三件事:
//   pop   —— 某根骨骼这一帧的加速度(二阶差分)远超这只模型平常的水平:看得见的「抽一下」
//   leak  —— 正在混合的动作权重之和 < 1:差的那部分会混进绑定姿势(T 姿),也是抽
//   shift —— 每个阶段身体中心的水平位置相对站立姿势偏了多少:切动作时整个身体横移
import * as THREE from 'three';

const DT = 1 / 60;

export async function audit({ ids = null, verbose = false } = {}) {
  const { unitModel, modelsReady } = await import(location.origin + '/js/assets.js');   // 和游戏共用同一份模块实例(模型缓存)
  const scene = window.dbg?.scene;
  if (!scene) throw new Error('先开一局(需要 window.dbg.scene)');
  const index = await modelsReady;
  const list = ids || Object.keys(index);
  const out = [];
  for (const id of list) {
    const entry = await loadEntry(unitModel, id);
    if (!entry?.gltf?.animations?.length) continue;
    out.push(runOne(scene, id, entry, verbose));
  }
  return out;
}

function loadEntry(unitModel, id) {
  return new Promise(res => {
    const t0 = performance.now();
    const poll = () => {
      const e = unitModel(id);
      if (!e) return res(null);
      if (e.ready) return res(e);
      if (performance.now() - t0 > 20000) return res(null);
      setTimeout(poll, 50);
    };
    poll();
  });
}

function runOne(scene, id, entry, verbose) {
  // 冻结真实时钟:playOnce / busyUntil 用 performance.now,换成剧本时钟
  const realNow = performance.now.bind(performance);
  let clock = 0;
  performance.now = () => clock;
  try {
    const outer = scene.buildModel(entry, 1);
    const m = outer.userData.model;
    if (!m.mixer) return null;
    const bones = [];
    m.root.traverse(o => { if (o.isBone) bones.push(o); });
    const ud = { model: m, vel: 0 };
    const u = { status: { stun: 0 }, id: 1 };
    const atkFit = 1.4 * 0.9;
    // 剧本:[秒, 标签, 每帧动作]
    const script = [];
    const hold = (sec, tag, moving, vel = 0) => script.push({ sec, tag, moving, vel });
    const once = (tag, key, pri, fit) => script.push({ sec: 0, tag, once: [key, pri, fit] });
    hold(1.5, 'idle', false);
    hold(2.0, 'walk', true, 0.8);
    hold(1.0, 'idle2', false);
    once('attack', 'attack', 1, atkFit); hold(2.0, 'after-attack', false);
    once('hurt', 'hurt', 0, 0); hold(1.2, 'after-hurt', false);
    hold(0.6, 'walk2', true, 0.8); once('attack-walking', 'attack', 1, atkFit); hold(1.6, 'after-attack2', true, 0.8);
    // 实战节奏:攻击间隔 1.4 秒连砍(上一下的淡出还没完就开始下一下)、受击后马上出手
    once('atk-a', 'attack', 1, atkFit); hold(1.4, 'chain', false); once('atk-b', 'attack', 1, atkFit); hold(1.4, 'chain', false); once('atk-c', 'attack', 1, atkFit); hold(1.5, 'after-chain', false);
    once('hurt2', 'hurt', 0, 0); hold(0.25, 'hurt-then-attack', false); once('atk-d', 'attack', 1, atkFit); hold(1.5, 'after-hurt-attack', false);
    const frames = [];
    const P = bones.map(() => new THREE.Vector3());
    const inv = new THREE.Matrix4();
    const sample = (tag) => {
      outer.updateMatrixWorld(true);
      inv.copy(outer.matrixWorld).invert();
      const pos = new Float32Array(bones.length * 3);
      let cx = 0, cz = 0;
      bones.forEach((b, i) => {
        P[i].setFromMatrixPosition(b.matrixWorld).applyMatrix4(inv);
        pos[i * 3] = P[i].x; pos[i * 3 + 1] = P[i].y; pos[i * 3 + 2] = P[i].z;
        cx += P[i].x; cz += P[i].z;
      });
      let w = 0;
      for (const a of m.mixer._actions) if (a.isRunning() || a.enabled && a.getEffectiveWeight() > 0 && a._mixer._isActiveAction(a)) w += a.getEffectiveWeight();
      frames.push({ t: clock / 1000, tag, pos, cx: cx / bones.length, cz: cz / bones.length, w });
    };
    for (const step of script) {
      if (step.once) { scene.playOnce(ud, ...step.once); continue; }
      const n = Math.round(step.sec / DT);
      for (let i = 0; i < n; i++) {
        ud.vel = step.vel;
        clock += DT * 1000;
        scene.animateModel(ud, u, step.moving, DT, clock);
        sample(step.tag);
      }
    }
    // 死亡:makeCorpse = playOnce('die', 9) + 每帧推进混合和 mixer;死亡动作占着 busyUntil,animateModel 不会切走,正好借它推进
    if (m.actions.die) {
      scene.playOnce(ud, 'die', 9);
      for (let i = 0; i < 120; i++) { clock += DT * 1000; scene.animateModel(ud, u, false, DT, clock); sample('die'); }
    }
    m.mixer.stopAllAction();
    m.mixer.uncacheRoot(m.root);
    return analyse(id, entry, frames, bones, verbose);
  } finally {
    performance.now = realNow;
  }
}

function analyse(id, entry, frames, bones, verbose) {
  const nb = bones.length;
  // buildModel(entry, 1):模型在 outer 坐标里身高就是 1,直接按 1 归一
  const H = 1;
  // 每帧最大骨骼加速度(二阶差分,身高归一)
  const acc = [0];
  for (let f = 1; f < frames.length - 1; f++) {
    const a = frames[f - 1].pos, b = frames[f].pos, c = frames[f + 1].pos;
    let mx = 0;
    for (let i = 0; i < nb * 3; i += 3) {
      const d = Math.hypot(c[i] - 2 * b[i] + a[i], c[i + 1] - 2 * b[i + 1] + a[i + 1], c[i + 2] - 2 * b[i + 2] + a[i + 2]);
      if (d > mx) mx = d;
    }
    acc.push(mx / H);
  }
  acc.push(0);
  const sorted = [...acc].sort((x, y) => x - y);
  const p90 = sorted[Math.floor(sorted.length * 0.9)];
  const thr = Math.max(0.04, p90 * 4);   // 「抽」= 加速度超过这只模型平常 90 分位的 4 倍(且至少身高的 4%/帧²)
  const pops = [];
  for (let f = 1; f < frames.length - 1; f++) {
    if (acc[f] > thr && acc[f] >= acc[f - 1] && acc[f] >= acc[f + 1]) pops.push({ t: +frames[f].t.toFixed(3), tag: frames[f].tag, prev: frames[f - 1].tag, acc: +acc[f].toFixed(3) });
  }
  const leaks = [];
  for (const fr of frames) if (fr.tag !== 'die' && fr.w < 0.97) leaks.push({ t: +fr.t.toFixed(3), tag: fr.tag, w: +fr.w.toFixed(2) });
  // 各阶段身体中心水平偏移(相对 idle 平均)
  const byTag = {};
  for (const fr of frames) (byTag[fr.tag] ||= []).push(fr);
  const base = byTag.idle;
  const bx = base.reduce((s, f) => s + f.cx, 0) / base.length, bz = base.reduce((s, f) => s + f.cz, 0) / base.length;
  const shift = {};
  for (const [tag, fs] of Object.entries(byTag)) {
    let mx = 0;
    for (const f of fs) mx = Math.max(mx, Math.hypot(f.cx - bx, f.cz - bz));
    shift[tag] = +(mx / H).toFixed(3);
  }
  const r = { id, rig: entry.meta.rig, H: +H.toFixed(3), p90: +p90.toFixed(4), thr: +thr.toFixed(3), pops, leakFrames: leaks.length, leakMin: leaks.length ? Math.min(...leaks.map(l => l.w)) : 1, leakTags: [...new Set(leaks.map(l => l.tag))], leaks: leaks.slice(0, 40), shift };
  if (verbose) r.acc = acc;
  return r;
}
