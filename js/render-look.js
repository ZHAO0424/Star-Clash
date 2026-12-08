// 画面基调 — 色调映射、灯光组、贴地圆影、实时阴影开关(第一轮画面提升)
//   · 只管"怎么照亮 / 怎么出图",不碰玩法;scene.js 在构造时调用 setupLook()、每帧调用 look.update()
//   · 眼镜是光学透视的:黑 = 透明。不要靠压暗营造气氛,暗部用冷色补光托住,曝光略高于常规
//   · 实时阴影只在桌面开(一盏主光、1024 阴影贴图、只投单位和建筑);XR 下关掉,只留圆影
import * as THREE from 'three';

export const LOOK = {
  exposure: 1.0,        // 桌面曝光(ACES 会压暗中间调,略抬)
  exposureXR: 1.12,      // XR 曝光:光学透视下暗部会被吃掉,再抬一点
  envIntensity: 0.6,     // 所有 Tripo 模型 / 配景统一的环境反射强度(2026-12-07 由 0.85 降:室内环境光把模型洗成灰白、明暗变平)
  modelEnvIntensity: 0.25, // 单位 / 塔再低一档(2026-12-08,用户反馈"模型缺少体积感"):四面八方的环境光会把背光面也照亮
  // 模型质感(2026-12-08):Tripo 模型只有一张 512² 底色图,没有法线 / AO,粗糙度 0.9 → 光一照就是一块平色。
  //   用底色图自身的明暗当凹凸(画出来的缝和面板线会接光)、粗糙度降一点出高光、底色图做一次对比度 + 饱和度
  model: { bump: 4, roughness: 0.5, contrast: 1.5, saturation: 1.05 },   // 三档对比后选的最强档(1.18 档几乎看不出差别);饱和度再高虫族会发荧光(全局调色已经 ×1.2)
  propEnvIntensity: 0.5, // 外圈配景略低,不和单位抢(原 0.7)
  shadowMapSize: 1024,
  // 调色(2026-12-07,用户反馈"画面很差、和游戏风格不搭"):ACES 会把颜色洗淡,战场和高饱和的背景立绘不是一个调子。
  //   在色调映射里接一段饱和度 + 以中灰为支点的对比度,只作用于 3D 场景(背景立绘是 CSS 背景、UI 是 DOM,都不受影响)
  saturation: 1.2,     // 1.3 时熔岩锻炉的红地和熔岩河分不太开
  contrast: 1.08,
  // 灯光强度:桌面少一点平铺的天光、主光更强更暖、轮廓光更亮 → 明暗和阴影更分明;
  //   XR 保持原来的配比(光学透视里暗 = 透明,不能靠压暗天光做对比)
  lights: {
    desktop: { hemi: 0.32, key: 3.3, keyColor: 0xffd29a, fill: 0.35, rim: 1.4 },
    xr: { hemi: 0.8, key: 2.0, keyColor: 0xffdcb4, fill: 0.45, rim: 1.1 },
  },
};

// CustomToneMapping = ACES → 饱和度 → 对比度(全局改一次着色器片段,所有走色调映射的材质都生效)
THREE.ShaderChunk.tonemapping_pars_fragment = THREE.ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',
  `vec3 CustomToneMapping( vec3 color ) {
	vec3 c = ACESFilmicToneMapping( color );
	float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
	c = max( mix( vec3( l ), c, ${LOOK.saturation.toFixed(3)} ), 0.0 );
	return clamp( 0.18 * pow( c / 0.18, vec3( ${LOOK.contrast.toFixed(3)} ) ), 0.0, 1.0 );
}`);

// 渲染器:sRGB 输出 + ACES 色调映射 + 软阴影(阴影贴图常开,XR 里靠 key.castShadow=false 跳过阴影 pass)
function setupRenderer(renderer) {
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.CustomToneMapping;   // ACES + 调色,见上
  renderer.toneMappingExposure = LOOK.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
}

// 灯光组:天光(半球)+ 暖主光(投影)+ 冷补光 + 背后轮廓光
//   主光从玩家左前上方照下,影子落向右后方;轮廓光从敌方一侧打过来,把单位从地面上"抠"出来
function buildLights(scene) {
  const hemi = new THREE.HemisphereLight(0xc4d4ff, 0x5a4a40, 0.8);
  const key = new THREE.DirectionalLight(0xffdcb4, 2.0);
  key.position.set(-7, 8.5, 5);   // 2026-12-08 由 (-5.5, 11, 6.5) 压低:影子更长、模型侧面明暗更分明
  key.castShadow = true;
  const s = key.shadow;
  s.mapSize.set(LOOK.shadowMapSize, LOOK.shadowMapSize);
  // 正交阴影相机只罩住棋盘(含金框):±7.6 × ±9.9,斜射光再放宽一点
  Object.assign(s.camera, { left: -9.5, right: 9.5, top: 11.5, bottom: -11.5, near: 2, far: 30 });
  s.camera.updateProjectionMatrix();
  s.bias = -0.0006;
  s.normalBias = 0.025;
  s.radius = 3;
  const fill = new THREE.DirectionalLight(0x8fb0ff, 0.45);
  fill.position.set(7, 5, 4);
  const rim = new THREE.DirectionalLight(0xd8e6ff, 1.1);
  rim.position.set(2, 6, -10);
  scene.add(hemi, key, key.target, fill, rim);
  return { hemi, key, fill, rim };
}

// ── 贴地圆影:径向渐变贴图 + 共用材质,所有单位 / 建筑脚下都有(XR 也开,很便宜)──
let blobTex = null;
const blobMats = new Map();
const blobGeo = new THREE.CircleGeometry(1, 24).rotateX(-Math.PI / 2);
function blobTexture() {
  if (blobTex) return blobTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(0,0,0,1)');
  grad.addColorStop(0.45, 'rgba(0,0,0,0.75)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  blobTex = new THREE.CanvasTexture(c);
  return blobTex;
}
// 圆影网格:radius = 半径,opacity = 中心浓度。几何体 / 材质共用(drop 时不能释放 → userData.shared)
export function blobShadow(radius, opacity = 0.5) {
  const key = Math.round(opacity * 20);
  if (!blobMats.has(key)) {
    blobMats.set(key, new THREE.MeshBasicMaterial({
      map: blobTexture(), color: 0x000000, transparent: true, opacity: key / 20, depthWrite: false,
      toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }));
  }
  const m = new THREE.Mesh(blobGeo, blobMats.get(key));
  m.scale.setScalar(radius);
  m.position.y = 0.015;
  m.renderOrder = 1;
  m.userData.sharedGeo = true;
  m.userData.sharedMat = true;
  m.name = 'blobShadow';
  return m;
}

// 模型投影:单位 / 建筑的网格投实时阴影(只在桌面主光 castShadow 时生效)
export function castShadows(root) {
  root.traverse(o => { if (o.isMesh) o.castShadow = true; });
}
// 地形 / 台面接收阴影
export function receiveShadows(root) {
  root.traverse(o => { if (o.isMesh) o.receiveShadow = true; });
}

// 把模型材质的环境反射统一到一个强度
export function applyEnv(material, envMap, intensity = LOOK.envIntensity) {
  if (!material?.isMeshStandardMaterial) return;
  material.envMap = envMap;
  material.envMapIntensity = intensity;
}

// 单位 / 塔模型的质感:凹凸取自底色图 + 降粗糙度 + 底色对比度 / 饱和度(只改片元里的底色,受击发光 / 淡出照常)
//   材质要先克隆再调(每个单位有自己的材质);同一材质重复调用无副作用
export function applyModelLook(material, envMap) {
  if (!material?.isMeshStandardMaterial || material.userData.modelLook) return;
  material.userData.modelLook = true;
  const M = LOOK.model;
  if (envMap) applyEnv(material, envMap, LOOK.modelEnvIntensity);
  if (material.map) { material.bumpMap = material.map; material.bumpScale = M.bump; }
  material.roughness = Math.min(material.roughness, M.roughness);
  material.onBeforeCompile = sh => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
	{
		float l = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
		vec3 c = max( mix( vec3( l ), diffuseColor.rgb, ${M.saturation.toFixed(3)} ), 1e-4 );
		diffuseColor.rgb = min( 0.18 * pow( c / 0.18, vec3( ${M.contrast.toFixed(3)} ) ), 1.0 );
	}`);
  };
  material.customProgramCacheKey = () => 'modelLook1';
  material.needsUpdate = true;
}

// 入口:返回 { lights, update(xrPresenting) }
export function setupLook(renderer, scene) {
  setupRenderer(renderer);
  const lights = buildLights(scene);
  let wasXR = null;
  return {
    lights,
    // 每帧调用:XR 中关实时阴影、抬曝光;只在切换时改状态(切换会触发一次着色器重编译)
    update(xr) {
      if (xr === wasXR) return;
      wasXR = xr;
      lights.key.castShadow = !xr;
      renderer.toneMappingExposure = xr ? LOOK.exposureXR : LOOK.exposure;
      const L = LOOK.lights[xr ? 'xr' : 'desktop'];
      lights.hemi.intensity = L.hemi;
      lights.key.intensity = L.key;
      lights.key.color.set(L.keyColor);
      lights.fill.intensity = L.fill;
      lights.rim.intensity = L.rim;
    },
  };
}
