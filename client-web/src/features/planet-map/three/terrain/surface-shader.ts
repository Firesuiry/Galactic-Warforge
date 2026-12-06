/**
 * 地表片元着色器（AAA 地表 + 四档编译期 GPU 性能优化）：
 *
 * 分工：
 * - `terrain.ts` 负责每格属性图集（颜色 / 属性 / 海岸 / 热度）、预烘焙噪声图、
 *   `SW_TERRAIN_QUALITY` 编译宏（0=low, 1=balanced, 2=high, 3=ultra）与 uniform 绑定；
 * - 本文件只写着色逻辑：
 *   1. 全档位消除冗余：先查局部补片命中即 `break`（未命中才回退 overview）、
 *      已知/未知早退、SDF 边界带剪枝、按权重短路陆地多层采样与熔岩焦边；
 *   2. 256×256 预烘焙可平铺 3D 噪声纹理（`swNoiseTex`）替代 32-hash 3D FBM，
 *      大幅降低 ALU 与寄存器溢出；
 *   3. 四档编译期画质分层：低配单轴单层+轻量解析波纹、中配 0.15 阈值无缝三平面+Top-2、
 *      高配 0.03 阈值全三平面+完整岸线/岩层、极高 0.01 阈值全精度细节。
 *   所有动画都只用 `swTime`，冻结时 `swTime = 0` 即固定相位。
 *
 * 信息诚实：纹理层号只由服务端 terrain 与行星 kind 决定；未知格不取任何地形色。
 */

export const SHADER_HEADER = /* glsl */`
  #ifndef SW_TERRAIN_QUALITY
  #define SW_TERRAIN_QUALITY 1
  #endif
  varying vec3 swSurfacePosition;
  // 世界空间法线（对象空间）。
  varying vec3 swSurfaceWorldNormal;
  // 对象空间 → 视图空间的旋转基（兼容星球任意旋转）。
  varying vec3 swObjToView0;
  varying vec3 swObjToView1;
  varying vec3 swObjToView2;
  uniform sampler2D swOverviewColor;
  uniform sampler2D swOverviewProperties;
  uniform sampler2D swLocalColor;
  uniform sampler2D swLocalProperties;
  uniform sampler2D swOverviewHeat;
  uniform sampler2D swLocalHeat;
  uniform sampler2D swOverviewSdf;
  uniform sampler2D swLocalSdf;
  uniform sampler2DArray swAlbedoArray;
  uniform sampler2DArray swPackedArray;
  uniform sampler2D swWaterNormal;
  uniform sampler2D swLavaEmissionMap;
  uniform sampler2D swNoiseTex;
  uniform vec2 swMapDimensions;
  uniform vec2 swLocalDimensions;
  uniform vec2 swOverviewDimensions;
  uniform float swSdfSupersample;
  uniform float swTime;
  uniform float swFog;
  uniform vec4 swPatchBounds[7];
  uniform vec4 swPatchUV[7];
  // 星球群落（biome.ts）：色相/饱和/明度偏置与可建造地三种土的权重。
  uniform vec3 swSoilWeights;
  uniform vec3 swBiomeTint;
  uniform float swBiomeSaturation;
  uniform float swBiomeBrightness;
  uniform float swBiomeIce;
  uniform float swSeed;
  uniform float swDebug;
  // 对象空间太阳方向与相机位置（场景每帧写入；行星球面只有旋转，没有平移/缩放）。
  uniform vec3 swSunObject;
  uniform vec3 swCameraObject;
  // 片元内跨 include 段传递（map_fragment → roughness / normal / emissive）。
  float swWaterMask = 0.0;
  float swLavaMask = 0.0;
  // 对象空间切线平面法线扰动（陆地由打包法线图贡献，水面由滚动波纹贡献）。
  vec3 swSurfaceNormalPerturb = vec3(0.0);
  vec3 swWaterNormalPerturb = vec3(0.0);
  float swWaveDetailOut = 0.0;
  vec3 swWaterSky = vec3(0.0);
  float swWaterFresnel = 0.0;
  float swWaterMetal = 0.0;
  /** 到水边的连续有机距离场（格为单位，含域扭曲与多尺度岸线噪声）。 */
  float swShoreDistance = 1.0;
  /** 打包贴图采样用的 mip 级别：逐像素由「一个像素覆盖几个 texel」算出，防止远景闪烁。 */
  float swHeightLod = 0.0;
  float swHeightField = 0.0;
  float swBumpDetail = 0.0;
  float swSurfaceRough = 0.92;
  float swLandSpecular = 0.35;
  vec3 swLavaEmissive = vec3(0.0);

  /**
   * 预烘焙 256×256 纹理加速的真 3D 连续 Value Noise：
   * R/G 通道存 z 与 z+1 切片（偏移 (37, 17)），1 次硬件双线性采样替代 8 次 3D hash。
   */
  float swFastNoise(vec3 x) {
    vec3 p = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    vec2 uv = (p.xy + vec2(37.0, 17.0) * p.z) + f.xy;
    vec2 rg = texture2D(swNoiseTex, (uv + 0.5) / 256.0).rg;
    return mix(rg.x, rg.y, f.z);
  }
  /** 单次纹理查询同步输出两个独立 3D 噪声通道（RG 与 BA），将 2D/3D 域扭曲开销再减半。 */
  vec2 swFastNoise2(vec3 x) {
    vec3 p = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    vec2 uv = (p.xy + vec2(37.0, 17.0) * p.z) + f.xy;
    vec4 rgba = texture2D(swNoiseTex, (uv + 0.5) / 256.0);
    return vec2(mix(rgba.r, rgba.g, f.z), mix(rgba.b, rgba.a, f.z));
  }
  float swNoise(vec3 p) {
    return swFastNoise(p);
  }
  float swFbm(vec3 p) {
  #if SW_TERRAIN_QUALITY <= 0
    return swFastNoise(p);
  #elif SW_TERRAIN_QUALITY == 1
    return swFastNoise(p) * 0.67 + swFastNoise(p * 2.03 + 13.7) * 0.33;
  #elif SW_TERRAIN_QUALITY == 2
    return swFastNoise(p) * 0.58 + swFastNoise(p * 2.03 + 13.7) * 0.28 + swFastNoise(p * 4.13 + 31.1) * 0.14;
  #else
    return swFastNoise(p) * 0.55 + swFastNoise(p * 2.03 + 13.7) * 0.27 + swFastNoise(p * 4.13 + 31.1) * 0.12 + swFastNoise(p * 8.31) * 0.06;
  #endif
  }

  /** 球面三平面权重：对象空间坐标连续，所以立方体面接缝处纹理天然连续。 */
  vec3 swTriplanarWeights(vec3 p) {
    vec3 w = pow(abs(normalize(p)), vec3(7.0));
    return w / max(dot(w, vec3(1.0)), 0.0001);
  }

  struct SwSurface {
    vec3 albedo;
    vec3 normalPerturb;
    float height;
    float rough;
  };

  /**
   * 按层号取一张地表纹理（albedo + 打包通道 RG法线 / B粗糙度 / A高度），按画质档位做球面三平面裁剪：
   * - low (0)：单主轴 1 平面仅采 albedo，不采 packed（6 次采样 → 1 次）；
   * - balanced (1)：平滑扣减阈值 0.15 后归一化，球面大部仅采 1~2 平面且边界连续无缝；
   * - high (2) / ultra (3)：阈值 0.03 / 0.01 全三平面短路裁剪。
   */
  SwSurface swSampleLayer(float layer, vec3 pos, vec3 blend, float scale) {
    vec3 p = pos * scale;
    SwSurface s = SwSurface(vec3(0.0), vec3(0.0), 0.5, 0.88);
  #if SW_TERRAIN_QUALITY <= 0
    vec2 domUV = (blend.x >= blend.y && blend.x >= blend.z) ? p.zy
      : (blend.y >= blend.z ? p.xz : p.xy);
    s.albedo = texture2D(swAlbedoArray, vec3(domUV, layer)).rgb;
    s.normalPerturb = vec3(0.0);
    s.height = 0.5;
    s.rough = 0.88;
    return s;
  #else
    #if SW_TERRAIN_QUALITY == 1
    const float swAxisCut = 0.15;
    #elif SW_TERRAIN_QUALITY == 2
    const float swAxisCut = 0.03;
    #else
    const float swAxisCut = 0.01;
    #endif
    vec3 bw = max(blend - vec3(swAxisCut), vec3(0.0));
    bw /= max(dot(bw, vec3(1.0)), 0.0001);
    // 按抗锯齿 mip 级别采样打包通道：近景保留真实微法线，远景平滑滤掉高频噪点避免镜面闪烁。
    float swPackLod = max(swHeightLod * 0.65, 0.0);
    vec3 alb = vec3(0.0);
    vec3 pert = vec3(0.0);
    float h = 0.0;
    float r = 0.0;
    if (bw.x > 0.0) {
      vec4 ax = texture2D(swAlbedoArray, vec3(p.zy, layer));
      vec4 px = textureLod(swPackedArray, vec3(p.zy, layer), swPackLod);
      vec2 nx = px.rg * 2.0 - (256.0 / 255.0);
      alb += ax.rgb * bw.x;
      pert += vec3(0.0, nx.y, nx.x) * bw.x;
      h += px.a * bw.x;
      r += px.b * bw.x;
    }
    if (bw.y > 0.0) {
      vec4 ay = texture2D(swAlbedoArray, vec3(p.xz, layer));
      vec4 py = textureLod(swPackedArray, vec3(p.xz, layer), swPackLod);
      vec2 ny = py.rg * 2.0 - (256.0 / 255.0);
      alb += ay.rgb * bw.y;
      pert += vec3(ny.x, 0.0, ny.y) * bw.y;
      h += py.a * bw.y;
      r += py.b * bw.y;
    }
    if (bw.z > 0.0) {
      vec4 az = texture2D(swAlbedoArray, vec3(p.xy, layer));
      vec4 pz = textureLod(swPackedArray, vec3(p.xy, layer), swPackLod);
      vec2 nz = pz.rg * 2.0 - (256.0 / 255.0);
      alb += az.rgb * bw.z;
      pert += vec3(nz.x, nz.y, 0.0) * bw.z;
      h += pz.a * bw.z;
      r += pz.b * bw.z;
    }
    s.albedo = alb;
    s.normalPerturb = pert;
    s.height = h;
    s.rough = r;
    return s;
  #endif
  }

  #if SW_TERRAIN_QUALITY > 0
  /** 按轴权重裁剪采样 2D 纹理（水波法线 / 熔岩自发光），避免无效轴采样。 */
  vec3 swSampleTri2D(sampler2D tex, vec3 p, vec3 blend) {
  #if SW_TERRAIN_QUALITY == 1
    const float swCut2D = 0.15;
  #elif SW_TERRAIN_QUALITY == 2
    const float swCut2D = 0.03;
  #else
    const float swCut2D = 0.01;
  #endif
    vec3 bw = max(blend - vec3(swCut2D), vec3(0.0));
    bw /= max(dot(bw, vec3(1.0)), 0.0001);
    vec3 acc = vec3(0.0);
    if (bw.x > 0.0) acc += texture2D(tex, p.zy).rgb * bw.x;
    if (bw.y > 0.0) acc += texture2D(tex, p.xz).rgb * bw.y;
    if (bw.z > 0.0) acc += texture2D(tex, p.xy).rgb * bw.z;
    return acc;
  }

  /** 按轴权重裁剪采样 2D 水波法线并投到对象空间切线平面。 */
  vec3 swSampleWaterNormalTri(vec3 p, vec3 blend) {
  #if SW_TERRAIN_QUALITY == 1
    const float swCutW = 0.15;
  #elif SW_TERRAIN_QUALITY == 2
    const float swCutW = 0.03;
  #else
    const float swCutW = 0.01;
  #endif
    vec3 bw = max(blend - vec3(swCutW), vec3(0.0));
    bw /= max(dot(bw, vec3(1.0)), 0.0001);
    vec3 pert = vec3(0.0);
    if (bw.x > 0.0) {
      vec2 wn = texture2D(swWaterNormal, p.zy).rg * 2.0 - (256.0 / 255.0);
      pert += vec3(0.0, wn.y, wn.x) * bw.x;
    }
    if (bw.y > 0.0) {
      vec2 wn = texture2D(swWaterNormal, p.xz).rg * 2.0 - (256.0 / 255.0);
      pert += vec3(wn.x, 0.0, wn.y) * bw.y;
    }
    if (bw.z > 0.0) {
      vec2 wn = texture2D(swWaterNormal, p.xy).rg * 2.0 - (256.0 / 255.0);
      pert += vec3(wn.x, wn.y, 0.0) * bw.z;
    }
    return pert;
  }

  #endif

  /** 高度混合：两层按各自的纹理高度互相「顶开」，得到自然的边界而不是线性糊。 */
  float swHeightBlend(float heightA, float heightB, float weightA, float weightB, float noise) {
    return smoothstep(-0.16, 0.16, (heightA - heightB) * 2.2 + (weightA - weightB) * 2.4 + (noise - 0.5) * 0.5);
  }

  /** 一次图集采样结果：类别权重已做亚格双线性（未知格权重恒为 0）。 */
  struct SwAtlasSample {
    /** 本格中心（未加权）的属性：R 水 / G 岩 / B 已探索 / A 可见。 */
    vec4 own;
    vec4 props;
    vec3 color;
    vec4 heat;
    /** 有符号距离场（格，±4 编码到 0..1，0.5 = 0）：R 水面、G 岩性、B 岩浆、A 到未知区。 */
    vec4 sdf;
    /** 已探索度 0..1：只在已探索格内部上升，未探索格恒为 0（信息诚实）。 */
    float known;
    /** 格内坐标（0..1，含域扭曲），用于测绘网格与泡沫线。 */
    vec2 cellUV;
  };

  /**
   * 图集采样：按画质分级。
   * - low (0)：单次采样 props，未知早退，已知再单次采 color / heat / sdf（最多 4 采样）；
   * - balanced (1)：4 邻 props 精确判未知（全未知直接早退），复用 own 省 1 采样，color 单采；
   * - high/ultra (2/3)：完整 4 邻双线性（全未知早退，复用 own）。
   * 信息诚实：只有已探索的邻格参与加权（未知格权重为 0）。
   */
  SwAtlasSample swSampleAtlas(sampler2D propsTex, sampler2D colorTex, sampler2D heatTex,
    sampler2D sdfTex, vec2 cellIndex, vec2 dims, vec4 rect) {
    vec2 halfTexel = 0.5 / dims;
    vec2 low = rect.xy + halfTexel;
    vec2 high = rect.xy + rect.zw - halfTexel;
    vec2 sdfHalfTexel = 0.5 / (dims * max(1.0, swSdfSupersample));
    // 显式初始化全部成员，消除 D3D11 ANGLE/fxc 在早退 return 路径上的 warning X4000。
    SwAtlasSample s = SwAtlasSample(
      vec4(0.0),
      vec4(0.0),
      vec3(0.046, 0.062, 0.088),
      vec4(0.0),
      vec4(0.0),
      0.0,
      fract(cellIndex)
    );
  #if SW_TERRAIN_QUALITY <= 0
    vec2 ownUV = clamp((floor(cellIndex) + 0.5) / dims, low, high);
    vec4 own = texture2D(propsTex, ownUV);
    s.own = own;
    s.props = own;
    float known = step(0.5, own.b);
    s.known = known;
    if (known < 0.5) {
      return s;
    }
    s.color = texture2D(colorTex, ownUV).rgb;
    s.heat = texture2D(heatTex, ownUV);
    s.sdf = texture2D(sdfTex, clamp(cellIndex / dims, rect.xy + sdfHalfTexel, rect.xy + rect.zw - sdfHalfTexel));
    return s;
  #else
    vec2 p = cellIndex - 0.5;
    vec2 base = floor(p);
    vec2 f = clamp(p - base, 0.0, 1.0);
    vec2 uv00 = clamp((base + vec2(0.5, 0.5)) / dims, low, high);
    vec2 uv10 = clamp((base + vec2(1.5, 0.5)) / dims, low, high);
    vec2 uv01 = clamp((base + vec2(0.5, 1.5)) / dims, low, high);
    vec2 uv11 = clamp((base + vec2(1.5, 1.5)) / dims, low, high);
    vec4 w = vec4((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
    vec4 p00 = texture2D(propsTex, uv00), p10 = texture2D(propsTex, uv10);
    vec4 p01 = texture2D(propsTex, uv01), p11 = texture2D(propsTex, uv11);
    vec4 known4 = step(vec4(0.5), vec4(p00.b, p10.b, p01.b, p11.b));
    vec4 wk = w * known4;
    float sum = dot(wk, vec4(1.0));
    // 本格中心必然是 2×2 邻域中最近的一个，直接复用已采样的 props 省掉 1 次纹理查询。
    s.own = (f.y < 0.5) ? ((f.x < 0.5) ? p00 : p10) : ((f.x < 0.5) ? p01 : p11);
    s.known = sum;
    if (sum < 0.0005) {
      return s;
    }
    float norm = 1.0 / sum;
    s.props = (p00 * wk.x + p10 * wk.y + p01 * wk.z + p11 * wk.w) * norm;
    #if SW_TERRAIN_QUALITY == 1
    vec2 bestUV = (f.y < 0.5) ? ((f.x < 0.5) ? uv00 : uv10) : ((f.x < 0.5) ? uv01 : uv11);
    s.color = texture2D(colorTex, bestUV).rgb;
    #else
    s.color = (texture2D(colorTex, uv00).rgb * wk.x + texture2D(colorTex, uv10).rgb * wk.y
      + texture2D(colorTex, uv01).rgb * wk.z + texture2D(colorTex, uv11).rgb * wk.w) * norm;
    #endif
    s.heat = (texture2D(heatTex, uv00) * wk.x + texture2D(heatTex, uv10) * wk.y
      + texture2D(heatTex, uv01) * wk.z + texture2D(heatTex, uv11) * wk.w) * norm;
    // SDF 图按动态 swSdfSupersample 超采样：边缘留 0.5 个 SDF 纹素内缩。
    s.sdf = texture2D(sdfTex, clamp(cellIndex / dims, rect.xy + sdfHalfTexel, rect.xy + rect.zw - sdfHalfTexel));
    return s;
  #endif
  }

  vec3 swSaturate(vec3 color, float amount) {
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    return mix(vec3(luma), color, amount);
  }
`;

export const SHADER_COLOR = /* glsl */`
  vec3 swP = normalize(swSurfacePosition);
  vec3 swA = abs(swP);
  float swFace = 0.0; vec2 swFaceUV = vec2(0.0);
  if (swA.z >= swA.x && swA.z >= swA.y) {
    swFace = swP.z >= 0.0 ? 0.0 : 2.0;
    swFaceUV = vec2(swP.z >= 0.0 ? swP.x : -swP.x, -swP.y) / swA.z;
  } else if (swA.x >= swA.y) {
    swFace = swP.x >= 0.0 ? 1.0 : 3.0;
    swFaceUV = vec2(swP.x >= 0.0 ? -swP.z : swP.z, -swP.y) / swA.x;
  } else {
    swFace = swP.y >= 0.0 ? 4.0 : 5.0;
    swFaceUV = vec2(swP.x, swP.y >= 0.0 ? swP.z : -swP.z) / swA.y;
  }
  swFaceUV = atan(swFaceUV) / 1.57079632679 + 0.5;
  vec2 swFaceSize = swOverviewDimensions / vec2(3.0, 2.0);
  vec2 swFaceOrigin = vec2(mod(swFace, 3.0), floor(swFace / 3.0)) * swFaceSize;
  vec2 swFaceCell = swFaceOrigin + clamp(swFaceUV, 0.000001, 0.999999) * swFaceSize;
  float swPixelFootprintEarly = max(length(dFdx(swSurfacePosition)), length(dFdy(swSurfacePosition)));
  float swCellWorld = 3.3321622036 * length(swSurfacePosition) / max(1.0, swMapDimensions.x);
  // 亚格域扭曲：多尺度噪声在采样图集前轻微扭曲格坐标，打破方格直边，远景平滑淡出。
  float swWarpFade = 1.0 - smoothstep(0.18, 0.95, swPixelFootprintEarly / max(1e-5, swCellWorld));
  vec3 swCellSpace = swSurfacePosition / max(1e-5, swCellWorld);
  vec2 swWarp = vec2(0.0);
  #if SW_TERRAIN_QUALITY == 1
  if (swWarpFade > 0.01) {
    swWarp = (swFastNoise2(swCellSpace * 0.45 + 5.7) - 0.5) * 0.92;
  }
  #elif SW_TERRAIN_QUALITY >= 2
  if (swWarpFade > 0.01) {
    swWarp = (swFastNoise2(swCellSpace * 0.45 + 5.7) - 0.5) * 0.85
      + (swFastNoise2(swCellSpace * 1.35 + 11.1) - 0.5) * 0.35;
  }
  #endif
  vec2 swUV = (vec2(mod(swFace,3.0),floor(swFace/3.0)) + swFaceUV) / vec2(3.0,2.0);
  vec4 swOwn = vec4(0.0);
  vec4 swProps = vec4(0.0);
  vec3 swAlbedo = vec3(0.046, 0.062, 0.088);
  vec4 swHeat = vec4(0.0);
  vec4 swSdf = vec4(0.0);
  vec2 swCellUV = vec2(0.0);
  float swAtlasKnown = 0.0;
  // Fog boundary glow: an unknown cell that touches an explored cell in the local
  // scene window. Sampled from the same atlas the surface reads, so a fog edge can
  // never imply undiscovered terrain data.
  float swKnownEdge = 0.0;
  bool swHitLocal = false;
  // 先查局部补片，命中立即 break，仅未命中才回退采样 overview（省掉 50%+ 图集采样）。
  for(int i=0;i<7;i++) {
    vec4 bounds = swPatchBounds[i];
    if(bounds.z <= 0.0) break;
    vec2 uv = (swUV - bounds.xy) / bounds.zw;
    if(all(greaterThanEqual(uv,vec2(0))) && all(lessThanEqual(uv,vec2(1)))) {
      vec4 rect = swPatchUV[i];
      vec2 texel = 0.5 / swLocalDimensions;
      vec2 localCell = clamp(swUV, bounds.xy, bounds.xy + bounds.zw) * swMapDimensions;
      vec2 packedCell = rect.xy * swLocalDimensions + (localCell - bounds.xy * swMapDimensions);
      SwAtlasSample local = swSampleAtlas(swLocalProperties, swLocalColor, swLocalHeat,
        swLocalSdf, packedCell + swWarp * (0.68 * swWarpFade), swLocalDimensions, rect);
      swOwn = local.own;
      swProps = local.props;
      swAlbedo = local.color;
      swHeat = local.heat;
      swSdf = local.sdf;
      swCellUV = local.cellUV;
      swAtlasKnown = local.known;
      #if SW_TERRAIN_QUALITY > 0
      vec2 packedUV = clamp(rect.xy + uv * rect.zw, rect.xy + texel, rect.xy + rect.zw - texel);
      if(local.props.b < 0.5) {
        if (swFog > 0.5) {
          vec2 low = rect.xy+texel, high = rect.xy+rect.zw-texel;
          #if SW_TERRAIN_QUALITY == 1
          float nL = texture2D(swLocalProperties, clamp(packedUV + vec2(-texel.x, 0.0), low, high)).b;
          float nR = texture2D(swLocalProperties, clamp(packedUV + vec2( texel.x, 0.0), low, high)).b;
          float nD = texture2D(swLocalProperties, clamp(packedUV + vec2(0.0, -texel.y), low, high)).b;
          float nU = texture2D(swLocalProperties, clamp(packedUV + vec2(0.0,  texel.y), low, high)).b;
          swKnownEdge = smoothstep(0.05, 0.95, max(max(nL, nR), max(nD, nU)));
          #else
          for(int dy=-1;dy<=1;dy++) {
            for(int dx=-1;dx<=1;dx++) {
              if(dx==0 && dy==0) continue;
              float neighbor = texture2D(swLocalProperties, clamp(packedUV + vec2(float(dx),float(dy))*texel, low, high)).b;
              swKnownEdge = max(swKnownEdge, smoothstep(0.05,0.95,neighbor));
            }
          }
          #endif
        }
      }
      #endif
      swHitLocal = true;
      break;
    }
  }
  if (!swHitLocal) {
    vec2 swCellCoord = swFaceCell + swWarp * (0.68 * swWarpFade);
    vec4 swOverviewRect = vec4(vec2(mod(swFace,3.0),floor(swFace/3.0)) / vec2(3.0,2.0), vec2(1.0) / vec2(3.0,2.0));
    SwAtlasSample swAtlas = swSampleAtlas(swOverviewProperties, swOverviewColor, swOverviewHeat,
      swOverviewSdf, swCellCoord, swOverviewDimensions, swOverviewRect);
    swOwn = swAtlas.own;
    swProps = swAtlas.props;
    swAlbedo = swAtlas.color;
    swHeat = swAtlas.heat;
    swSdf = swAtlas.sdf;
    swCellUV = swAtlas.cellUV;
    swAtlasKnown = swAtlas.known;
  }
  float swMapWidth = swMapDimensions.x;
  float swTileWorldSize = 3.3321622036 * length(swSurfacePosition) / swMapWidth;
  float swPixelFootprint = swPixelFootprintEarly;
  float swMicroDetail = 1.0 - smoothstep(0.09, 0.42, swPixelFootprint);
  vec3 swSdfCellSpace = swCellSpace;
  // 有机大气迷雾边界：仅在边界过渡带（swFogEnv > 0.001）才评估云絮噪声，纯已知/纯未知零开销。
  float swKnownDist = swHeat.a * swAtlasKnown;
  float swFogEnv = smoothstep(0.01, 0.16, swKnownDist) * smoothstep(0.99, 0.62, swKnownDist);
  float swFogWisp = 0.0;
  vec3 swWarpedSpace = swSdfCellSpace;
  #if SW_TERRAIN_QUALITY > 0
  if (swFog > 0.5 && swFogEnv > 0.001) {
    vec2 swFogN = swFastNoise2(swSdfCellSpace * 0.22 + 13.7);
    swFogWisp = (swFogN.x - 0.5) * 0.64 + (swFogN.y - 0.5) * 0.28;
  }
  #endif
  float swKnownSoft = smoothstep(0.05, 0.76, swKnownDist + swFogWisp * swFogEnv);
  float swKnown = mix(smoothstep(0.18, 0.88, swAtlasKnown), swKnownSoft, swFog);

  float swWater = 0.0;
  float swRock = 0.0;
  float swLava = 0.0;
  float swContinental = 0.5;
  float swGrain = 0.5;
  float swFine = 0.5;
  float swRidges = 0.0;
  vec3 swSurfaceAlbedo = swAlbedo;
  swSurfaceRough = 0.90;
  swLandSpecular = 0.25;
  float swSurfaceHeight = 0.0;
  swSurfaceNormalPerturb = vec3(0.0);
  swBumpDetail = 0.0;

  // 未探索早退：swKnown <= 0.005 时完全跳过全部地形/海洋/岩浆/土石/雪沙计算。
  if (swKnown > 0.005) {
    // 平滑距离场解码：±4 格量级。
    float swSdfWater = (swSdf.r - 0.5) * 8.0;
    float swSdfRock = (swSdf.g - 0.5) * 8.0;
    float swSdfLava = (swSdf.b - 0.5) * 8.0;

    // 边界带剪枝：纯内陆 (<= -3.95)、纯深海 (>= 3.95)、非岩/纯岩 (|sdf| >= 2.4)、非岩浆 (<= -3.95) 零噪声开销。
    bool swNeedWaterBand = (swSdfWater > -3.95 && swSdfWater < 3.95);
    bool swNeedRockBand = (abs(swSdfRock) < 2.4);
    bool swNeedLavaBand = (swSdfLava > -3.95);
    #if SW_TERRAIN_QUALITY > 0
    if (swNeedWaterBand || swNeedRockBand || swNeedLavaBand) {
      #if SW_TERRAIN_QUALITY == 1
      vec2 cwXY = swFastNoise2(swSdfCellSpace * 0.21 + 4.1) - 0.5;
      float cwZ = swFastNoise(swSdfCellSpace * 0.21 + 37.3) - 0.5;
      swWarpedSpace = swSdfCellSpace + vec3(cwXY, cwZ) * 1.15;
      #else
      vec3 swCoastWarp = vec3(
        swFbm(swSdfCellSpace * 0.21 + 4.1) - 0.5,
        swFbm(swSdfCellSpace * 0.21 + 19.7) - 0.5,
        swFbm(swSdfCellSpace * 0.21 + 37.3) - 0.5
      ) * 1.15;
      swWarpedSpace = swSdfCellSpace + swCoastWarp;
      #endif
    }
    #endif

    float swCoastNoise = 0.0;
    if (swNeedWaterBand) {
      #if SW_TERRAIN_QUALITY <= 0
      swCoastNoise = (swFastNoise(swWarpedSpace * 0.24 + 3.9) - 0.5) * 2.2;
      #elif SW_TERRAIN_QUALITY == 1
      vec2 cn = swFastNoise2(swWarpedSpace * 0.24 + 3.9) - 0.5;
      swCoastNoise = cn.x * 2.85 + cn.y * 1.30;
      #else
      swCoastNoise = (swFbm(swWarpedSpace * 0.24 + 3.9) - 0.5) * 2.85
        + (swFbm(swWarpedSpace * 0.62 + 11.7) - 0.5) * 1.30
        + (swFastNoise(swWarpedSpace * 1.45 + 23.1) - 0.5) * 0.45 * swWarpFade;
      #endif
      // 在深海侧（3.1..3.95）平滑收敛归零，保证跨过 3.95 剪枝边界时浅深水过渡严格连续。
      swCoastNoise *= smoothstep(3.95, 3.1, swSdfWater);
    }
    float swRockNoise = 0.0;
    if (swNeedRockBand) {
      #if SW_TERRAIN_QUALITY <= 0
      swRockNoise = (swFastNoise(swWarpedSpace * 0.28 + 27.1) - 0.5) * 1.8;
      #elif SW_TERRAIN_QUALITY == 1
      vec2 rn = swFastNoise2(swWarpedSpace * 0.28 + 27.1) - 0.5;
      swRockNoise = rn.x * 2.35 + rn.y * 0.95;
      #else
      swRockNoise = (swFbm(swWarpedSpace * 0.28 + 27.1) - 0.5) * 2.35
        + (swFbm(swWarpedSpace * 0.72 + 13.4) - 0.5) * 0.95;
      #endif
    }
    float swLavaNoise = 0.0;
    if (swNeedLavaBand) {
      #if SW_TERRAIN_QUALITY <= 0
      swLavaNoise = (swFastNoise(swWarpedSpace * 0.22 + 41.3) - 0.5) * 2.4;
      #elif SW_TERRAIN_QUALITY == 1
      vec2 ln = swFastNoise2(swWarpedSpace * 0.22 + 41.3) - 0.5;
      swLavaNoise = ln.x * 3.25 + ln.y * 1.40;
      #else
      swLavaNoise = (swFbm(swWarpedSpace * 0.22 + 41.3) - 0.5) * 3.25
        + (swFbm(swWarpedSpace * 0.60 + 7.9) - 0.5) * 1.40
        + (swFastNoise(swWarpedSpace * 1.38 + 19.2) - 0.5) * 0.48 * swWarpFade;
      #endif
      // 在远离岩浆侧（-3.95..-3.1）平滑收敛归零，防止跨过剪枝边界时熔岩焦边出现阶跃。
      swLavaNoise *= smoothstep(-3.95, -3.1, swSdfLava);
    }

    // 在有符号场内柔和保留孤立 1 格水洼/熔池内核，不在格边制造硬切方块。
    float swOwnDistance = length(swCellUV - 0.5);
    float swOwnCore = smoothstep(0.38, 0.12, swOwnDistance);
    float swWaterField = swSdfWater + swCoastNoise + step(0.5, swOwn.r) * swOwnCore * 1.5;
    float swRockField = swSdfRock + swRockNoise + step(0.5, swOwn.g) * swOwnCore * 1.4;
    // 只在真实高核区（swSdfLava > 1.6）保底熔池内核，避免非岩浆陆地负值（如 -4.0）被 max(..., 0.0) 误钳位成 0.0。
    float swLavaField = swSdfLava + swLavaNoise;
    if (swSdfLava > 1.6) {
      float swLavaCoreT = smoothstep(1.6, 2.8, swSdfLava);
      swLavaField = max(swLavaField, mix(swLavaField, 1.6, swLavaCoreT));
    }
    swWater = smoothstep(-0.24, 0.24, swWaterField);
    swRock = smoothstep(-0.45, 0.45, swRockField);
    swLava = smoothstep(-0.34, 0.34, swLavaField) * swKnown;
    // 焦土：到岩浆格的连续距离场（heat.r 在 5 格内线性衰减），再乘 (1 - 岩浆本体)。
    float swLavaNear = smoothstep(0.02, 0.85, swHeat.r) * (1.0 - swLava);
    // 连续有机离岸距离（对齐域扭曲后的 swWaterField，泡沫线、浅滩与湿沙严丝合缝）。
    swShoreDistance = max(0.0, swWaterField) * 0.45;
    float swInlandDistance = max(0.0, -swWaterField) * 0.45;
    float swWetShore = smoothstep(0.48, 0.0, swInlandDistance) * (1.0 - swWater);
    // 沙岸严格收敛在离海 < 4 格的真实海岸带内（纯内陆 swSdfWater == -4 时严格归零以便短路）。
    float swShoreNear = smoothstep(1.65, 0.12, swInlandDistance) * smoothstep(-3.95, -3.2, swSdfWater) * (1.0 - swWater);

    #if SW_TERRAIN_QUALITY <= 0
    swContinental = swFastNoise(swP * 8.0);
    #else
    swContinental = swFbm(swP * 8.0);
    if (swMicroDetail > 0.01) {
      swGrain = mix(0.5, swFastNoise(swSurfacePosition * 2.4), swMicroDetail);
    }
    float swFineMask = 1.0 - smoothstep(0.025, 0.12, swPixelFootprint);
    if (swFineMask > 0.01) {
      swFine = mix(0.5, swFastNoise(swSurfacePosition * 13.0), swFineMask);
    }
    if (swRock > 0.01) {
      swRidges = abs(swFastNoise(swSurfacePosition * 1.7 + swContinental) * 2.0 - 1.0);
    }
    #endif

    float swTexScale = 1.0 / max(0.0001, swTileWorldSize * 3.0);
    float swTexDetail = 1.0 - smoothstep(0.25, 1.1, swPixelFootprint / max(0.0001, swTileWorldSize));
    float swTexelWorld = swTileWorldSize * 3.0 / 1024.0;
    float swTexelsPerPixel = swPixelFootprint / max(0.000001, swTexelWorld);
    swHeightLod = clamp(log2(max(swTexelsPerPixel, 1.0)), 0.0, 8.0);
    #if SW_TERRAIN_QUALITY <= 0
    swBumpDetail = 0.0;
    #else
    swBumpDetail = 1.0 - smoothstep(1.8, 8.0, swTexelsPerPixel);
    #endif
    // 远景随像素脚印适度放宽粗糙度（Toksvig 抗锯齿），保留近中景物理镜面且不产生闪烁白点。
    float swSpecAA = smoothstep(1.5, 6.5, swTexelsPerPixel) * 0.18;
    float swTexMacro = 1.0 / max(0.0001, swTileWorldSize * 14.0);
    vec3 swTriW = swTriplanarWeights(swSurfacePosition);
    #if SW_TERRAIN_QUALITY <= 0
    vec2 swBN = swFastNoise2(swP * 3.8 + swSeed * 17.0);
    float swBiomeNoise = swBN.x;
    float swBiomeNoise2 = swBN.y;
    #elif SW_TERRAIN_QUALITY == 1
    vec2 swBN = swFastNoise2(swP * 3.8 + swSeed * 17.0);
    float swBiomeNoise = swBN.x;
    float swBiomeNoise2 = swFastNoise(swP * 10.5 + swSeed * 31.0 + 7.0);
    #else
    float swBiomeNoise = swFbm(swP * 3.8 + swSeed * 17.0);
    float swBiomeNoise2 = swFbm(swP * 10.5 + swSeed * 31.0 + 7.0);
    #endif
    // 服务端 height（0..1）只做颜色/潮湿度与坡度微差，不抬升几何（建筑与拾取都在数学球面上）。
    float swElevation = swHeat.b;

    if (swWater > 0.5) {
      // 水面：Beer-Lambert 浅深水吸收 + 湿沙岸边平滑溶解，彻底消除硬切锯齿边。
      float swDepth = smoothstep(0.0, 1.15, swShoreDistance);
      vec3 swDeep = vec3(0.006, 0.032, 0.056);
      vec3 swShallow = vec3(0.022, 0.118, 0.132);
      vec3 swAbsorb = exp(-swShoreDistance * vec3(3.4, 1.45, 1.05));
      vec3 swWaterBody = mix(swShallow, swDeep, swDepth);
      vec3 swSeabedSand = vec3(0.115, 0.114, 0.084);
      #if SW_TERRAIN_QUALITY > 0
      if (swShoreDistance < 1.25) {
        swSeabedSand = swSampleLayer(5.0, swSurfacePosition, swTriW, swTexScale).albedo * vec3(0.40, 0.44, 0.42);
      }
      #endif
      vec3 swWaterAlbedo = mix(swWaterBody, swSeabedSand, swAbsorb * 0.72);
      // 球面滚动水波法线（无极点挤压、无 ±π 经度接缝；swTime=0 冻结时相位固定）。
      vec3 swWavePosition = swSurfacePosition / max(0.0001, swTileWorldSize);
      float swWaveDetail = 1.0 - smoothstep(0.025, 0.18, swPixelFootprint / swTileWorldSize);
      float swWaveA = sin(dot(swWavePosition, vec3(13.0, 7.5, 17.0)) - swTime * 1.25);
      float swWaveB = sin(dot(swWavePosition, vec3(-27.0, 15.0, 11.0)) + swTime * 1.65);
      #if SW_TERRAIN_QUALITY <= 0
      vec3 swWaterPert = vec3(swWaveA * 0.08, swWaveB * 0.08, (swWaveA - swWaveB) * 0.05) * swWaveDetail;
      swWaterPert -= swP * dot(swWaterPert, swP);
      swWaterNormalPerturb = swWaterPert;
      swWaveDetailOut = swWaveDetail;
      float swWaveCrest = (swWaveA * 0.16 + swWaveB * 0.12) * swWaveDetail;
      swSurfaceAlbedo = swWaterAlbedo * (0.94 + swWaveCrest * 0.14);
      float swFoam = smoothstep(0.0, 0.04, swShoreDistance) * (1.0 - smoothstep(0.035, 0.18, swShoreDistance)) * (0.45 + 0.35 * swWaveA) * swKnown;
      swSurfaceAlbedo = mix(swSurfaceAlbedo, vec3(0.24, 0.36, 0.40), swFoam * 0.42);
      swSurfaceHeight = 0.0;
      #else
      float swWaveC = sin(dot(swWavePosition, vec3(47.0, 23.0, -33.0)) - swTime * 2.05);
      float swWaveScale = 1.0 / max(0.0001, swTileWorldSize * 1.75);
      vec3 swWp1 = swSurfacePosition * swWaveScale + vec3(swTime * 0.055, swTime * 0.032, -swTime * 0.044);
      vec3 swWaterPert = swSampleWaterNormalTri(swWp1, swTriW) * 0.72;
      #if SW_TERRAIN_QUALITY >= 2
      vec3 swWp2 = swSurfacePosition * (swWaveScale * 0.48) + vec3(-swTime * 0.034, swTime * 0.048, swTime * 0.060);
      swWaterPert += swSampleWaterNormalTri(swWp2, swTriW) * 0.48;
      #endif
      // 叠加低频解析浪涌，避免水法线尚未加载完时水面全平。
      swWaterPert += vec3(swWaveA * 0.06, swWaveB * 0.06, swWaveC * 0.05) * swWaveDetail;
      swWaterPert -= swP * dot(swWaterPert, swP);
      swWaterNormalPerturb = swWaterPert * swWaveDetail;
      swWaveDetailOut = swWaveDetail;
      float swRipple = (swWaterPert.x + swWaterPert.y + swWaterPert.z) * 1.4;
      float swWaveCrest = swRipple * 1.8 + (swWaveA * swWaveB) * 0.09 * swWaveDetail;
      swSurfaceAlbedo = swWaterAlbedo * (0.94 + swWaveCrest * 0.14);
      swSurfaceAlbedo += vec3(0.04, 0.085, 0.105) * max(0.0, swWaveCrest) * 0.35 * swWaveDetail;
      // 有机碎沫岸线 + 次级拍岸浪纹：仅在距岸 < 0.45 格内计算，深海区域零噪声开销。
      float swFoam = 0.0;
      if (swShoreDistance < 0.45) {
        #if SW_TERRAIN_QUALITY == 1
        vec2 swFN = swFastNoise2(swWarpedSpace * 2.6 + vec3(swTime * 0.08, -swTime * 0.06, 1.3));
        float swFoamNoise = swFN.x;
        float swFoamDetail = swFN.y;
        #else
        float swFoamNoise = swFbm(swWarpedSpace * 2.6 + vec3(swTime * 0.08, -swTime * 0.06, 1.3));
        float swFoamDetail = swFbm(swWarpedSpace * 6.4 + vec3(-swTime * 0.05, swTime * 0.07, 9.1));
        #endif
        float swFoamBreak = smoothstep(0.42, 0.78, swFoamNoise) * smoothstep(0.26, 0.70, swFoamDetail);
        float swCliffSoft = mix(1.0, 0.58, swRock);
        float swFoamBand = smoothstep(0.0, 0.042, swShoreDistance)
          * (1.0 - smoothstep(0.035, 0.16 + swFoamNoise * 0.10, swShoreDistance)) * swFoamBreak;
        float swWashWave = sin(swShoreDistance * 20.0 - swTime * 2.1 + swFoamNoise * 4.8);
        float swWashLine = smoothstep(0.76, 0.97, swWashWave) * smoothstep(0.34, 0.04, swShoreDistance)
          * smoothstep(0.32, 0.74, swFoamNoise) * 0.38;
        swFoam = clamp(swFoamBand * 0.92 + swWashLine, 0.0, 1.0) * swCliffSoft * swKnown;
        swSurfaceAlbedo = mix(swSurfaceAlbedo, vec3(0.24, 0.36, 0.40), swFoam * 0.44);
      }
      swSurfaceHeight = (swWaveA * 0.0012 + swWaveB * 0.0006 + swWaveC * 0.0003) * swTileWorldSize * swWaveDetail;
      #endif
      vec3 swViewDir = normalize(swCameraObject - swSurfacePosition);
      float swGrazing = 1.0 - clamp(dot(swViewDir, swP), 0.0, 1.0);
      float swFresnel = 0.025 + 0.975 * pow(swGrazing, 5.0);
      swSurfaceRough = mix(0.18, 0.40, swFoam);
      swWaterMetal = 0.0;
      swWaterFresnel = swFresnel;
      // 岸线 0..0.14 格平滑过渡水体反射，让浅水与湿沙无硬缝衔接。
      swWaterMask = swKnown * smoothstep(0.0, 0.14, swShoreDistance);
    } else if (swLava > 0.5) {
      // 岩浆：冷却玄武岩板块硬壳 + 裂缝高温熔体 + HDR 橙红自发光（三平面无轴向拉伸）。
      #if SW_TERRAIN_QUALITY <= 1
      vec2 swPN = swFastNoise2(swWarpedSpace * 0.62 + 3.3);
      float swPlateNoise = swPN.x;
      float swPlateNoise2 = swPN.y;
      #else
      float swPlateNoise = swFbm(swWarpedSpace * 0.62 + 3.3);
      float swPlateNoise2 = swFbm(swWarpedSpace * 1.55 + 17.1);
      #endif
      float swLavaEdge = smoothstep(0.0, 0.62, swLavaField);
      float swCrustMask = smoothstep(0.30, 0.58, swPlateNoise * 0.70 + swPlateNoise2 * 0.36 + (1.0 - swLavaEdge) * 0.35);
      float swSeamA = 1.0 - smoothstep(0.0, 0.052, abs(swPlateNoise - 0.50));
      float swSeamB = 1.0 - smoothstep(0.0, 0.036, abs(swPlateNoise2 - 0.48));
      float swSeam = max(swSeamA, swSeamB * 0.88) * swLavaEdge;
      vec3 swCrustBase = vec3(0.032, 0.028, 0.029);
      vec3 swCrustNorm = vec3(0.0);
      #if SW_TERRAIN_QUALITY > 0
      if (swCrustMask > 0.03) {
        SwSurface swCrustSurf = swSampleLayer(6.0, swSurfacePosition, swTriW, swTexScale * 1.15);
        swCrustBase = swCrustSurf.albedo * 0.14 + vec3(0.018, 0.014, 0.014);
        swCrustNorm = swCrustSurf.normalPerturb;
      }
      #endif
      float swHeatProc = clamp(swFastNoise(swWarpedSpace * 1.85 + vec3(swTime * 0.09, -swTime * 0.07, 2.4)), 0.0, 1.0);
      float swLavaHeat = swHeatProc * 0.88;
      #if SW_TERRAIN_QUALITY == 1
      vec3 swMeltP1 = swSurfacePosition * (swTexScale * 1.15) + vec3(swTime * 0.012, -swTime * 0.009, swTime * 0.007);
      vec3 swEmitA = swSampleTri2D(swLavaEmissionMap, swMeltP1, swTriW);
      float swHeatTex = dot(swEmitA, vec3(0.299, 0.587, 0.114));
      swLavaHeat = max(swHeatTex, swHeatProc * 0.65);
      #elif SW_TERRAIN_QUALITY >= 2
      // 熔体：球面三平面双层反向流动，消除任意轴向的极点拉伸。
      vec3 swMeltP1 = swSurfacePosition * (swTexScale * 1.15) + vec3(swTime * 0.012, -swTime * 0.009, swTime * 0.007);
      vec3 swMeltP2 = swSurfacePosition * (swTexScale * 2.25) + vec3(-swTime * 0.016, swTime * 0.011, -swTime * 0.013);
      vec3 swEmitA = swSampleTri2D(swLavaEmissionMap, swMeltP1, swTriW);
      vec3 swEmitB = swSampleTri2D(swLavaEmissionMap, swMeltP2, swTriW);
      vec3 swEmit = mix(swEmitA, swEmitB, 0.44);
      float swHeatTex = dot(swEmit, vec3(0.299, 0.587, 0.114));
      swLavaHeat = max(swHeatTex, swHeatProc * 0.65);
      #endif
      float swMelt = clamp((1.0 - swCrustMask) * 0.62 + swSeam * 0.90, 0.0, 1.0) * swLavaEdge;
      vec3 swMeltAlbedo = vec3(0.36, 0.08, 0.02) * (0.45 + swLavaHeat * 0.85);
      swSurfaceAlbedo = mix(swCrustBase, swMeltAlbedo, swMelt * 0.78);
      // 校准到共享 HDR bloom 档位（core ≈ 3.4）：亮黄白核心 + 深橙红裂缝，黑壳不泛光。
      float swHeatContrast = pow(clamp(swLavaHeat, 0.0, 1.0), 1.85);
      float swMeltHeat = clamp((1.0 - swCrustMask) * 0.42 + swSeam * 1.05, 0.0, 1.0) * swLavaEdge;
      vec3 swLavaCore = mix(vec3(1.15, 0.24, 0.03), vec3(1.55, 0.72, 0.16), smoothstep(0.45, 0.95, swHeatContrast * swMeltHeat));
      vec3 swLavaGlow = swLavaCore * (0.35 + swHeatContrast * 2.95) * swMeltHeat;
      swLavaGlow += vec3(1.35, 0.28, 0.04) * swSeam * 0.75;
      swLavaEmissive = swLavaGlow * swKnown;
      swSurfaceNormalPerturb = swCrustNorm * (0.75 * swCrustMask * swBumpDetail);
      swSurfaceRough = mix(0.42, 0.86, swCrustMask);
      swLandSpecular = mix(0.55, 0.35, swCrustMask);
      swSurfaceHeight = (swCrustMask * 0.34 + swSeam * 0.12) * swTileWorldSize * 0.004;
      swLavaMask = swKnown;
    } else {
      // 陆地：苔草 / 火山土 / 碎石按噪声与高度混合；岩性权重与玄武岩/地衣岩自然交错。
      float swRockMix = smoothstep(0.24, 0.76, swRock);
      float swTexLod = clamp(swPixelFootprint / max(0.0001, swTileWorldSize), 0.6, 2.6);
      float swTexScaleLod = swTexScale * mix(0.72, 1.25, (swTexLod - 0.6) / 2.0);
      vec3 swTextured = swAlbedo;
      vec3 swLandNormal = vec3(0.0);
      float swRoughTextured = 0.88;
      float swLandHeight = 0.0;
      float swSoilSpec = 0.22;

      #if SW_TERRAIN_QUALITY <= 0
      // 低配：单主导层 + 单主轴 1 次采样，杜绝多平面与多层叠加的显存带宽爆炸。
      float swDomLayer = 0.0;
      if (swRockMix > 0.5) {
        swDomLayer = 6.0;
        swRoughTextured = 0.86;
        swSoilSpec = 0.28;
      } else if (swBiomeIce > 0.5) {
        float wSnow = swSoilWeights.x * (0.5 + swBiomeNoise * 0.7);
        float wBare = swSoilWeights.y * (0.5 + (1.0 - swBiomeNoise) * 0.5);
        float wIce = swSoilWeights.z * (0.6 + swBiomeNoise2 * 0.6);
        swDomLayer = (wSnow >= wBare && wSnow >= wIce) ? 8.0 : (wIce >= wBare ? 9.0 : 7.0);
        swRoughTextured = swDomLayer == 9.0 ? 0.32 : 0.74;
        swSoilSpec = swDomLayer == 9.0 ? 0.75 : 0.35;
      } else {
        float wMoss = swSoilWeights.x * (0.55 + swBiomeNoise * 0.60);
        float wSoil = swSoilWeights.y * (0.55 + swBiomeNoise2 * 0.55);
        float wGravel = swSoilWeights.z * (0.55 + (1.0 - swBiomeNoise) * 0.55);
        swDomLayer = (wMoss >= wSoil && wMoss >= wGravel) ? 0.0 : (wSoil >= wGravel ? 2.0 : 3.0);
        swRoughTextured = 0.90;
        swSoilSpec = 0.14;
      }
      SwSurface swDomSurf = swSampleLayer(swDomLayer, swSurfacePosition, swTriW, swTexScaleLod);
      swTextured = swDomSurf.albedo * mix(0.92, 1.08, swBiomeNoise2);
      swSurfaceAlbedo = mix(swAlbedo, swTextured, mix(0.70, 0.96, swTexDetail));
      // 临水沙岸 / 湿沙带：低配用轻量颜色近似，零额外纹理采样。
      float swSand = swShoreNear;
      float swSandWeight = clamp(swSand * 0.78, 0.0, 1.0);
      if (swSandWeight > 0.02) {
        swSurfaceAlbedo = mix(swSurfaceAlbedo, vec3(0.27, 0.25, 0.19) * mix(0.92, 1.08, swBiomeNoise), swSandWeight);
      }
      swSurfaceAlbedo = mix(swSurfaceAlbedo, swSurfaceAlbedo * vec3(0.46, 0.48, 0.46), swWetShore * 0.88);
      swRoughTextured = mix(swRoughTextured, 0.28, swWetShore * 0.85);
      swSoilSpec = mix(swSoilSpec, 0.80, swWetShore * 0.85);
      // 临岩浆焦土圈 + 近熔池暖橙热光渗透。
      float swScorch = swLavaNear;
      if (swScorch > 0.02) {
        swSurfaceAlbedo = mix(swSurfaceAlbedo, swSurfaceAlbedo * vec3(0.28, 0.24, 0.22), clamp(swScorch * 0.88, 0.0, 1.0));
        swRoughTextured = mix(swRoughTextured, 0.80, clamp(swScorch * 0.65, 0.0, 1.0));
      }
      float swLavaRim = smoothstep(-1.45, 0.0, swLavaField) * (1.0 - swLava) * swKnown;
      if (swLavaRim > 0.02) {
        swSurfaceAlbedo += vec3(0.10, 0.032, 0.006) * swLavaRim * 0.72;
        swLavaEmissive += vec3(0.92, 0.21, 0.025) * swLavaRim * 0.68;
      }
      #else
      if (swRockMix < 0.98) {
        float swLayerA = 0.0; float swLayerB = 0.0; float swWeightA = 1.0; float swWeightB = 0.0;
        if (swBiomeIce > 0.5) {
          float wSnow = swSoilWeights.x * (0.5 + swBiomeNoise * 0.7);
          float wBare = swSoilWeights.y * (0.5 + (1.0 - swBiomeNoise) * 0.5);
          float wIce = swSoilWeights.z * (0.6 + swBiomeNoise2 * 0.6);
          float total = wSnow + wBare + wIce;
          wSnow /= total; wBare /= total; wIce /= total;
          float wTop = max(wSnow, max(wBare, wIce));
          swWeightA = wTop;
          swWeightB = 1.0 - wTop;
          if (wTop == wSnow) { swLayerA = 8.0; swLayerB = wIce >= wBare ? 9.0 : 7.0; }
          else if (wTop == wIce) { swLayerA = 9.0; swLayerB = wSnow >= wBare ? 8.0 : 7.0; }
          else { swLayerA = 7.0; swLayerB = wSnow >= wIce ? 8.0 : 9.0; }
        } else {
          // 舒展矿物地层混合：消除高频硬分支豹纹泥斑，以大尺度苔草/火山土/细碎石柔和过渡。
          float wMoss = swSoilWeights.x * (0.55 + swBiomeNoise * 0.60);
          float wSoil = swSoilWeights.y * (0.55 + swBiomeNoise2 * 0.55);
          float wGravel = swSoilWeights.z * (0.55 + (1.0 - swBiomeNoise) * 0.55);
          float total = wMoss + wSoil + wGravel;
          wMoss /= total; wSoil /= total; wGravel /= total;
          float wTop = max(wMoss, max(wSoil, wGravel));
          swWeightA = wTop;
          swWeightB = 1.0 - wTop;
          if (wTop == wMoss) { swLayerA = 0.0; swLayerB = wSoil >= wGravel ? 2.0 : 3.0; }
          else if (wTop == wSoil) { swLayerA = 2.0; swLayerB = wMoss >= wGravel ? 0.0 : 3.0; }
          else { swLayerA = 3.0; swLayerB = wMoss >= wSoil ? 0.0 : 2.0; }
        }
        SwSurface swA = swSampleLayer(swLayerA, swSurfacePosition, swTriW, swTexScaleLod);
        float swBlend = 1.0;
        SwSurface swB = swA;
        #if SW_TERRAIN_QUALITY == 1
        const float swSecondLayerCut = 0.14;
        #else
        const float swSecondLayerCut = 0.04;
        #endif
        if (swWeightB > swSecondLayerCut) {
          swB = swSampleLayer(swLayerB, swSurfacePosition, swTriW, swTexScaleLod);
          swBlend = swHeightBlend(swA.height, swB.height, swWeightA, swWeightB, swBiomeNoise2);
          swBlend = smoothstep(0.10, 0.90, swBlend + (swBiomeNoise2 - 0.5) * 0.22);
        }
        swTextured = mix(swB.albedo, swA.albedo, swBlend);
        swLandNormal = mix(swB.normalPerturb, swA.normalPerturb, swBlend) * 0.72;
        float swMacroMix = 0.22 + 0.10 * swBiomeNoise2;
        #if SW_TERRAIN_QUALITY == 1
        // 中配：使用廉价噪声替代 8 次宏观纹理采样，保持柔和地层明暗调制且避免重复感。
        float swMacroMod = mix(0.90, 1.10, swBiomeNoise2);
        swTextured *= mix(1.0, swMacroMod, swMacroMix * swTexDetail);
        #elif SW_TERRAIN_QUALITY == 2
        if (swTexDetail > 0.05) {
          vec3 swMacroP = swSurfacePosition * swTexMacro;
          vec2 swMacroUV = (swTriW.x >= swTriW.y && swTriW.x >= swTriW.z) ? swMacroP.zy
            : (swTriW.y >= swTriW.z ? swMacroP.xz : swMacroP.xy);
          vec3 swMacroAlb = texture2D(swAlbedoArray, vec3(swMacroUV, swLayerA)).rgb;
          float swMacroLuma = dot(swMacroAlb, vec3(0.2126, 0.7152, 0.0722));
          float swMacroMod = mix(0.89, 1.11, smoothstep(0.06, 0.34, swMacroLuma));
          swTextured *= mix(1.0, swMacroMod, swMacroMix * swTexDetail);
        }
        #else
        if (swTexDetail > 0.05) {
          SwSurface swMacro = swSampleLayer(swLayerA, swSurfacePosition, swTriW, swTexMacro);
          vec3 swRotated = swSurfacePosition * swTexScaleLod;
          swRotated = vec3(swRotated.z * 0.94 + swRotated.x * 0.34, swRotated.y, -swRotated.x * 0.34 + swRotated.z * 0.94) + vec3(5.1, 3.7, 8.9);
          vec3 swMacroTint = texture2D(swAlbedoArray, vec3(swRotated.xz, swLayerA)).rgb * 0.5
            + texture2D(swAlbedoArray, vec3(swRotated.zy, swLayerA)).rgb * 0.5;
          // 仅用宏观纹理的亮度通道做柔和地层明暗调制，绝不平方色度造成刺眼橙斑。
          float swMacroLuma = dot(swMacro.albedo, vec3(0.2126, 0.7152, 0.0722));
          float swMacroMod = mix(0.89, 1.11, smoothstep(0.06, 0.34, swMacroLuma));
          swTextured *= mix(1.0, swMacroMod, swMacroMix * swTexDetail);
          float swRotLuma = dot(swMacroTint, vec3(0.2126, 0.7152, 0.0722));
          swTextured *= mix(1.0, mix(0.93, 1.07, smoothstep(0.06, 0.34, swRotLuma)), swTexDetail * 0.28);
          swLandNormal += swMacro.normalPerturb * 0.16;
        }
        #endif
        float swRawRough = mix(swB.rough, swA.rough, swBlend);
        if (swBiomeIce > 0.5) {
          float swIceFactor = (swLayerA == 9.0 ? swBlend : 0.0) + (swLayerB == 9.0 ? (1.0 - swBlend) : 0.0);
          swRoughTextured = mix(mix(0.60, 0.80, swRawRough), mix(0.22, 0.38, swRawRough), swIceFactor);
          swSoilSpec = mix(0.38, 0.88, swIceFactor);
        } else {
          // 干地严格哑光矿土粗糙度（>= 0.78）：彻底消除平地塑料反光，凸显金属厂房与长阴影立体感。
          swRoughTextured = mix(0.82, 0.96, clamp(swRawRough, 0.0, 1.0));
          swSoilSpec = mix(0.10, 0.20, 1.0 - swRawRough);
        }
        // 低洼微潮层次：温和压暗并微偏冷石板，同时保底干地粗糙度 >= 0.78（绝不把平地 factory 地面刷油亮）。
        float swWet = (1.0 - swElevation) * (0.14 + swBiomeNoise * 0.14);
        swTextured *= mix(1.0, 0.88, swWet) * mix(0.95, 1.06, swElevation);
        swTextured = mix(swTextured, swTextured * vec3(0.92, 0.96, 1.0), swWet * 0.40);
        if (swBiomeIce <= 0.5) {
          swRoughTextured = max(0.78, swRoughTextured - swWet * 0.05);
        }
        swLandHeight = (swA.height * swBlend + swB.height * (1.0 - swBlend) - 0.5) * 0.024;
      }
      if (swRockMix > 0.02) {
        #if SW_TERRAIN_QUALITY == 1
        // 中配：单主导岩层按噪声微调冷暖明暗，避免每次进入岩石区都采 2 层 1024² 图集。
        float swRockLayer = swBiomeNoise > 0.42 ? 6.0 : 7.0;
        SwSurface swRockA = swSampleLayer(swRockLayer, swSurfacePosition, swTriW, swTexScaleLod);
        vec3 swRockAlbedo = swRockA.albedo * mix(0.88, 1.06, swBiomeNoise2);
        vec3 swRockNormal = swRockA.normalPerturb * 1.05;
        float swRockRough = mix(0.78, 0.92, clamp(swRockA.rough, 0.0, 1.0));
        float swRockHeight = (swRockA.height - 0.5) * 0.032;
        #else
        // 玄武岩 / 地衣岩：三平面高度混合 + 清晰矿岩微法线 + 层理暗缝。
        SwSurface swRockA = swSampleLayer(6.0, swSurfacePosition, swTriW, swTexScaleLod);
        SwSurface swRockB = swSampleLayer(7.0, swSurfacePosition, swTriW, swTexScaleLod);
        float swRockWeight = 0.52 + swBiomeNoise * 0.46;
        float swRockBlend = smoothstep(0.22, 0.78, swHeightBlend(swRockA.height, swRockB.height, swRockWeight, 1.0 - swRockWeight, swBiomeNoise2));
        vec3 swRockAlbedo = mix(swRockB.albedo, swRockA.albedo, swRockBlend);
        // 岩石过渡带轻微碎石/缝隙阴影，增强矿岩立体感。
        float swCrevice = smoothstep(0.18, 0.52, abs(swRockBlend - 0.5) * 2.0);
        swRockAlbedo *= mix(0.84, 1.04, swCrevice);
        vec3 swRockNormal = mix(swRockB.normalPerturb, swRockA.normalPerturb, swRockBlend) * 1.05;
        float swRockRough = mix(0.78, 0.92, clamp(mix(swRockB.rough, swRockA.rough, swRockBlend), 0.0, 1.0));
        float swRockHeight = (swRockA.height * swRockBlend + swRockB.height * (1.0 - swRockBlend) - 0.5) * 0.032;
        #endif
        swTextured = mix(swTextured, swRockAlbedo, swRockMix);
        swLandNormal = mix(swLandNormal, swRockNormal, swRockMix);
        swRoughTextured = mix(swRoughTextured, swRockRough, swRockMix);
        swSoilSpec = mix(swSoilSpec, 0.30, swRockMix);
        swLandHeight = mix(swLandHeight, swRockHeight, swRockMix);
      }
      swSurfaceAlbedo = mix(swAlbedo, swTextured, mix(0.74, 1.0, swTexDetail));
      // 临水沙泥 + 拍岸湿沙润泽带（按权重短路：纯内陆绝不采 sand_mud 层）。
      float swSand = swShoreNear;
      float swSandWeight = clamp(swSand * 0.78, 0.0, 1.0);
      if (swSandWeight > 0.02) {
        SwSurface swSandSurf = swSampleLayer(5.0, swSurfacePosition, swTriW, swTexScale);
        swSurfaceAlbedo = mix(swSurfaceAlbedo, swSandSurf.albedo, swSandWeight);
        swLandNormal = mix(swLandNormal, swSandSurf.normalPerturb * 0.62, swSandWeight);
        swRoughTextured = mix(swRoughTextured, mix(0.80, 0.92, swSandSurf.rough), swSandWeight);
      }
      // 紧贴水边的湿沙带：深色 + 光泽反光。
      if (swWetShore > 0.01) {
        swSurfaceAlbedo = mix(swSurfaceAlbedo, swSurfaceAlbedo * vec3(0.46, 0.48, 0.46), swWetShore * 0.88);
        swRoughTextured = mix(swRoughTextured, 0.24, swWetShore * 0.85);
        swSoilSpec = mix(swSoilSpec, 0.84, swWetShore * 0.85);
      }
      // 临岩浆焦土圈 + 近熔池玄武岩缝暖橙热光渗透，按权重短路（非岩浆邻近区零开销）。
      float swScorch = swLavaNear;
      if (swScorch > 0.01) {
        swSurfaceAlbedo = mix(swSurfaceAlbedo, swSurfaceAlbedo * vec3(0.28, 0.24, 0.22), clamp(swScorch * 0.88, 0.0, 1.0));
        swRoughTextured = mix(swRoughTextured, 0.80, clamp(swScorch * 0.65, 0.0, 1.0));
      }
      float swLavaRim = smoothstep(-1.45, 0.0, swLavaField) * (1.0 - swLava) * swKnown;
      if (swLavaRim > 0.02) {
        vec2 swRimN = swFastNoise2(swWarpedSpace * 1.65 + 9.4);
        float swRimCrack = 1.0 - smoothstep(0.0, 0.085, abs(swRimN.x - 0.50));
        float swRimPulse = 0.52 + 0.48 * swRimN.y;
        swSurfaceAlbedo += vec3(0.10, 0.032, 0.006) * swLavaRim * (0.45 + swRimCrack * 0.75);
        swLavaEmissive += vec3(0.92, 0.21, 0.025) * swLavaRim * (swRimPulse * 0.55 + swRimCrack * 1.15);
      }
      #endif
      float swMinLandRough = mix(0.78, 0.22, max(swWetShore, swBiomeIce));
      swSurfaceRough = clamp(mix(0.90, swRoughTextured, swTexDetail) + swSpecAA, swMinLandRough, 0.97);
      swLandSpecular = swSoilSpec * mix(0.35, 1.0, swTexDetail);
      swSurfaceNormalPerturb = swLandNormal * (swTexDetail * swBumpDetail);
      swSurfaceHeight = mix(0.0, swLandHeight, swTexDetail * swBumpDetail);
    }
    // 群落偏色（按星球种子）：只微调色相/饱和/明度，不改变纹理结构。
    swSurfaceAlbedo = swSaturate(swSurfaceAlbedo * swBiomeTint, swBiomeSaturation) * swBiomeBrightness;
    // 远景宏观色：像素覆盖过大时纹理已退回图集色，仍保持原有的土壤色差。
    vec3 swSoilTint = mix(vec3(0.82, 0.91, 0.91), vec3(1.03, 1.03, 0.94), swContinental);
    swSurfaceAlbedo *= mix(swSoilTint * (0.94 + swGrain * 0.08 + swFine * 0.04), vec3(0.95 + swContinental * 0.1), swWater);
    swSurfaceAlbedo *= 1.0 - swRock * smoothstep(0.64, 0.95, swRidges) * 0.22;
    if (swWaterMask > 0.001) {
      vec3 swPerturbed = normalize(swP + swWaterNormalPerturb * mix(0.18, 0.48, swWaveDetailOut));
      vec3 swRefl = reflect(-normalize(swCameraObject - swSurfacePosition), swPerturbed);
      // 本地天顶投影（修复旧版 swRefl.y 在赤道/南半球归零的 bug）：全球任意经纬度水面都正确反射天空与太阳高光。
      float swReflUp = dot(swRefl, swP);
      float swUp = clamp(swReflUp, 0.0, 1.0);
      vec3 swSunDir = normalize(swSunObject);
      float swSunLit = smoothstep(-0.18, 0.28, dot(swP, swSunDir));
      vec3 swSkyHorizon = mix(vec3(0.012, 0.022, 0.036), vec3(0.14, 0.24, 0.34), swSunLit);
      vec3 swSkyZenith = mix(vec3(0.004, 0.008, 0.018), vec3(0.028, 0.068, 0.135), swSunLit);
      vec3 swSky = mix(swSkyHorizon, swSkyZenith, pow(swUp, 0.85));
      float swSunSpecAlign = max(dot(swRefl, swSunDir), 0.0);
      float swGlint = pow(swSunSpecAlign, 220.0) * 1.15 * swSunLit;
      float swGlintWide = pow(swSunSpecAlign, 28.0) * 0.10 * swSunLit;
      float swSkyAbove = smoothstep(-0.04, 0.24, swReflUp);
      swWaterSky = (swSky + vec3(1.0, 0.88, 0.72) * (swGlint + swGlintWide)) * (0.14 + swWaterFresnel * 0.82) * swSkyAbove;
    }
  }

  // 未探索面纱：深石板 + 细测绘网格 + 淡等高线式程序纹理（与真实地形无关）。
  // 已探索早退：swKnown >= 0.995 或关迷雾时完全跳过全部面纱噪声与网格计算。
  vec3 swUnknownBase = vec3(0.046, 0.062, 0.088);
  vec3 swVeil = vec3(0.046, 0.062, 0.088);
  float swVeilRelief = 0.0;
  float swFrontierMist = 0.0;
  float swMistSwirl = 0.83;
  if (swKnown < 0.995 && swFog > 0.5) {
    float swVeilPatch = swFbm(swP * 6.5 + 3.1);
    float swVeilGrain = swMicroDetail > 0.01 ? mix(0.5, swFastNoise(swSurfacePosition * 1.6 + 11.0), swMicroDetail) : 0.5;
    float swVeilReliefMask = 1.0 - smoothstep(0.03, 0.14, swPixelFootprint);
    #if SW_TERRAIN_QUALITY > 0
    swVeilRelief = swVeilReliefMask > 0.01 ? mix(0.5, swNoise(swSurfacePosition * 24.0 + 5.0), swVeilReliefMask) : 0.5;
    #else
    swVeilRelief = 0.5;
    #endif
    // Tile-scale grid: one line per map cell, only legible while a cell spans a
    // reasonable pixel footprint (close range); fades out well before the globe view.
    float swGridFade = 1.0 - smoothstep(0.02, 0.10, swPixelFootprint);
    float swSurveyGrid = 0.0;
    float swContourLine = 0.0;
    if (swGridFade > 0.01) {
      float swGridCell = max(1.0, swMapWidth * 0.02);
      vec2 swGridUV = swCellUV * max(1.0, 1.0 / swGridCell);
      vec2 swGridWidth = fwidth(swGridUV);
      vec2 swGridLine = 1.0 - smoothstep(vec2(0.0), swGridWidth * 1.6, abs(fract(swGridUV + 0.5) - 0.5));
      swSurveyGrid = max(swGridLine.x, swGridLine.y) * swGridFade;
      #if SW_TERRAIN_QUALITY > 0
      // 等高线式程序纹理：与真实地形无关的缓慢条带，只用来读「这是未知测绘区」。
      float swContour = abs(fract(swFbm(swP * 9.0 + 4.7) * 6.0) - 0.5);
      swContourLine = (1.0 - smoothstep(0.02, 0.10, swContour)) * swGridFade;
      #endif
    }
    swVeil = swUnknownBase * (0.82 + swContinental * 0.08 + swVeilPatch * 0.10 + swVeilGrain * 0.10 + swVeilRelief * 0.07);
    swVeil += vec3(0.030, 0.052, 0.062) * swSurveyGrid * 0.75;
    swVeil += vec3(0.012, 0.026, 0.030) * swContourLine * 0.6;
    // Fog frontier edge light: soft organic atmospheric mist bank where explored
    // land dissolves into the dark uncharted survey veil (never reveals hidden biomes).
    swFrontierMist = pow(clamp(4.0 * swKnown * (1.0 - swKnown), 0.0, 1.0), 0.75);
    if (swFrontierMist > 0.005 || swKnownEdge > 0.005) {
      swMistSwirl = 0.66 + 0.34 * swFastNoise(swWarpedSpace * 0.72 + 7.3);
    }
    swVeil += vec3(0.028, 0.068, 0.088) * swKnownEdge * swMistSwirl;
  }
  swAlbedo = swSurfaceAlbedo;
  swAlbedo = mix(mix(swAlbedo, mix(swUnknownBase, swVeil, swFog), swFog), swAlbedo, swKnown);
  swAlbedo = mix(swAlbedo, vec3(0.052, 0.078, 0.110) * swMistSwirl, swFrontierMist * 0.42 * swFog);
  swAlbedo = mix(swAlbedo, swAlbedo * vec3(0.76, 0.89, 0.94), swWaterMask * 0.45);
  swAlbedo = mix(swAlbedo * vec3(0.71, 0.78, 0.86), swAlbedo, mix(0.4, 1.0, swProps.a));
  diffuseColor.rgb *= swAlbedo;
  swSurfaceNormalPerturb -= swP * dot(swSurfaceNormalPerturb, swP);
  swSurfaceNormalPerturb *= swKnown;
  swHeightField = mix(swSurfaceHeight + (swGrain * 0.004 + swFine * 0.001 + swRidges * swRock * 0.010) * swBumpDetail, swSurfaceHeight, swWater) * swKnown;
  // Unknown cells keep a shallow tile-scale relief so the close ground view has
  // horizon/relief cues (gated by (1 - swKnown), never leaks explored terrain).
  swHeightField += swVeilRelief * 0.010 * (1.0 - swKnown) * swFog;
`;
