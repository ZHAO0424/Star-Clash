// 美术资源加载 — 读取 assets/manifest.json(由 tools/process_art.py 生成),预加载立绘/图标
// 缺失的资源返回 null,调用方回退到程序化几何体 / 纯文字卡面
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { mapForScene, stretchFieldZ, unstretchFieldZ, FIELD_STRETCH } from './map.js';
import { shapeTerrain } from './obstacle-kit.js';
import { groundUniforms, GROUND_GLSL } from './ground-look.js';
import { drawXRIcon, XR_VECTOR_ICONS } from './xr-icons.js';

export const XR_GUIDE = [
  { id: 'pinch', url: 'assets/ui/guide/pinch.webp' },
  { id: 'release', url: 'assets/ui/guide/release.webp' },
  { id: 'recenter', url: 'assets/ui/guide/recenter.webp' },
];

const manifest = { units: [], spells: [], emblems: [], structures: [], ui: [], scenes: {} };
const textures = new Map();   // unit id / struct_<faction>_<kind> → THREE.Texture
const images = new Map();     // key → HTMLImageElement(卡面 canvas 绘制用)

// 召唤物没有单独立绘时借用同系卡牌的图
const FALLBACK = { swarm_larva: 'swarm_brood' };

// 单张图最多等 15s:网络卡住时按缺失处理(调用方回退到几何体 / 纯文字),不让一张图卡住整个首屏
const IMAGE_TIMEOUT_MS = 15000;
function loadImage(url) {
  return new Promise(resolve => {
    const img = new Image();
    const timer = setTimeout(() => { img.onload = img.onerror = null; resolve(null); }, IMAGE_TIMEOUT_MS);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}

const guideRequests = new Map();
export function loadXRGuideArt(step) {
  if (!guideRequests.has(step.id)) {
    guideRequests.set(step.id, loadImage(step.url).then(img => {
      if (img) images.set('ui:guide-' + step.id, img);
    }));
  }
  return guideRequests.get(step.id);
}

const XR_CONTROLS = {
  center: 'xr/xr-recenter.png',
  size: 'xr/xr-board-size.png',
  sound: 'xr/xr-sound.png',
  leave: 'xr/xr-exit.png',
  back: 'card-back.webp',
};
let xrControlArtRequest;

export function loadXRControlArt() {
  // 暂停 / 继续 / 设置还没有位图,先用 canvas 矢量图标顶上
  for (const name of XR_VECTOR_ICONS) {
    if (!images.has('ui:xr-control-' + name)) images.set('ui:xr-control-' + name, drawXRIcon(name));
  }
  xrControlArtRequest ??= Promise.all(Object.entries(XR_CONTROLS).map(async ([action, path]) => {
    const img = await loadImage('assets/ui/' + path);
    if (img) images.set('ui:xr-control-' + action, img);
  }));
  return xrControlArtRequest;
}

// ── 战场场景(js/scenes.js):地形由 tools/build_terrain.py 用 Blender 生成,贴图 / 装饰物 / 背景由图像 AI 交付 ──
// loadScene(id) → { id, scene(地形模型), hm(高度图), spots(装饰物位置), propTextures, sky, concept, textured } ;失败返回 null(平面战场)
const sceneCache = new Map();
const texLoader = new THREE.TextureLoader();
const loadTex = url => new Promise(res => texLoader.load(url, t => { t.colorSpace = THREE.SRGBColorSpace; res(t); }, undefined, () => res(null)));

export function sceneArt(id) {
  const have = new Set(manifest.scenes?.[id] ?? []);
  const url = k => (have.has(k) ? `assets/scenes/${id}/${k}.webp` : null);
  return { concept: url('concept'), sky: url('sky'), ground: url('ground'), cliff: url('cliff'), hazard: url('hazard'),
    props: ['prop1', 'prop2', 'prop3'].map(url).filter(Boolean) };
}

// 战场地形 GLB 用 Draco 压缩(tools 见 docs/load-speed-plan.md,约 2MB → 200KB),解码器放在本站 vendor
const terrainLoader = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath('vendor/three/addons/libs/draco/gltf/'));

// 战场加载最多等 SCENE_TIMEOUT_MS:网络太慢 / 请求卡住时先用平面战场开局,不让玩家卡在「加载战场」
const SCENE_TIMEOUT_MS = 25000;
export function loadScene(id) {
  if (!sceneCache.has(id)) {
    const p = buildScene(id);
    sceneCache.set(id, p);
    p.then(r => { if (!r) sceneCache.delete(id); });   // 失败的不缓存,下一局再试
  }
  const timeout = new Promise(res => setTimeout(() => res(null), SCENE_TIMEOUT_MS));
  return Promise.race([sceneCache.get(id), timeout]);
}

// 场地拉长(map.js FIELD_STRETCH):地形是按原 6.8 半长烘焙的。所有网格顶点在世界坐标里按 stretchFieldZ 拉伸
//   (战场内等比放大、战场外到黄线那圈压缩,更外面不动),高度图按反映射重采样成覆盖新范围的同步长网格。
//   结果写进缓存里的共享对象,只做一次
function stretchTerrain(root, hm, spots) {
  if (FIELD_STRETCH.to === FIELD_STRETCH.from) return;
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3(), inv = new THREE.Matrix4();
  root.traverse(o => {
    if (!o.isMesh) return;
    const pos = o.geometry.attributes.position;
    inv.copy(o.matrixWorld).invert();
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
      v.z = stretchFieldZ(v.z);
      v.applyMatrix4(inv);
      pos.setXYZ(i, v.x, v.y, v.z);
    }
    pos.needsUpdate = true;
    o.geometry.computeVertexNormals();
    o.geometry.computeBoundingBox();
    o.geometry.computeBoundingSphere();
  });
  // 高度图:旧网格双线性采样(越界取边缘值)
  const old = { ...hm, data: hm.data.slice() };
  const sample = (x, z) => {
    const fx = Math.max(0, Math.min(old.nx - 1.001, (x - old.x0) / old.step)), fz = Math.max(0, Math.min(old.nz - 1.001, (z - old.z0) / old.step));
    const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j, d = old.data, n = old.nx;
    return (d[j * n + i] * (1 - tx) + d[j * n + i + 1] * tx) * (1 - tz) + (d[(j + 1) * n + i] * (1 - tx) + d[(j + 1) * n + i + 1] * tx) * tz;
  };
  const zMax = stretchFieldZ(old.z0 + (old.nz - 1) * old.step), z0 = stretchFieldZ(old.z0);
  hm.z0 = z0;
  hm.nz = Math.round((zMax - z0) / hm.step) + 1;
  hm.data = new Float32Array(hm.nx * hm.nz);
  for (let j = 0; j < hm.nz; j++) for (let i = 0; i < hm.nx; i++) {
    hm.data[j * hm.nx + i] = sample(hm.x0 + i * hm.step, unstretchFieldZ(z0 + j * hm.step));
  }
  for (const s of spots ?? []) s[1] = stretchFieldZ(s[1]);
}

async function buildScene(id) {
  try {
    const base = `assets/terrain/${id}/`;
    const res = await fetch(base + 'heightmap.json', { cache: 'no-cache' });
    if (!res.ok) return null;
    const hm = await res.json();
    const spots = await fetch(base + 'props.json').then(r => (r.ok ? r.json() : { spots: [] })).then(j => j.spots).catch(() => []);
    const art = sceneArt(id);
    const [gltf, ground, cliff, hazard, ...propTextures] = await Promise.all([
      terrainLoader.loadAsync(base + 'battlefield.glb'),
      art.ground && loadTex(art.ground), art.cliff && loadTex(art.cliff), art.hazard && loadTex(art.hazard),
      ...art.props.map(loadTex),
    ]);
    const textured = !!(ground && cliff);
    const map = mapForScene(id);
    stretchTerrain(gltf.scene, hm, spots);    // 场地拉长:地形 GLB / 高度图 / 立绘落点按 stretchFieldZ 纵向拉伸(所有场景)
    shapeTerrain(id, gltf.scene, hm, map);   // 有程序化套件的场景:玩法区压平、外圈压到台地下面(obstacle-kit.js)
    const { SCENES } = await import('./scenes.js');
    const cfg = SCENES.find(s => s.id === id);
    gltf.scene.traverse(o => {
      if (!o.isMesh) return;
      o.material = o.material.clone();   // GLTF 里岛和岩石共用同一个材质对象:各自复制一份,否则后设置的会覆盖先设置的
      const isRock = o.name.startsWith('Rocks');
      if (o.material.emissive && o.material.emissive.getHex() !== 0) {   // 晶簇:压住发光强度(太亮会发白),颜色用场景配色
        const c = new THREE.Color().setRGB(...cfg.palette.crystal);
        o.material.color.copy(c);
        o.material.emissive.copy(c).multiplyScalar(0.8);
        o.material.emissiveIntensity = 0.75;
        return;
      }
      if (isRock) o.material.flatShading = true;
      if (textured) applyTerrainTextures(o.material, { ground, cliff, hazard: hazard || ground, isRock, cfg, map });
      else o.material.vertexColors = !!o.geometry.attributes.color;
    });
    return { id, scene: gltf.scene, hm, spots, propKit: cfg.propKit, propTextures: propTextures.filter(Boolean), sky: art.sky, concept: art.concept, textured };
  } catch (e) {
    console.warn(`场景 ${id} 加载失败,使用平面战场`, e);
    return null;
  }
}

// 贴图模式的地形着色:平地用地面贴图、陡坡和岩石用岩壁贴图(三向投影,陡坡不拉伸)、裂隙用裂隙贴图并发光;
// 乘上 Blender 烘焙的环境光遮蔽(存在 UV 的 u 里)。贴图坐标直接用战场坐标,每 2.5 格重复一次
function applyTerrainTextures(mat, { ground, cliff, hazard, isRock, cfg, map }) {
  const gU = groundUniforms(cfg.id, ground);   // 地面主题着色(ground-look.js)
  for (const t of [ground, cliff, hazard]) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4; }
  // 着色器里固定 2 个裂隙槽位;熔岩锻炉没有裂隙(熔岩河是单独的网格),空槽放到很远处
  const rifts = [0, 1].map(i => map.rifts[i] ? new THREE.Vector3(map.rifts[i].x, map.rifts[i].z, map.rifts[i].r) : new THREE.Vector3(999, 999, 0.01));
  mat.vertexColors = false;
  mat.color.set(0xffffff);
  mat.onBeforeCompile = sh => {
    mat.userData.shader = sh;   // 调试用:可在控制台查看 / 修改 uniform
    sh.uniforms.tGround = { value: ground };
    sh.uniforms.tCliff = { value: cliff };
    sh.uniforms.tHazard = { value: hazard };
    sh.uniforms.uRock = { value: isRock ? 1 : 0 };
    sh.uniforms.uRifts = { value: rifts };
    sh.uniforms.uGlow = { value: new THREE.Color().setRGB(...cfg.palette.hazardCore).multiplyScalar(0.09) };
    sh.uniforms.uField = { value: new THREE.Vector2(map.W, map.HALF) };
    Object.assign(sh.uniforms, gU);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTPos; varying vec3 vTNrm; varying float vTAO;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTPos = position; vTNrm = normal; vTAO = uv.x;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
uniform sampler2D tGround; uniform sampler2D tCliff; uniform sampler2D tHazard;
uniform float uRock; uniform vec3 uRifts[2]; uniform vec3 uGlow; uniform vec2 uField;
varying vec3 vTPos; varying vec3 vTNrm; varying float vTAO;
float tHazardW; vec3 tHzGlow;
${GROUND_GLSL}`)
      .replace('#include <map_fragment>', `
vec3 tN = normalize(vTNrm);
vec3 tw = pow(abs(tN), vec3(4.0)); tw /= (tw.x + tw.y + tw.z);
const float S = 0.3;
vec3 tCl = texture2D(tCliff, vTPos.zy * S).rgb * tw.x + texture2D(tCliff, vTPos.xz * S).rgb * tw.y + texture2D(tCliff, vTPos.xy * S).rgb * tw.z;
vec3 tGr = texture2D(tGround, vTPos.xz * S).rgb;
if (uRock < 0.5) tGr = groundLook(tGr, vTPos.xz, vTAO, uField);
float cliffW = max(uRock, 1.0 - smoothstep(0.62, 0.84, tN.y));
// 战场外沿的矮墙(离战场边 0~0.42):固定用岩壁贴图,和地面区分开
vec2 tOut = max(abs(vTPos.xz) - uField, 0.0);
float tDo = length(tOut);
float curbW = (1.0 - uRock) * smoothstep(0.0, 0.03, tDo) * (1.0 - smoothstep(0.36, 0.44, tDo));
cliffW = max(cliffW, curbW);
tHazardW = 0.0;
float tRim = 0.0;
for (int i = 0; i < 2; i++) {
  float d = distance(vTPos.xz, uRifts[i].xy);
  tHazardW = max(tHazardW, 1.0 - smoothstep(uRifts[i].z * 0.72, uRifts[i].z + 0.1, d));
  tRim = max(tRim, exp(-pow((d - uRifts[i].z * 0.86) / (uRifts[i].z * 0.12), 2.0)));   // 池边一圈加深,有凹陷感
}
tHazardW *= (1.0 - uRock);
tRim *= (1.0 - uRock);
vec3 tHz = texture2D(tHazard, vTPos.xz * S * 0.8).rgb;
tHzGlow = tHz;   // 裂隙按贴图本身的颜色自发光(熔岩是橙色、冰缝是青色),不会被冲白
vec3 tCol = mix(mix(tGr, tCl, cliffW), tHz, tHazardW) * (1.0 - 0.45 * tRim);
diffuseColor.rgb *= tCol * (0.5 + 0.5 * vTAO);`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += (tHzGlow * 0.45 + uGlow) * tHazardW;\nif (uRock < 0.5) totalEmissiveRadiance += groundMarks(vTPos.xz, uField) * (1.0 - tHazardW);');
  };
  mat.customProgramCacheKey = () => 'terrainTex2' + (isRock ? 'R' : 'G');
  mat.needsUpdate = true;
}
// 预加载分两段:menuJobs(界面图 + 徽章,菜单要用,几百 KB)到位就能进菜单;
// 立绘(单位 / 建筑 / 法术)在后台继续,全部完成才 resolve ready(开局、卡组、图鉴等它)
let resolveMenu;
export const menuReady = new Promise(r => { resolveMenu = r; });
export const ready = (async () => {
  try {
    const res = await fetch('assets/manifest.json', { cache: 'no-cache' });
    if (res.ok) Object.assign(manifest, await res.json());
  } catch { /* 没有清单 = 没有美术资源 */ }
  const menuJobs = [
    loadImage('assets/ui/materials/mana-crystal.webp').then(img => {
      if (img) images.set('ui:mana-crystal', img);
    }),
  ];
  const jobs = [];
  for (const id of manifest.units) {
    jobs.push(loadImage(`assets/units/${id}.webp`).then(img => {
      if (!img) return;
      images.set('unit:' + id, img);
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      textures.set(id, tex);
    }));
  }
  for (const id of manifest.structures) {
    jobs.push(loadImage(`assets/structures/${id}.webp`).then(img => {
      if (!img) return;
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      textures.set(id, tex);
    }));
  }
  for (const id of manifest.ui) {
    menuJobs.push(loadImage(`assets/ui/${id}.webp`).then(img => img && images.set('ui:' + id, img)));
  }
  for (const id of manifest.spells) {
    jobs.push(loadImage(`assets/spells/${id}.webp`).then(img => img && images.set('spell:' + id, img)));
  }
  for (const id of manifest.emblems) {
    menuJobs.push(loadImage(`assets/emblems/${id}.webp`).then(img => img && images.set('emblem:' + id.replace('emblem_', ''), img)));
  }
  // 首屏进度:网络慢时(如国内访问 github.io)让玩家看到在加载、加载到哪了
  const all = [...menuJobs, ...jobs];
  let done = 0;
  const report = () => globalThis.dispatchEvent?.(new CustomEvent('bg-assets-progress', { detail: { done, total: all.length } }));
  all.forEach(j => j.finally(() => { done++; report(); }));
  report();
  Promise.all(menuJobs).then(resolveMenu);
  await Promise.all(all);
  return { units: textures.size, spells: manifest.spells.length, emblems: manifest.emblems.length };
})();

const resolve = id => (textures.has(id) ? id : FALLBACK[id] && textures.has(FALLBACK[id]) ? FALLBACK[id] : null);

// 单位/建筑立绘贴图(公告板精灵用)
export function unitTexture(id) {
  const key = resolve(id);
  return key ? textures.get(key) : null;
}

// 卡面插图:{ url, img, glow }——glow=true 表示黑底发光图(需要加法/滤色混合去黑)
export function cardArt(card) {
  if (card.type === 'spell') {
    const img = images.get('spell:' + card.id);
    return img ? { url: img.src, img, glow: true } : null;
  }
  const key = resolve(card.id);
  const img = key && images.get('unit:' + key);
  return img ? { url: img.src, img, glow: false } : null;
}

export function emblem(faction) {
  const img = images.get('emblem:' + faction);
  return img ? { url: img.src, img, glow: true } : null;
}

// 塔 / 核心立绘(kind = outpost | pylon | base),没有返回 null(回退到几何体)
export function structTexture(faction, kind) {
  return textures.get(`struct_${faction}_${kind}`) ?? null;
}

// 界面图:up_<id> / ui_<name> / end_<result> / bg_menu;没有返回 null
export function uiArt(id) {
  const img = images.get('ui:' + id);
  return img ? { url: img.src, img, glow: false } : null;   // 处理脚本已把黑底转成透明
}

// ── 3D 单位模型(tools/gen-models.mjs 用 Tripo 生成,清单在 assets/models/models.json)──
// models.json: { "<cardId>": { file, clips: [...], rig, yaw } } ;yaw = 模型正面相对 +Z 的偏转(弧度)
// 懒加载:第一次请求时开始下载,下载完之前调用方先用立绘精灵,完成后再换成模型
const modelIndex = (async () => {
  try {
    const res = await fetch('assets/models/models.json', { cache: 'no-cache' });
    return res.ok ? await res.json() : {};
  } catch { return {}; }
})();
let modelMeta = {};
modelIndex.then(m => { modelMeta = m || {}; });
const modelCache = new Map();   // id → { ready, failed, gltf, meta }
const gltfLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);   // 单位 / 塔模型用 meshopt 压缩(动画关键帧也压),配合 gzip 传输

// 返回 null(这张卡没有模型)或 { ready, gltf, meta };ready=false 表示还在下载
export function unitModel(id) {
  const meta = modelMeta[id];
  if (!meta) return null;
  let e = modelCache.get(id);
  if (!e) {
    e = { ready: false, failed: false, gltf: null, meta };
    modelCache.set(id, e);
    // 角色和它的武器(assets/models/weapons/)都下载完才算就绪;武器缺失不影响角色
    const load = url => new Promise((res, rej) => gltfLoader.load(url, res, undefined, rej));
    Promise.all([
      load(`assets/models/${meta.file || id + '.glb'}`),
      ...(meta.weapons || []).map(w => (w.fx ? null : weaponScene(w.id))),   // fx 道具(如能量球)由代码生成,不下载
    ]).then(([g, ...ws]) => {
      // muteTracks(models.json,正则):去掉这些骨骼的动画轨道,骨骼停在绑定姿势。用于自动绑骨把非人形模型的部件
      // 绑到了人形手指 / 预设步态的骨骼上、动画一放就扭(虫群战斗虫的爪须挂在手指骨上;孵化母虫的六足预设只甩右前腿,
      // 它的触须杆绑在 Head_0、顶上的球却绑在左前腿 1_Left_Limb_0 上 —— 头一转触须就被拧)
      if (meta.muteTracks) { const re = new RegExp(meta.muteTracks); for (const c of g.animations) c.tracks = c.tracks.filter(t => !re.test(t.name)); }
      // reskin(models.json):{ above, from, to } —— 模型最高处 above 比例以上、主骨骼名匹配 from 的顶点,整体改绑到骨骼 to。
      // 自动绑骨把虫群战斗虫的两根触须分别绑到了右前臂和左手上(手臂一动,一根伸直、一根折到脸前),改绑到 Head 跟头走
      if (meta.reskin) reskin(g.scene, meta.reskin);
      e.gltf = g;
      e.weapons = (meta.weapons || []).map((spec, i) => ({ spec, scene: ws[i] })).filter(w => w.scene || w.spec.fx);
      e.ready = true;
    }).catch(err => { e.failed = true; console.warn('模型加载失败', id, err); });
  }
  return e.failed ? null : e;
}
export const modelsReady = modelIndex;

const weaponCache = new Map();   // 武器 id → Promise<scene | null>(同一把武器多个单位共用)
export function weaponScene(id) {
  if (!weaponCache.has(id)) {
    weaponCache.set(id, new Promise(res => gltfLoader.load(`assets/models/weapons/${id}.glb`, g => res(g.scene), undefined,
      () => { console.warn('武器加载失败', id); res(null); })));
  }
  return weaponCache.get(id);
}

// ── 塔 / 核心的 3D 模型(tools/gen-model-image.mjs 由立绘生成,清单 assets/models/structures/index.json)──
// structModel(势力, kind) → null(没有模型)或 { ready, scene };下载完之前调用方先用立绘,完成后再替换
let structIndex = [];
fetch('assets/models/structures/index.json', { cache: 'no-cache' }).then(r => (r.ok ? r.json() : [])).then(v => { structIndex = Array.isArray(v) ? v : []; }).catch(() => {});
const structCache = new Map();
export function structModel(faction, kind) {
  const id = `struct_${faction}_${kind}`;
  if (!structIndex.includes(id)) return null;
  let e = structCache.get(id);
  if (!e) {
    e = { ready: false, failed: false, scene: null };
    structCache.set(id, e);
    gltfLoader.load(`assets/models/structures/${id}.glb`, g => { e.scene = g.scene; e.ready = true; }, undefined,
      () => { e.failed = true; console.warn('建筑模型加载失败', id); });
  }
  return e.failed ? null : e;
}

function reskin(scene, { above = 0, radius = 0.35, from, to = 'Head', base = null }) {
  // 在绑定姿势里算:「上」= 髋骨 → 头骨;选比头骨还高(above 为额外余量,按髋到头的距离计)、主骨骼匹配 from 的顶点
  const re = new RegExp(from);
  scene.traverse(o => {
    if (!o.isSkinnedMesh) return;
    const sk = o.skeleton, bones = sk.bones, ti = bones.findIndex(b => b.name === to), hi = bones.findIndex(b => b.name === base || (!base && /^(Hips?|Pelvis)$/.test(b.name)));
    if (ti < 0 || hi < 0) return;
    const bindPos = k => new THREE.Vector3().setFromMatrixPosition(sk.boneInverses[k].clone().invert());   // 骨骼在绑定空间的位置
    const head = bindPos(ti), hips = bindPos(hi), up = head.clone().sub(hips);
    const len = up.length(); up.normalize();
    const thr = head.dot(up) + above * len;
    const P = o.geometry.attributes.position, SI = o.geometry.attributes.skinIndex, SW = o.geometry.attributes.skinWeight, v = new THREE.Vector3();
    let n = 0;
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(o.bindMatrix);
      if (v.dot(up) < thr) continue;
      if (v.clone().sub(head).projectOnPlane(up).length() > radius * len) continue;   // 只要头顶附近(举起的镰刀臂也比头高,离中轴远)
      let hit = false;   // 只要沾了一点 from 骨骼的权重就整体改绑(混合权重里剩一点前臂,触须照样被拽弯)
      for (let k = 0; k < 4; k++) if (SW.getComponent(i, k) > 0.01 && re.test(bones[SI.getComponent(i, k)].name)) hit = true;
      if (!hit) continue;
      SI.setXYZW(i, ti, 0, 0, 0); SW.setXYZW(i, 1, 0, 0, 0); n++;
    }
    SI.needsUpdate = SW.needsUpdate = true;
    o.userData.reskinned = n;
  });
}
