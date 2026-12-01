// 星核荒原 · 陨星的画面(纯渲染层,只读游戏状态 game.meteor:本地模拟和联机快照一样用;不改任何规则 / 时间 / 数值)
//   预警圈:一张贴地的着色器圆盘 —— 金色外环 + 向圆心收拢的「倒计时环」(砸下那一刻收到圆心)+ 扫过的倒计时弧
//          + 越临近越快的脉动圈面 + 缓慢旋转的警示斜纹;不再每帧重建几何体
//   陨石:程序化低多边形岩块(固定种子扰动的二十面体)+ 发光裂纹(自发光贴图)+ 翻滚;外层光晕;
//          等离子拖尾(加法混合的锥体,沿下落方向,尾部闪烁)+ 沿途掉落的火星与烟(共用 VFX 粒子池,不新增绘制)
//   撞击:白热闪光 + 橙色闪光 + 地面冲击波(画在陨坑贴花里,不另建网格)+ 碎石块(每个坑一个 InstancedMesh)
//          + 一圈向外扩散的尘云 + 火星
//   陨坑:碗形明暗 + 坑沿隆起(原有)+ 放射状发光裂纹,坑心余热在陨坑寿命内慢慢冷却
//   星石:脉动的星晶 + 光晕精灵 + 细光柱 + 地面光圈
// 性能:每个预警 3 次绘制、每个坑 4 次、每块星石 4 次;粒子都走 VFX 的两个大缓冲;每帧不分配对象
import * as THREE from 'three';
import { mulberry32 } from './meteor.js';

const FALL = 1.4;                                        // 最后 1.4 秒陨石从天上砸下来
const FALL_DIR = new THREE.Vector3(0.55, 1, 0.3);        // 陨石来的方向(朝上、偏右后方)
const FALL_N = FALL_DIR.clone().normalize();
const FALL_DIST = 6.5;
const HOT = new THREE.Color(1.0, 0.62, 0.22), RED = new THREE.Color(1.0, 0.3, 0.06), SMOKE = new THREE.Color(0.32, 0.27, 0.25);
const DUST = new THREE.Color(0.62, 0.55, 0.5), WHITE_HOT = new THREE.Color(1.0, 0.9, 0.7);
const TMP = new THREE.Vector3(), TMP_M = new THREE.Matrix4(), TMP_Q = new THREE.Quaternion(), TMP_E = new THREE.Euler(), TMP_S = new THREE.Vector3();

const shared = obj => { obj.traverse(o => { o.userData.sharedGeo = true; o.userData.sharedMat = true; }); return obj; };

// ── 共用资源(第一次用到时建一次)──
let R = null;
function res() {
  if (R) return R;
  const rand = mulberry32(20261201);
  // 岩块:二十面体细分一次,顶点按方向扰动(同一方向的顶点扰动相同,不裂缝)
  const rock = new THREE.IcosahedronGeometry(0.19, 1);
  const pos = rock.attributes.position, bumps = new Map(), v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const key = v.toArray().map(n => n.toFixed(3)).join();
    if (!bumps.has(key)) bumps.set(key, 0.78 + rand() * 0.42);
    v.multiplyScalar(bumps.get(key));
    v.y *= 0.86;
    pos.setXYZ(i, v.x, v.y, v.z);
  }
  rock.computeVertexNormals();
  // 裂纹贴图:深色岩面上的折线裂缝(自发光贴图,白 = 发光)
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, 256, 128);
  g.lineCap = 'round';
  for (let k = 0; k < 16; k++) {
    let x = rand() * 256, y = rand() * 128;
    g.strokeStyle = `rgba(255,${150 + rand() * 90 | 0},${60 + rand() * 60 | 0},1)`;
    g.lineWidth = 1.5 + rand() * 3;
    g.beginPath(); g.moveTo(x, y);
    for (let s = 0; s < 6; s++) { x += (rand() - 0.5) * 50; y += (rand() - 0.5) * 34; g.lineTo(x, y); }
    g.stroke();
  }
  const cracks = new THREE.CanvasTexture(c);
  cracks.colorSpace = THREE.SRGBColorSpace;
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x3a2c28, roughness: 0.9, metalness: 0.05, flatShading: true,
    emissive: 0xffffff, emissiveMap: cracks, emissiveIntensity: 2.2 });
  // 光晕
  const gc = document.createElement('canvas');
  gc.width = gc.height = 64;
  const gg = gc.getContext('2d'), rg = gg.createRadialGradient(32, 32, 0, 32, 32, 32);
  rg.addColorStop(0, 'rgba(255,255,255,1)'); rg.addColorStop(0.3, 'rgba(255,255,255,0.45)'); rg.addColorStop(1, 'rgba(255,255,255,0)');
  gg.fillStyle = rg; gg.fillRect(0, 0, 64, 64);
  const glow = new THREE.CanvasTexture(gc);
  // 拖尾:锥体,底面在陨石处、尖端朝来的方向
  const trail = new THREE.CylinderGeometry(0.02, 0.2, 2.0, 14, 8, true);
  trail.translate(0, 1.0, 0);
  trail.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), FALL_N));
  const time = { value: 0 };
  const trailMat = new THREE.ShaderMaterial({
    uniforms: { uTime: time }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: /* glsl */`varying vec2 vUv; varying vec3 vN; varying vec3 vV;
void main() { vUv = uv; vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalMatrix * normal; vV = -mv.xyz; gl_Position = projectionMatrix * mv; }`,
    fragmentShader: /* glsl */`uniform float uTime; varying vec2 vUv; varying vec3 vN; varying vec3 vV;
float h(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
void main() {
  float t = vUv.y;                                                      // 0 = 陨石处,1 = 尾尖
  float edge = pow(abs(dot(normalize(vN), normalize(vV))), 1.3);        // 侧缘柔和
  float fl = n2(vec2(vUv.x * 10.0, t * 7.0 - uTime * 9.0)) * 0.6 + n2(vec2(vUv.x * 23.0, t * 15.0 - uTime * 17.0)) * 0.4;
  vec3 c = mix(vec3(1.6, 1.4, 1.0), vec3(1.4, 0.45, 0.08), smoothstep(0.0, 0.45, t));
  c = mix(c, vec3(0.5, 0.12, 0.05), smoothstep(0.45, 1.0, t));
  float a = edge * pow(1.0 - t, 1.4) * (0.55 + 0.6 * fl);
  gl_FragColor = vec4(c * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}` });
  // 撞击碎块 / 星石光柱
  const chunk = new THREE.DodecahedronGeometry(1, 0);
  const beam = new THREE.CylinderGeometry(0.035, 0.07, 1.3, 10, 1, true);
  beam.translate(0, 0.65, 0);
  const beamMat = new THREE.ShaderMaterial({
    uniforms: { uTime: time }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    vertexShader: /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`uniform float uTime; varying vec2 vUv;
void main() { float a = (1.0 - vUv.y) * (0.35 + 0.15 * sin(uTime * 5.0)) * (0.6 + 0.4 * sin(vUv.y * 14.0 - uTime * 4.0));
  gl_FragColor = vec4(vec3(0.55, 0.85, 1.0) * a, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}` });
  R = { rock, rockMat, glow, trail, trailMat, time, chunk, beam, beamMat, rand };
  return R;
}

// ── 预警圈 + 陨石 ──
const WARN_FS = /* glsl */`uniform float uK; uniform float uTime; uniform float uR; varying vec2 vP;
void main() {
  float d = length(vP) / uR, ang = atan(vP.y, vP.x);
  if (d > 1.06) discard;
  float rate = mix(16.0, 4.0, uK);                                         // 越临近脉动越快
  float pulse = 0.5 + 0.5 * sin(uTime * rate);
  float outer = smoothstep(0.9, 0.935, d) * (1.0 - smoothstep(0.985, 1.03, d));
  float closing = exp(-pow((d - uK) / 0.03, 2.0)) * step(0.02, uK);       // 倒计时环:从外环收向圆心,收到圆心 = 砸下
  float sweep = fract(0.25 - ang / 6.2831853);                              // 从正上方顺时针
  float arc = step(sweep, uK) * smoothstep(0.80, 0.82, d) * (1.0 - smoothstep(0.86, 0.88, d));
  float stripe = step(0.62, fract((vP.x + vP.y) / uR * 3.2 + uTime * 0.35)) * smoothstep(0.62, 0.7, d) * (1.0 - smoothstep(0.78, 0.8, d));
  float fill = (0.2 + 0.2 * pulse) * (1.0 - smoothstep(0.9, 0.95, d));   // 圈面要在桌面俯视距离一眼看清
  vec3 c = vec3(1.0, 0.42, 0.1) * fill + vec3(1.0, 0.78, 0.3) * (outer + stripe * 0.55) + vec3(1.0, 0.95, 0.75) * (closing * 1.3 + arc * 0.9);
  float a = clamp(fill + outer * 0.95 + closing * 0.9 + arc * 0.9 + stripe * 0.45, 0.0, 1.0);
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function makeMeteorWarn(bs, w, r) {
  const X = res(), group = new THREE.Group(), y = bs.heightAt(w.x, w.z);
  group.position.set(w.x, 0, w.z);
  const u = { uK: { value: 1 }, uTime: X.time, uR: { value: r } };
  const disk = new THREE.Mesh(new THREE.RingGeometry(0.001, r * 1.06, 72, 6), new THREE.ShaderMaterial({
    uniforms: u, transparent: true, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    vertexShader: /* glsl */`varying vec2 vP; void main() { vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: WARN_FS }));
  disk.rotation.x = -Math.PI / 2;
  disk.renderOrder = 7;
  group.add(disk);
  bs.board.add(group);
  bs.drape(disk, w.x, w.z, 0.05);
  // 拖尾 / 陨石 / 光晕挂在一个跟着下落的节点下(rock 字段保持原名:录片模式的陨石第一人称机位读它)
  const rock = new THREE.Mesh(X.rock, X.rockMat);
  rock.castShadow = true;
  const trail = new THREE.Mesh(X.trail, X.trailMat);
  trail.renderOrder = 8;
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: X.glow, color: 0xff8a3a, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  halo.scale.setScalar(0.95);
  halo.renderOrder = 9;
  for (const o of [rock, trail]) shared(o);
  halo.userData.sharedGeo = true;
  rock.visible = trail.visible = halo.visible = false;
  group.add(rock, trail, halo);
  return { group, disk, u, rock, trail, halo, y, spin: X.rand() * 6 };
}

// 每帧:倒计时与下落位置都由 w.left 算出(联机快照同样适用)
export function syncWarn(bs, o, w, warnT, now, dt) {
  o.u.uK.value = Math.max(0, Math.min(1, w.left / warnT));
  const fall = Math.max(0, 1 - w.left / FALL);
  const show = fall > 0;
  o.rock.visible = o.trail.visible = o.halo.visible = show;
  if (!show) return;
  const d = (1 - fall) * FALL_DIST;
  o.rock.position.set(FALL_DIR.x * d, o.y + 0.15 + d, FALL_DIR.z * d);
  o.rock.rotation.set(now * 4.2 + o.spin, now * 2.7, now * 1.3);
  o.trail.position.copy(o.rock.position);
  o.halo.position.copy(o.rock.position);
  o.halo.material.opacity = 0.75 + 0.25 * Math.sin(now * 31 + o.spin);
  // 沿途火星与烟:按时间均匀发射(帧率无关)
  const v = bs.vfx;
  if (!v || dt <= 0) return;
  o.emit = (o.emit ?? 0) + dt;
  const p = TMP.copy(o.rock.position).add(o.group.position);
  while (o.emit > 1 / 70) {
    o.emit -= 1 / 70;
    const r = Math.random;
    v.glow.emit(p.x + (r() - 0.5) * 0.12, p.y + (r() - 0.5) * 0.12, p.z + (r() - 0.5) * 0.12,
      FALL_N.x * 1.2 + (r() - 0.5) * 0.8, FALL_N.y * 0.6 + (r() - 0.5) * 0.6, FALL_N.z * 1.2 + (r() - 0.5) * 0.8,
      r() < 0.6 ? HOT : RED, 0.06 + r() * 0.07, 0.35 + r() * 0.35, { grav: 2.5, drag: 1.2 });
    if (r() < 0.35) v.smoke.emit(p.x, p.y + 0.1, p.z, FALL_N.x * 0.3, 0.25, FALL_N.z * 0.3, SMOKE, 0.18 + r() * 0.1, 0.9 + r() * 0.5, { drag: 1.5, grow: 0.35, alpha: 0.45 });
  }
}

// ── 撞击瞬间(meteor_hit 事件)──
export function meteorHit(bs, ev) {
  const v = bs.vfx, y = bs.heightAt(ev.x, ev.z), r = Math.random;
  v.flash(ev.x, y + 0.35, ev.z, 0xfff2d0, 3.2, 0.22);
  v.flash(ev.x, y + 0.25, ev.z, 0xff8a30, 2.2, 0.5);
  v.ring(ev.x, ev.z, 0.1, ev.r * 1.9, 0xffc060, 0.55, 0.9, 0.06);
  v.debris(ev.x, y + 0.15, ev.z, 0xa89282, 10, 3.0);
  v.sparks(ev.x, y + 0.2, ev.z, 0xffb848, 22, 3.2, 0.11, 0.55);
  for (let i = 0; i < 14; i++) {   // 尘云:一圈向外推开、慢慢升起的尘土
    const a = i / 14 * Math.PI * 2 + r() * 0.3, s = 0.9 + r() * 0.8;
    v.smoke.emit(ev.x + Math.cos(a) * 0.3, y + 0.08, ev.z + Math.sin(a) * 0.3, Math.cos(a) * s, 0.15 + r() * 0.25, Math.sin(a) * s,
      DUST, 0.35 + r() * 0.2, 1.4 + r() * 0.8, { drag: 1.8, grow: 0.7, alpha: 0.55 });
  }
  for (let i = 0; i < 10; i++) v.glow.emit(ev.x, y + 0.3, ev.z, (r() - 0.5) * 1.5, 1.5 + r() * 2, (r() - 0.5) * 1.5, WHITE_HOT, 0.1, 0.8, { grav: 3, drag: 0.6 });
}

// ── 陨坑 ──
const CRATER_FS = /* glsl */`uniform float uK; uniform float uHot; uniform float uR; uniform float uAge; varying vec3 vP;
float h1(float a) { return fract(sin(a * 91.7) * 43758.5); }
void main() {
  float d = length(vP.xz), r = d / uR; vec2 dir = vP.xz / max(d, 1e-4);
  float ang = atan(dir.y, dir.x);
  // 冲击波:撞击后 0.6 秒内从坑心推到 3 倍半径
  float rs = 0.35 + uAge * 4.6, sw = 0.08 + uAge * 0.35;
  float shock = exp(-pow((r - rs) / sw, 2.0)) * max(0.0, 1.0 - uAge / 0.6);
  float s = r < 0.8 ? 2.6 * pow(r / 0.8, 1.5) : 0.0;
  vec3 n = normalize(vec3(-dir.x * s, 1.0, -dir.y * s));
  vec3 L = normalize(vec3(-0.45, 1.0, -0.35));
  float shade = clamp(dot(n, L), 0.0, 1.0) / 0.88;
  float rimShadow = smoothstep(0.45, 0.78, r) * (1.0 - smoothstep(0.78, 0.86, r)) * max(0.0, dot(dir, normalize(L.xz)));
  vec3 c = vec3(0.4, 0.33, 0.33) * (0.4 + 0.95 * shade) * (1.0 - 0.4 * rimShadow);
  // 放射状裂纹 + 坑心余热:随陨坑寿命冷却(白热 → 橙 → 暗红 → 熄灭)
  float wv = fract(ang / 6.2831853 * 9.0 + 0.12 * sin(r * 13.0 + ang * 3.0) + h1(floor(ang * 1.43)) * 0.2);
  float crack = (1.0 - smoothstep(0.0, 0.07, abs(wv - 0.5))) * (1.0 - smoothstep(0.55, 1.15, r)) * smoothstep(0.08, 0.2, r);
  float core = 1.0 - smoothstep(0.0, 0.42, r);
  vec3 heat = mix(vec3(0.7, 0.08, 0.02), mix(vec3(1.0, 0.45, 0.1), vec3(1.0, 0.85, 0.55), smoothstep(0.6, 1.0, uHot)), smoothstep(0.0, 0.5, uHot));
  float glow = max(core * 0.95, crack) * uHot;
  c = mix(c, heat * (1.0 + 1.5 * uHot), clamp(glow, 0.0, 1.0));
  float ray = smoothstep(0.55, 1.0, h1(floor(ang * 9.0))) * (1.0 - smoothstep(1.0, 1.4, r));
  c = mix(c, vec3(0.72, 0.64, 0.6), r > 0.9 ? ray * 0.7 : 0.0);
  float a = (r < 0.9 ? 0.92 : r < 1.4 ? ray * 0.75 * (1.0 - smoothstep(1.2, 1.4, r)) : 0.0) * uK;
  c = mix(c, vec3(1.0, 0.86, 0.6) * 1.6, clamp(shock, 0.0, 1.0) * (1.0 - a * 0.5));
  a = max(a, shock * 0.85);
  if (a < 0.003) discard;
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function makeCrater(bs, c, R) {
  const X = res(), group = new THREE.Group(), y0 = bs.heightAt(c.x, c.z);
  group.position.set(c.x, 0, c.z);
  const u = { uK: { value: 0 }, uHot: { value: 1 }, uTime: { value: 0 }, uR: { value: R }, uAge: { value: 0 } };
  const decal = new THREE.Mesh(new THREE.RingGeometry(0.001, R * 3.3, 64, 14), new THREE.ShaderMaterial({
    uniforms: u, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    vertexShader: /* glsl */`varying vec3 vP; void main() { vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: CRATER_FS }));
  decal.rotation.x = -Math.PI / 2;
  decal.renderOrder = 3;
  group.add(decal);
  bs.board.add(group);
  bs.drape(decal, c.x, c.z, 0.014);
  // 坑沿:径向隆起(内壁陡、外坡缓)+ 按角度起伏的碎石感,最高 0.12
  const lipGeo = new THREE.RingGeometry(R * 0.7, R * 1.15, 56, 5);
  lipGeo.rotateX(-Math.PI / 2);
  const pos = lipGeo.attributes.position, lipY = [], lipBump = [];
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), d = Math.hypot(x, z), t = Math.max(0, Math.min(1, (d - R * 0.7) / (R * 0.45))), a = Math.atan2(z, x);
    lipY.push(bs.heightAt(c.x + x, c.z + z) + 0.006);
    lipBump.push(Math.sin(Math.PI * Math.pow(t, 0.7)) * 0.12 * (0.55 + 0.45 * Math.abs(Math.sin(a * 7 + 1.3) * Math.cos(a * 3))));
    pos.setY(i, lipY[i]);
  }
  const lip = new THREE.Mesh(lipGeo, new THREE.MeshStandardMaterial({ color: 0xb59f98, roughness: 0.95, flatShading: true }));
  lip.receiveShadow = true;
  group.add(lip);
  // 尘土:沿螺旋流向坑心的小颗粒(着色器里动,不占 CPU)
  const N = 36, dp = [], seed = [];
  for (let i = 0; i < N; i++) { const a = i / N * Math.PI * 2; dp.push(Math.cos(a), y0, Math.sin(a)); seed.push((i * 0.6180339) % 1); }
  const dg = new THREE.BufferGeometry();
  dg.setAttribute('position', new THREE.Float32BufferAttribute(dp, 3));
  dg.setAttribute('aSeed', new THREE.Float32BufferAttribute(seed, 1));
  const dust = new THREE.Points(dg, new THREE.ShaderMaterial({
    uniforms: { ...u, uScale: { value: 420 } }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`attribute float aSeed; uniform float uTime; uniform float uR; uniform float uK; uniform float uScale; varying float vA;
void main() {
  float t = fract(uTime * (0.35 + aSeed * 0.2) + aSeed * 5.0);
  float a = atan(position.z, position.x) + t * 0.9, rad = uR * (1.25 - 1.1 * t);
  vec3 p = vec3(cos(a) * rad, position.y + 0.04 + 0.1 * sin(t * 3.1416) * (0.4 + aSeed), sin(a) * rad);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = (0.05 + 0.03 * aSeed) * uScale / -mv.z;
  vA = sin(t * 3.1416) * uK;
}`,
    fragmentShader: /* glsl */`varying float vA;
void main() { float d = length(gl_PointCoord - 0.5); if (d > 0.5) discard; gl_FragColor = vec4(vec3(1.0, 0.82, 0.58) * vA * 0.55 * (1.0 - d * 2.0), 1.0); }`,
  }));
  dust.frustumCulled = false;
  group.add(dust);
  // 碎石块:一次性抛出,落地后留在坑边,随陨坑淡出。轨迹按解析式算(确定性、零分配)
  const n = 9, chunkMat = new THREE.MeshStandardMaterial({ color: 0x5a504a, roughness: 0.95, flatShading: true, emissive: 0xff5a14, emissiveIntensity: 0.15 });
  const chunks = new THREE.InstancedMesh(X.chunk, chunkMat, n);
  chunks.userData.sharedGeo = true;
  chunks.castShadow = true;
  chunks.frustumCulled = false;
  const cs = [];
  for (let i = 0; i < n; i++) {
    const a = i / n * Math.PI * 2 + X.rand() * 0.5, sp = 1.1 + X.rand() * 1.4, vy = 1.6 + X.rand() * 1.8, size = 0.045 + X.rand() * 0.045;
    const tLand = 2 * vy / 9.0;
    const lx = Math.cos(a) * sp * tLand, lz = Math.sin(a) * sp * tLand;
    cs.push({ vx: Math.cos(a) * sp, vz: Math.sin(a) * sp, vy, size, tLand, ly: bs.heightAt(c.x + lx, c.z + lz) - y0 + size * 0.4, rx: X.rand() * 6, ry: X.rand() * 6 });
  }
  for (let i = 0; i < n; i++) chunks.setMatrixAt(i, TMP_M.makeScale(0, 0, 0));
  group.add(chunks);
  return { group, lip, lipY, lipBump, u, k: -1, chunks, cs, chunkMat, y0, settled: false };
}

export function syncCrater(o, c, cfg, now) {
  const age = cfg.craterLife - c.left, k = Math.min(1, age / 0.25) * Math.min(1, c.left / 1.5);
  o.u.uK.value = k;
  o.u.uAge.value = age;
  o.u.uHot.value = Math.max(0, 1 - age / (cfg.craterLife * 0.8)) ** 1.4;
  o.u.uTime.value = now;
  if (Math.abs(o.k - k) > 0.004) {
    o.k = k;
    const pos = o.lip.geometry.attributes.position;
    for (let i = 0; i < pos.count; i++) pos.setY(i, o.lipY[i] + o.lipBump[i] * k);
    pos.needsUpdate = true;
    o.lip.geometry.computeVertexNormals();
  }
  o.chunkMat.emissiveIntensity = 0.15 * o.u.uHot.value;   // 碎块边上一点余热,别抢坑心
  const fade = Math.min(1, c.left / 1.5);
  if (o.settled && fade >= 1) return;
  let moving = false;
  o.cs.forEach((s, i) => {
    const t = Math.min(age, s.tLand);
    if (age < s.tLand) moving = true;
    const y = age < s.tLand ? o.y0 + 0.15 + s.vy * t - 4.5 * t * t : o.y0 + s.ly;
    TMP.set(s.vx * t, y, s.vz * t);
    TMP_Q.setFromEuler(TMP_E.set(s.rx + t * 9, s.ry + t * 7, 0));
    TMP_S.setScalar(s.size * fade * (age < 0.02 ? 0 : 1));
    o.chunks.setMatrixAt(i, TMP_M.compose(TMP, TMP_Q, TMP_S));
  });
  o.chunks.instanceMatrix.needsUpdate = true;
  o.settled = !moving;
}

// ── 星石 ──
export function makeShard(bs, s) {
  const X = res(), group = new THREE.Group(), y = bs.heightAt(s.x, s.z);
  group.position.set(s.x, 0, s.z);
  // 星晶:半透明的切面外壳(环境反射让每个面亮度不同)+ 里面一颗脉动的光核,光从切面里透出来
  const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.13), new THREE.MeshStandardMaterial({ color: 0x8fd0ff, emissive: 0x2a80d8, emissiveIntensity: 0.6,
    roughness: 0.06, metalness: 0.35, flatShading: true, transparent: true, opacity: 0.8, depthWrite: false, envMap: bs.getModelEnv(), envMapIntensity: 1.8 }));
  gem.scale.y = 1.6;
  gem.renderOrder = 8;
  const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.075, 0), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.75, 0.95, 1.0).multiplyScalar(2.2), transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  core.renderOrder = 9;
  gem.add(core);
  const halo = new THREE.Mesh(new THREE.CircleGeometry(0.32, 32), new THREE.MeshBasicMaterial({ color: 0x8fd8ff, transparent: true, opacity: 0.4, blending: THREE.AdditiveBlending, depthWrite: false }));
  halo.rotation.x = -Math.PI / 2;
  halo.position.y = y + 0.04;
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: X.glow, color: 0x7fd0ff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  glow.userData.sharedGeo = true;
  glow.renderOrder = 9;
  const beam = shared(new THREE.Mesh(X.beam, X.beamMat));
  beam.position.y = y + 0.05;
  beam.renderOrder = 8;
  group.add(gem, halo, glow, beam);
  bs.board.add(group);
  return { group, gem, halo, glow, beam, y };
}

export function syncShard(o, s, now) {
  const fade = Math.min(1, s.left / 2), p = Math.sin(now * 5 + s.id);
  o.gem.position.y = o.y + 0.3 + Math.sin(now * 2.4 + s.id) * 0.05;
  o.gem.rotation.y = now * 1.6;
  o.gem.material.emissiveIntensity = 0.5 + 0.4 * p;
  const beat = Math.max(0, Math.sin(now * 5 + s.id)) ** 3;   // 心跳:脉冲尖、回落慢
  o.gem.children[0].scale.setScalar(0.85 + 0.35 * beat);
  o.gem.children[0].material.opacity = 0.55 + 0.45 * beat;
  o.halo.material.opacity = (0.35 + 0.2 * p) * fade;
  o.gem.scale.setScalar(0.6 + 0.4 * fade);
  o.gem.scale.y *= 1.6;
  o.glow.position.copy(o.gem.position);
  o.glow.scale.setScalar((0.75 + 0.15 * p) * fade);
  o.glow.material.opacity = (0.55 + 0.25 * p) * fade;
  o.beam.scale.set(fade, fade, fade);
}

// 时间推进:拖尾 / 光柱的闪烁共用一个时间
export function tickMeteorFx(now) { if (R) R.time.value = now; }
