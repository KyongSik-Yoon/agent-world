// 벤더별 캐릭터 모델.
//
// Claude 의 Clawd 와 Antigravity 의 아치는 직접 그린 상태줄 로고(SVG)의 실루엣을 그대로 3D 로 옮긴
// 것이다 — Clawd 는 같은 42×42 격자의 몸통·팔·다리 4개를 상자로, AGY 는 같은 아치 경로를 압출해서.
// (Collie 의 것이 아니다. Collie 에서 온 것은 brands.ts 의 브랜드 글리프와 색뿐이다.)
// 그 밖의 벤더는 브랜드 마크를 얼굴에 띄운 로봇이 된다.
import * as THREE from "three";
import { SVGLoader } from "three/addons/loaders/SVGLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

import { COMETS, cometTaper, ORBIT_PAINTS, ORBIT_TILT } from "../orbit.ts";
import { agyLook, brandFor, brandKey, claudeTier, sakanaTier, type AgyTier, type Brand, type ClaudeTier, type Look, type SakanaTier } from "../brands.ts";

export type Pose = "walk" | "work" | "idle" | "sleep" | "cheer" | "alert";

export interface RigOptions {
  /** 0.38배 서브에이전트 팔로워용 경량 모드: 미세 입자·눈 광택·그림자 투영을 생략해 드로우콜과 그림자 패스를 줄인다. */
  lite?: boolean;
}

export interface Rig {
  /** 원점이 발밑(지면)인 그룹. */
  group: THREE.Group;
  /** 이름표를 띄울 높이. 차림(setLook)에 따라 달라진다. */
  height: number;
  animate(pose: Pose, t: number): void;
  /** 0(원래 색)…1(가라앉은 색). 쉬는 에이전트를 물러나 보이게 한다. */
  setDim(amount: number): void;
  /** 그 주민의 차림으로 바꾼다(Clawd·AGY): Code Mode 얼굴, 모델 계열 체급·색감·장식. */
  setLook?(look: Look): void;
  dispose(): void;
}

const DIM_TARGET = new THREE.Color("#7f8696");
const DIM_TARGET_UNIFORM = { value: DIM_TARGET };

/** 지오메트리의 모든 꼭짓점에 단일 선형 색 속성을 채운다(합친 메시에서 파츠별 색 구분용). */
function fillVertexColor(geo: THREE.BufferGeometry, hex: string): THREE.BufferGeometry {
  const c = new THREE.Color(hex);
  const count = geo.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geo;
}

/** 재질을 만들어 주고, 원래 색을 기억했다가 한꺼번에 가라앉히거나 되돌린다. */
class Paint {
  private readonly entries: Array<{ mat: THREE.MeshStandardMaterial; base: THREE.Color }> = [];
  /** 꼭짓점 색 합병 메시용 재질: mat.color 곱셈 대신 셰이더에서 DIM_TARGET 으로 선형 보간해 단일 재질과 1픽셀도 다르지 않게 한다. */
  private readonly vertexMats: Array<{ mat: THREE.MeshStandardMaterial; uDim: { value: number } }> = [];
  /** 마지막으로 가라앉힌 정도 — 나중에 만든 재질(차림을 바꿀 때 생기는 것)도 같은 빛깔로 시작하게. */
  private amount = 0;

  mat(color: string, opts: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.02, flatShading: true, ...opts });
    const base = mat.color.clone();
    this.entries.push({ mat, base });
    if (this.amount) mat.color.copy(base).lerp(DIM_TARGET, this.amount * 0.62);
    return mat;
  }

  /** glow 를 주면 꼭짓점마다 제 색으로 그만큼 스스로 빛난다(emissive 하나로 켜면 색이 다른 부품까지 한 빛깔로 물든다). */
  vertexMat(opts: THREE.MeshStandardMaterialParameters = {}, glow = 0): THREE.MeshStandardMaterial {
    const uDim = { value: this.amount * 0.62 };
    const mat = new THREE.MeshStandardMaterial({ color: "#FFFFFF", vertexColors: true, roughness: 0.78, metalness: 0.02, flatShading: true, ...opts });
    mat.customProgramCacheKey = () => (glow ? `vertex-dim-glow-${glow}` : "vertex-dim");
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uDim = uDim;
      shader.uniforms.uDimTarget = DIM_TARGET_UNIFORM;
      shader.fragmentShader =
        "uniform float uDim;\nuniform vec3 uDimTarget;\n" +
        shader.fragmentShader.replace("#include <color_fragment>", "#ifdef USE_COLOR\n\tdiffuseColor.rgb *= mix( vColor, uDimTarget, uDim );\n#endif");
      if (glow) {
        shader.fragmentShader = shader.fragmentShader.replace("#include <emissivemap_fragment>", `totalEmissiveRadiance += vColor * ${glow.toFixed(3)} * ( 1.0 - uDim );`);
      }
    };
    this.vertexMats.push({ mat, uDim });
    return mat;
  }

  /** 이미 만든 재질의 원래 색을 바꾼다 — 차림(모델)이 바뀌어도 쉬는 상태 흐림(dim)이 새 색 기준으로 이어지게 한다. */
  recolor(mat: THREE.MeshStandardMaterial, color: string): void {
    const entry = this.entries.find((e) => e.mat === mat);
    if (!entry) return;
    entry.base.set(color);
    mat.color.copy(entry.base).lerp(DIM_TARGET, this.amount * 0.62);
  }

  dim(amount: number): void {
    this.amount = amount;
    const k = amount * 0.62;
    for (const { mat, base } of this.entries) mat.color.copy(base).lerp(DIM_TARGET, k);
    for (const { uDim } of this.vertexMats) uDim.value = k;
  }

  dispose(): void {
    for (const { mat } of this.entries) mat.dispose();
    for (const { mat } of this.vertexMats) mat.dispose();
  }
}

/** 깜빡임: 대부분 1, 몇 초에 한 번 잠깐 0 에 가깝게. */
function blink(t: number, offset: number): number {
  const phase = (t + offset) % 4.3;
  return phase < 0.13 ? 0.12 : 1;
}

// ── Clawd ────────────────────────────────────────────────────────────────────────────────────────
// 상태줄 로고의 42×42 격자: 몸통 x8..34 y11..27, 팔 y19..23, 다리 y27..31, 눈 y14.6..19.2.
// 20px = 1 단위로 옮긴다.

const CLAWD_LEG_H = 0.27;
const CLAWD_BODY_W = 1.3;
const CLAWD_BODY_H = 0.8;
const CLAWD_BODY_D = 0.86;
const CLAWD_LEG_X = [-0.5875, -0.3875, 0.3875, 0.5875] as const;

interface ClawdGeos {
  /** 몸통과 윗면 하이라이트 띠(cap)를 꼭짓점 색으로 합친 공유 지오메트리. */
  torso: THREE.BufferGeometry;
  arm: THREE.BufferGeometry;
  legA: THREE.BufferGeometry;
  legB: THREE.BufferGeometry;
  eyes: THREE.BufferGeometry;
  glints: THREE.BufferGeometry;
  visor?: THREE.BufferGeometry;
  prompt?: THREE.BufferGeometry;
  spark?: THREE.BufferGeometry;
}

let clawdGeosCache: ClawdGeos | undefined;

/** 여러 임시 지오메트리를 하나로 합치고 원본을 정리한다. 모든 같은 종 캐릭터가 공유해 장당 그리기 호출과 버퍼를 아낀다. */
function mergeOwned(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return merged;
}

function clawdGeos(): ClawdGeos {
  if (clawdGeosCache) return clawdGeosCache;
  // 다리 1·3 과 2·4 는 걷기·웅크리기 높이·비율이 항상 같아 쌍마다 한 덩어리로 합쳐 그린다.
  const pair = (indices: readonly [number, number], z: number): THREE.BufferGeometry =>
    mergeOwned(indices.map((idx) => new THREE.BoxGeometry(0.13, CLAWD_LEG_H + 0.04, 0.13).translate(CLAWD_LEG_X[idx]!, 0, z)));
  // 몸통과 윗면의 밝은 베벨 띠(cap)는 항상 함께 움직이므로 꼭짓점 색으로 합쳐 그리기 호출을 절반으로 줄인다.
  const torso = fillVertexColor(new THREE.BoxGeometry(CLAWD_BODY_W, CLAWD_BODY_H, CLAWD_BODY_D).translate(0, CLAWD_BODY_H / 2, 0), "#D77757");
  const cap = fillVertexColor(new THREE.BoxGeometry(CLAWD_BODY_W - 0.14, 0.05, CLAWD_BODY_D - 0.14).translate(0, CLAWD_BODY_H + 0.012, 0), "#F09676");
  clawdGeosCache = {
    torso: mergeOwned([torso, cap]),
    arm: new THREE.BoxGeometry(0.22, 0.2, 0.32),
    legA: pair([0, 2], 0.2),
    legB: pair([1, 3], -0.2),
    eyes: mergeOwned([-1, 1].map((side) => new THREE.BoxGeometry(0.14, 0.23, 0.04).translate(side * 0.39, 0, 0))),
    glints: mergeOwned([-1, 1].map((side) => new THREE.BoxGeometry(0.05, 0.05, 0.02).translate(side * 0.39 - 0.035, 0.07, 0.025))),
  };
  return clawdGeosCache;
}

function clawdFaceGeos(): { visor: THREE.BufferGeometry; prompt: THREE.BufferGeometry } {
  const g = clawdGeos();
  if (!g.visor) g.visor = new THREE.BoxGeometry(CLAWD_BODY_W + 0.03, 0.39, CLAWD_BODY_D + 0.03);
  if (!g.prompt) {
    const strokes = [-1, 1].map((side) => new THREE.BoxGeometry(0.22, 0.09, 0.04).rotateZ(side * -0.524).translate(-0.33, side * 0.055, 0));
    g.prompt = mergeOwned([...strokes, new THREE.BoxGeometry(0.29, 0.11, 0.04).translate(0.315, -0.095, 0)]);
  }
  return { visor: g.visor, prompt: g.prompt };
}

function clawdSparkGeo(): THREE.BufferGeometry {
  const g = clawdGeos();
  if (g.spark) return g.spark;
  // 타일 로고의 네 갈래 별 둘(큰 것과 곁의 작은 것). 납작한 별 두 장을 엇갈려 세워, 돌아도 어느 쪽에서나 별로 보인다.
  const R = 0.2;
  const r = 0.06;
  const shape = new THREE.Shape([[0, R], [r, r], [R, 0], [r, -r], [0, -R], [-r, -r], [-R, 0], [-r, r]].map(([x, y]) => new THREE.Vector2(x, y)));
  // 엇갈린 두 장은 한 덩어리로 합쳐 별 하나를 한 번에 그린다.
  const blade = new THREE.ExtrudeGeometry(shape, { depth: 0.05, bevelEnabled: false }).translate(0, 0, -0.025);
  const crossed = blade.clone().rotateY(Math.PI / 2);
  g.spark = mergeOwned([blade, crossed]);
  return g.spark;
}

function clawd(seed: number, lite = false): Rig {
  const paint = new Paint();
  const geos = clawdGeos();
  const group = new THREE.Group();
  const root = new THREE.Group();
  group.add(root);

  const LEG_H = CLAWD_LEG_H;
  const BODY_W = CLAWD_BODY_W;
  const BODY_H = CLAWD_BODY_H;
  const BODY_D = CLAWD_BODY_D;

  const bodyMat = paint.vertexMat();
  const armMat = paint.mat("#C4603F");
  const legMat = paint.mat("#9C4128");
  const eyeMat = paint.mat("#0B0B0E", { roughness: 0.35 });
  const glintMat = lite ? undefined : paint.mat("#FFF5EE", { roughness: 0.3, emissive: "#FFF5EE", emissiveIntensity: 0.25 });

  const body = new THREE.Group();
  body.position.y = LEG_H;
  root.add(body);

  // 몸통과 윗면 베벨 띠(cap)가 합쳐진 단일 메시(원점은 body 기준).
  const torso = new THREE.Mesh(geos.torso, bodyMat);
  torso.castShadow = !lite;
  body.add(torso);

  const arms: THREE.Group[] = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * (BODY_W / 2 + 0.09), 0.3, 0);
    const mesh = new THREE.Mesh(geos.arm, armMat);
    mesh.castShadow = !lite;
    arm.add(mesh);
    body.add(arm);
    arms.push(arm);
  }

  const eyes = new THREE.Group();
  eyes.position.set(0, 0.505, BODY_D / 2 + 0.012);
  const plain = new THREE.Group();
  eyes.add(plain);
  // Code Mode 의 얼굴: 로고(logos.ts 의 CLAWD_CODE)처럼 눈높이에 어두운 띠를 두르고 그 앞에 `>` 와 `_` 를 밝힌다.
  // 띠는 몸을 한 바퀴 돌아, 뒤돌아 있거나 멀리서 내려다볼 때도 구분된다. 글자는 눈과 한 묶음이라 같이 깜빡인다.
  // Code Mode 주민에게만 만든다. `>` 두 획과 `_` 는 한 덩어리로 합쳐 한 번에 그린다 — 띠와 글자 둘이 눈 넷을 대신해 그리기가 오히려 준다.
  let face: { visor: THREE.Mesh; prompt: THREE.Mesh } | undefined;
  const faceOf = (): { visor: THREE.Mesh; prompt: THREE.Mesh } => {
    if (face) return face;
    const fg = clawdFaceGeos();
    const visor = new THREE.Mesh(fg.visor, paint.mat("#15171E", { roughness: 0.5 }));
    visor.position.y = 0.495;
    body.add(visor);
    const prompt = new THREE.Mesh(fg.prompt, paint.mat("#7DF5C0", { roughness: 0.4, emissive: "#7DF5C0", emissiveIntensity: 0.55 }));
    prompt.position.set(0, -0.01, 0.012);
    eyes.add(prompt);
    face = { visor, prompt };
    return face;
  };
  const eyeMesh = new THREE.Mesh(geos.eyes, eyeMat);
  plain.add(eyeMesh);
  if (glintMat) plain.add(new THREE.Mesh(geos.glints, glintMat));
  body.add(eyes);

  // 다리 4개(1·3 과 2·4 쌍으로 병합): 로고와 같은 x 위치에 앞뒤로 엇갈려 서서 번갈아 걷는다.
  const legA = new THREE.Mesh(geos.legA, legMat);
  legA.castShadow = !lite;
  legA.position.y = LEG_H / 2;
  const legB = new THREE.Mesh(geos.legB, legMat);
  legB.castShadow = !lite;
  legB.position.y = LEG_H / 2;
  root.add(legA, legB);

  // 모델 계열은 체급과 빠르기로 가른다(타일 로고 logos.ts 와 같은 규칙): 작고 재빠른 haiku, 조금 작은 sonnet, 기본 크기의 opus,
  // 가장 크고 느긋한 fable. fable 은 머리 위에 금빛 반짝임이 돈다 — 쓰게 될 때 만든다.
  const BUILD: Record<ClaudeTier, { scale: number; tempo: number }> = {
    haiku: { scale: 0.68, tempo: 1.35 },
    sonnet: { scale: 0.8, tempo: 1.12 },
    opus: { scale: 1, tempo: 1 },
    fable: { scale: 1.15, tempo: 0.88 },
  };
  const SPARK_Y = BODY_H + 0.34;
  let tempo = 1;
  let lastLookKey = "";
  let spark: THREE.Group | undefined;
  const sparkOf = (): THREE.Group => {
    if (spark) return spark;
    const geo = clawdSparkGeo();
    const star = (mat: THREE.Material, size: number, x: number, y: number): THREE.Mesh => {
      const made = new THREE.Mesh(geo, mat);
      made.scale.setScalar(size);
      made.position.set(x, y, 0);
      return made;
    };
    spark = new THREE.Group();
    spark.add(
      star(paint.mat("#FFD766", { roughness: 0.35, emissive: "#FFC93C", emissiveIntensity: 0.6 }), 1, 0, 0),
      star(paint.mat("#FFE9A6", { roughness: 0.35, emissive: "#FFD766", emissiveIntensity: 0.6 }), 0.42, 0.33, 0.1),
    );
    spark.position.y = SPARK_Y;
    body.add(spark);
    return spark;
  };
  const BASE_HEIGHT = LEG_H + BODY_H + 0.12;

  const rig: Rig = {
    group,
    height: BASE_HEIGHT,
    animate(pose, t) {
      const tt = t * tempo + seed;
      if (spark?.visible) {
        spark.children[0]!.rotation.y = t * 1.6;
        spark.children[1]!.rotation.y = -t * 2.3;
        spark.position.y = SPARK_Y + Math.sin(t * 2.2 + seed) * 0.03;
      }
      let bob = 0;
      let lift = 0;
      let tilt = 0;
      let armL = 0;
      let armR = 0;
      let armY = 0;
      let stepA = 0;
      let stepB = 0;
      let crouch = 0;
      let eyeY = blink(tt, seed);

      if (pose === "walk") {
        const p = tt * 10.5;
        stepA = Math.max(0, Math.sin(p)) * 0.1;
        stepB = Math.max(0, Math.sin(p + Math.PI)) * 0.1;
        bob = Math.abs(Math.sin(p)) * 0.035;
        tilt = Math.sin(p) * 0.035;
        armL = Math.sin(p) * 0.5;
        armR = -Math.sin(p) * 0.5;
      } else if (pose === "work") {
        // 망치질: 오른팔이 크게 오르내리고 몸이 박자에 맞춰 눌린다.
        const p = tt * 9;
        armR = -1.1 + Math.sin(p) * 0.75;
        armL = -0.25 + Math.sin(p * 0.5) * 0.12;
        bob = Math.max(0, -Math.sin(p)) * 0.045;
        tilt = Math.sin(p * 0.5) * 0.02;
      } else if (pose === "cheer") {
        const p = tt * 4.2;
        lift = Math.abs(Math.sin(p)) * 0.34;
        armY = 0.26 + Math.sin(tt * 9) * 0.05;
        tilt = Math.sin(p) * 0.05;
        stepA = stepB = lift > 0.05 ? 0.06 : 0;
      } else if (pose === "alert") {
        const p = tt * 7.5;
        lift = Math.abs(Math.sin(p)) * 0.2;
        tilt = Math.sin(tt * 15) * 0.07;
        armY = 0.3;
      } else if (pose === "sleep") {
        crouch = 1;
        bob = Math.sin(tt * 1.4) * 0.012;
        eyeY = 0.12;
      } else {
        bob = Math.sin(tt * 1.8) * 0.012;
        armL = armR = Math.sin(tt * 1.8) * 0.05;
      }

      root.position.y = lift;
      root.rotation.z = tilt;
      body.position.y = LEG_H * (1 - crouch * 0.62) + bob;
      arms[0]!.rotation.x = armL;
      arms[1]!.rotation.x = armR;
      arms[0]!.position.y = arms[1]!.position.y = 0.3 + armY;
      eyes.scale.y = eyeY;
      const legScale = 1 - crouch * 0.6;
      const legBaseY = (LEG_H / 2) * legScale;
      legA.scale.y = legB.scale.y = legScale;
      legA.position.y = legBaseY + stepA;
      legB.position.y = legBaseY + stepB;
    },
    setDim: (a) => paint.dim(a),
    setLook(look) {
      const code = look.codeMode === true;
      const tier = claudeTier(look.model);
      const key = `${code ? 1 : 0}|${tier ?? "opus"}`;
      if (key === lastLookKey) return;
      lastLookKey = key;
      plain.visible = !code;
      if (code) faceOf().visor.visible = faceOf().prompt.visible = true;
      else if (face) face.visor.visible = face.prompt.visible = false;
      const build = BUILD[tier ?? "opus"];
      tempo = build.tempo;
      root.scale.setScalar(build.scale);
      if (tier === "fable") sparkOf().visible = true;
      else if (spark) spark.visible = false;
      rig.height = (BASE_HEIGHT + (tier === "fable" ? 0.5 : 0)) * build.scale;
    },
    dispose: () => paint.dispose(),
  };
  return rig;
}

// ── Antigravity ──────────────────────────────────────────────────────────────────────────────────

const AGY_ARCH_PATH =
  "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";

interface AgyBlob {
  x: number;
  y: number;
  r: number;
  color: THREE.Color;
  alpha: number;
}

interface AgyTheme {
  scale: number;
  tempo: number;
  moteCount: number;
  base: THREE.Color;
  blobs: readonly AgyBlob[];
  mote: string;
  moteEmissive: string;
  roughness: number;
  metalness: number;
  emissive: string;
  emissiveIntensity: number;
}

type AgyThemeKey = "default" | AgyTier;

const blob = (x: number, y: number, r: number, hex: string, alpha: number): AgyBlob => ({ x, y, r, color: new THREE.Color(hex), alpha });

// Gemini 4 원소 체급(빠름→깊음: flash < hydrogen < argon < neon < carbon)과 기본 Google 4색 아치.
// 타일 로고(logos.ts)와 같은 색감·체급·장식 규칙을 쓴다.
const AGY_THEMES: Record<AgyThemeKey, AgyTheme> = {
  default: {
    scale: 1,
    tempo: 1,
    moteCount: 3,
    base: new THREE.Color("#4285F4"),
    blobs: [
      blob(31, 71, 28, "#34A853", 0.95),
      blob(37, 50, 27, "#FBBC04", 1),
      blob(74, 48, 30, "#9358F7", 0.85),
      blob(56, 24, 38, "#EA4335", 1),
    ],
    mote: "#8AB4F8",
    moteEmissive: "#669DF6",
    roughness: 0.34,
    metalness: 0.08,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  flash: {
    scale: 0.68,
    tempo: 1.38,
    moteCount: 2,
    base: new THREE.Color("#F59E0B"),
    blobs: [blob(31, 71, 30, "#FDE047", 0.96), blob(56, 24, 36, "#FB7185", 0.85), blob(76, 58, 30, "#38BDF8", 0.84)],
    mote: "#FDE047",
    moteEmissive: "#F59E0B",
    roughness: 0.34,
    metalness: 0.08,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  hydrogen: {
    scale: 0.78,
    tempo: 1.22,
    moteCount: 2,
    base: new THREE.Color("#38BDF8"),
    blobs: [blob(56, 24, 42, "#F0F9FF", 0.96), blob(32, 66, 32, "#67E8F9", 0.94), blob(76, 56, 30, "#93C5FD", 0.85)],
    mote: "#CFFAFE",
    moteEmissive: "#22D3EE",
    roughness: 0.32,
    metalness: 0.08,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  helium: {
    scale: 0.84,
    tempo: 1.15,
    moteCount: 2,
    base: new THREE.Color("#0D9488"),
    blobs: [blob(56, 24, 42, "#A7F3D0", 0.96), blob(32, 66, 32, "#2DD4BF", 0.94), blob(76, 56, 30, "#38BDF8", 0.85)],
    mote: "#99F6E4",
    moteEmissive: "#2DD4BF",
    roughness: 0.32,
    metalness: 0.08,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  argon: {
    scale: 0.9,
    tempo: 1.08,
    moteCount: 3,
    base: new THREE.Color("#5B5CF6"),
    blobs: [blob(32, 68, 30, "#818CF8", 0.95), blob(56, 24, 38, "#C084FC", 0.92), blob(74, 54, 30, "#60A5FA", 0.88)],
    mote: "#C4B5FD",
    moteEmissive: "#8B5CF6",
    roughness: 0.34,
    metalness: 0.08,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  neon: {
    scale: 1,
    tempo: 1,
    moteCount: 3,
    base: new THREE.Color("#2563EB"),
    blobs: [blob(30, 70, 32, "#22D3EE", 0.98), blob(56, 24, 38, "#F43F5E", 0.92), blob(76, 46, 32, "#D946EF", 0.92)],
    mote: "#38BDF8",
    moteEmissive: "#E879F9",
    roughness: 0.32,
    metalness: 0.1,
    emissive: "#000000",
    emissiveIntensity: 0,
  },
  // 최상위 심층 추론(Fable 대응): 밤 배경(#161B33)에서도 윤곽이 또렷하도록 실버-슬레이트 광택 + 상단 앰버 골드.
  carbon: {
    scale: 1.15,
    tempo: 0.86,
    moteCount: 3,
    base: new THREE.Color("#56637A"),
    blobs: [
      blob(30, 72, 34, "#7B8CA8", 0.92),
      blob(74, 64, 30, "#3B4659", 0.85),
      blob(56, 23, 42, "#F59E0B", 0.96),
      blob(56, 16, 22, "#FDE68A", 0.88),
    ],
    mote: "#FDE68A",
    moteEmissive: "#F59E0B",
    roughness: 0.24,
    metalness: 0.28,
    emissive: "#2B2418",
    emissiveIntensity: 0.35,
  },
};

const AGY_SCALE = 1.25 / 78;
// 궤도는 허리 높이에 둔다 — 카메라가 내려다보므로 앞쪽이 눈 아래로 내려와 얼굴을 가리지 않는다.
const AGY_ORBIT_R = 0.7;
const AGY_ORBIT_Y = 0.72;

let agyBaseArch: THREE.BufferGeometry | undefined;
const agyArchGeos = new Map<AgyThemeKey, THREE.BufferGeometry>();

/** 아치 압출을 앱 수명 동안 한 번만 만들고, 원소별 정점 색 지오메트리는 처음 쓸 때만 복제해 공유한다. */
function agyGeometry(key: AgyThemeKey = "default"): THREE.BufferGeometry {
  const hit = agyArchGeos.get(key);
  if (hit) return hit;
  if (!agyBaseArch) {
    const svg = new SVGLoader().parse(`<svg xmlns="http://www.w3.org/2000/svg"><path d="${AGY_ARCH_PATH}"/></svg>`);
    const shapes = svg.paths.flatMap((p) => SVGLoader.createShapes(p));
    const base = new THREE.ExtrudeGeometry(shapes, {
      depth: 15,
      bevelEnabled: true,
      bevelThickness: 3.2,
      bevelSize: 2.6,
      bevelSegments: 3,
      curveSegments: 18,
    });
    // SVG 는 y 가 아래로 자란다 — x 축으로 반 바퀴 돌려 세우고(면 방향이 뒤집히지 않는다) 발밑을 원점에 맞춘다.
    base.translate(-56, -96, -7.5);
    base.rotateX(Math.PI);
    base.scale(AGY_SCALE, AGY_SCALE, AGY_SCALE);
    base.computeVertexNormals();
    agyBaseArch = base;
  }
  const geo = agyBaseArch.clone();
  const theme = AGY_THEMES[key];
  const pos = geo.getAttribute("position");
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i += 1) {
    // 변환된 3D 좌표를 SVG 원좌표로 되돌려 방사형 그라디언트 거리를 잰다.
    const sx = pos.getX(i) / AGY_SCALE + 56;
    const sy = 96 - pos.getY(i) / AGY_SCALE;
    c.copy(theme.base);
    for (const b of theme.blobs) {
      const d = Math.hypot(sx - b.x, sy - b.y) / b.r;
      if (d < 1) c.lerp(b.color, b.alpha * (1 - d) ** 0.85);
    }
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  agyArchGeos.set(key, geo);
  return geo;
}

function agyPoint(x: number, y: number, z: number): THREE.Vector3 {
  return new THREE.Vector3((x - 56) * AGY_SCALE, (96 - y) * AGY_SCALE, z * AGY_SCALE);
}

interface AgyPartGeos {
  eyes: THREE.BufferGeometry;
  pupils: THREE.BufferGeometry;
  mote: THREE.BufferGeometry;
}
let agyPartGeosCache: AgyPartGeos | undefined;

function agyPartGeos(): AgyPartGeos {
  if (agyPartGeosCache) return agyPartGeosCache;
  const xs = [49.5, 62.5];
  // 눈은 y = 0 을 눈높이 피벗으로 생성해 eyes.scale.y 축소 시 제자리에서 감기게 한다.
  agyPartGeosCache = {
    eyes: mergeOwned(xs.map((x) => { const at = agyPoint(x, 37, 11.2); return new THREE.SphereGeometry(0.062, 12, 10).translate(at.x, 0, at.z); })),
    pupils: mergeOwned(xs.map((x) => { const at = agyPoint(x, 37, 11.2); return new THREE.SphereGeometry(0.034, 10, 8).translate(at.x, 0, at.z + 0.04); })),
    mote: new THREE.SphereGeometry(0.045, 8, 6),
  };
  return agyPartGeosCache;
}

const agyOrbitGeos = new Map<AgyThemeKey, THREE.BufferGeometry>();

/**
 * Orchestrator 의 궤도(orbit.ts): 구슬 둘과 그 꼬리를 꼭짓점 색으로 한 덩어리에 담는다 — 통째로 돌리기만 하면 되고 그리기도 한 번이다.
 * 각도는 오른쪽(+x)에서 앞(+z)으로 잰다. y 축으로 돌리면 각도가 줄어 구슬이 앞장서고 꼬리가 따라온다.
 */
function agyOrbitGeometry(key: AgyThemeKey): THREE.BufferGeometry {
  const hit = agyOrbitGeos.get(key);
  if (hit) return hit;
  const ALONG = 28;
  const AROUND = 6;
  const paint = ORBIT_PAINTS[key];
  const deep = new THREE.Color(paint.deep);
  const band = new THREE.Color(paint.band);
  const light = new THREE.Color(paint.light);
  const c = new THREE.Color();
  const parts: THREE.BufferGeometry[] = [];
  COMETS.forEach((comet, which) => {
    const position: number[] = [];
    const normal: number[] = [];
    const color: number[] = [];
    const index: number[] = [];
    for (let i = 0; i <= ALONG; i += 1) {
      const u = 1 - i / ALONG;
      const a = comet.head + (1 - u) * comet.sweep;
      const r = 0.047 * comet.size ** 0.5 * cometTaper(u);
      // 꼬리 끝은 그늘진 색, 가운데는 제 색, 구슬 가까이는 빛을 머금은 색.
      if (u < 0.5) c.copy(deep).lerp(band, u * 2);
      else c.copy(band).lerp(light, (u - 0.5) * 0.4);
      for (let j = 0; j < AROUND; j += 1) {
        const p = (j / AROUND) * Math.PI * 2;
        const out = Math.cos(p);
        const up = Math.sin(p);
        position.push(Math.cos(a) * (AGY_ORBIT_R + out * r), up * r, Math.sin(a) * (AGY_ORBIT_R + out * r));
        normal.push(Math.cos(a) * out, up, Math.sin(a) * out);
        color.push(c.r, c.g, c.b);
        if (i === ALONG) continue;
        const next = (j + 1) % AROUND;
        const at = i * AROUND;
        index.push(at + j, at + next, at + AROUND + j, at + next, at + AROUND + next, at + AROUND + j);
      }
    }
    const tail = new THREE.BufferGeometry();
    tail.setAttribute("position", new THREE.Float32BufferAttribute(position, 3));
    tail.setAttribute("normal", new THREE.Float32BufferAttribute(normal, 3));
    tail.setAttribute("color", new THREE.Float32BufferAttribute(color, 3));
    tail.setIndex(index);
    const pearl = fillVertexColor(new THREE.SphereGeometry(0.115 * comet.size, 12, 10), paint.pearls[which]!);
    pearl.deleteAttribute("uv");
    pearl.translate(Math.cos(comet.head) * AGY_ORBIT_R, 0, Math.sin(comet.head) * AGY_ORBIT_R);
    parts.push(tail, pearl);
  });
  const geo = mergeOwned(parts);
  agyOrbitGeos.set(key, geo);
  return geo;
}

function antigravity(seed: number, lite = false): Rig {
  const paint = new Paint();
  const partGeos = agyPartGeos();
  const group = new THREE.Group();
  const root = new THREE.Group();
  group.add(root);

  const archMat = paint.vertexMat({ flatShading: false, roughness: 0.34, metalness: 0.08 });
  const arch = new THREE.Mesh(agyGeometry("default"), archMat);
  arch.castShadow = !lite;
  root.add(arch);

  const eyeMat = paint.mat("#FFFFFF", { roughness: 0.3, flatShading: false });
  const pupilMat = paint.mat("#16233F", { roughness: 0.3, flatShading: false });
  const eyes = new THREE.Group();
  eyes.position.y = agyPoint(49.5, 37, 11.2).y;
  eyes.add(new THREE.Mesh(partGeos.eyes, eyeMat), new THREE.Mesh(partGeos.pupils, pupilMat));
  root.add(eyes);

  // 반중력 광입자: 아치 아래에서 떠오르며 사라진다. 경량 팔로워에서는 미세 입자를 생략해 드로우콜을 아낀다.
  const moteMat = lite ? undefined : paint.mat("#8AB4F8", { emissive: "#669DF6", emissiveIntensity: 1.4, flatShading: false });
  const motes = moteMat
    ? [0, 1, 2].map((i) => {
        const mote = new THREE.Mesh(partGeos.mote, moteMat);
        mote.userData.phase = i / 3;
        mote.userData.x = (i - 1) * 0.16;
        group.add(mote);
        return mote;
      })
    : [];

  // Carbon 최상위 체급의 금빛 쌍별과 Orchestrator 의 궤도(구슬 둘과 꼬리) — 해당 모델 주민에게만 지연 생성해 일반 AGY 드로우콜을 늘리지 않는다.
  const SPARK_Y = 1.44;
  let scale = 1;
  let tempo = 1;
  let moteCount = 3;
  let dimAmount = 0;
  let baseEmissive = 0;
  let lastLookKey = "";
  let spark: THREE.Group | undefined;
  const sparkOf = (): THREE.Group => {
    if (spark) return spark;
    const geo = clawdSparkGeo();
    const star = (mat: THREE.Material, size: number, x: number, y: number): THREE.Mesh => {
      const made = new THREE.Mesh(geo, mat);
      made.scale.setScalar(size);
      made.position.set(x, y, 0);
      return made;
    };
    spark = new THREE.Group();
    spark.add(
      star(paint.mat("#FFD766", { roughness: 0.3, emissive: "#FFC93C", emissiveIntensity: 0.68 }), 1, 0, 0),
      star(paint.mat("#FFF0B3", { roughness: 0.3, emissive: "#FFD766", emissiveIntensity: 0.72 }), 0.46, 0.32, 0.1),
    );
    spark.position.y = SPARK_Y;
    root.add(spark);
    return spark;
  };

  // 기울기는 바깥 묶음이, 도는 것은 안쪽 메시가 맡는다 — 한 번에 돌리면 기울기까지 함께 돌아 버린다.
  let orbit: { tilt: THREE.Group; mesh: THREE.Mesh } | undefined;
  let orbitAt = 0;
  const orbitOf = (tierKey: AgyThemeKey) => {
    if (orbit) return orbit;
    const mat = paint.vertexMat({ flatShading: false, roughness: 0.3, metalness: 0.1 }, 0.42);
    const mesh = new THREE.Mesh(agyOrbitGeometry(tierKey), mat);
    mesh.rotation.y = seed;
    const tilt = new THREE.Group();
    tilt.position.y = AGY_ORBIT_Y;
    tilt.add(mesh);
    root.add(tilt);
    orbit = { tilt, mesh };
    return orbit;
  };

  // Twin 모드의 뒤쪽 쌍둥이 아치 — 해당 주민에게만 지연 생성하고 기존 지오메트리를 공유하며 그림자 패스는 생략한다.
  let twinArch: THREE.Mesh | undefined;
  const twinOf = (): THREE.Mesh => {
    if (twinArch) return twinArch;
    const twinMat = paint.vertexMat({
      flatShading: false,
      roughness: 0.34,
      metalness: 0.08,
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
    });
    twinArch = new THREE.Mesh(agyGeometry("default"), twinMat);
    twinArch.position.set(0.22, 0.08, -0.22);
    twinArch.scale.setScalar(0.86);
    root.add(twinArch);
    return twinArch;
  };

  const rig: Rig = {
    group,
    height: 1.25 + 0.42,
    animate(pose, t) {
      const tt = t * tempo + seed;
      if (spark?.visible) {
        spark.children[0]!.rotation.y = t * 1.6;
        spark.children[1]!.rotation.y = -t * 2.3;
        spark.position.y = SPARK_Y + Math.sin(t * 2.2 + seed) * 0.035;
      }
      if (orbit?.tilt.visible) {
        // 빠르기를 시각에 곱하면 자세가 바뀔 때 구슬이 딴 자리로 튄다 — 흐른 만큼만 더해 간다.
        const speed = pose === "sleep" ? 0.25 : pose === "work" ? 2.3 : pose === "cheer" ? 3.2 : 1.05;
        orbit.mesh.rotation.y = (orbit.mesh.rotation.y + Math.min(0.5, Math.max(0, t - orbitAt)) * speed) % (Math.PI * 2);
        orbitAt = t;
        orbit.tilt.rotation.z = ORBIT_TILT + Math.sin(t * 0.8 + seed) * 0.045;
      }
      let hover = 0.2 + Math.sin(tt * 1.75) * 0.06;
      let pitch = 0;
      let roll = 0;
      let yaw = 0;
      let eyeY = blink(tt, seed);
      let moteSpeed = 0.35;

      if (pose === "walk") {
        pitch = 0.2;
        hover = 0.24 + Math.sin(tt * 6) * 0.04;
        moteSpeed = 1.1;
      } else if (pose === "work") {
        yaw = Math.sin(tt * 3.2) * 0.55;
        hover = 0.22 + Math.abs(Math.sin(tt * 6.4)) * 0.07;
        moteSpeed = 1.5;
      } else if (pose === "cheer") {
        yaw = tt * 5.5;
        hover = 0.3 + Math.abs(Math.sin(tt * 4.2)) * 0.3;
        moteSpeed = 1.8;
      } else if (pose === "alert") {
        roll = Math.sin(tt * 15) * 0.13;
        hover = 0.24 + Math.abs(Math.sin(tt * 7.5)) * 0.18;
        moteSpeed = 1.2;
      } else if (pose === "sleep") {
        hover = 0.03;
        roll = 0.16;
        eyeY = 0.12;
        moteSpeed = 0;
      }

      root.position.y = hover;
      root.rotation.set(pitch, yaw, roll);
      eyes.scale.y = eyeY;
      for (let i = 0; i < motes.length; i += 1) {
        const mote = motes[i]!;
        if (moteSpeed === 0 || i >= moteCount) {
          mote.visible = false;
          continue;
        }
        mote.visible = true;
        const life = (tt * moteSpeed * 0.5 + (mote.userData.phase as number)) % 1;
        mote.position.set(mote.userData.x as number, life * 0.55 * scale, 0);
        mote.scale.setScalar(Math.sin(life * Math.PI) * scale);
      }
    },
    setDim(a) {
      dimAmount = a;
      paint.dim(a);
      if (baseEmissive > 0) archMat.emissiveIntensity = baseEmissive * (1 - a * 0.7);
    },
    setLook(look) {
      const { tier, orchestrator } = agyLook(look.model, look.orchestrator);
      const tierKey: AgyThemeKey = tier ?? "default";
      const isTwin = look.twin === true;
      const key = `${tierKey}|${orchestrator ? 1 : 0}|${isTwin ? 1 : 0}`;
      if (key === lastLookKey) return;
      lastLookKey = key;

      const theme = AGY_THEMES[tierKey];
      arch.geometry = agyGeometry(tierKey);
      archMat.roughness = theme.roughness;
      archMat.metalness = theme.metalness;
      archMat.emissive.set(theme.emissive);
      baseEmissive = theme.emissiveIntensity;
      archMat.emissiveIntensity = baseEmissive * (1 - dimAmount * 0.7);

      if (moteMat) {
        paint.recolor(moteMat, theme.mote);
        moteMat.emissive.set(theme.moteEmissive);
      }
      moteCount = theme.moteCount;
      for (let i = 0; i < motes.length; i += 1) {
        motes[i]!.userData.x = moteCount === 2 ? (i === 0 ? -0.14 : 0.14) : (i - 1) * 0.16;
        motes[i]!.userData.phase = i / moteCount;
      }

      scale = theme.scale;
      tempo = theme.tempo;
      root.scale.setScalar(scale);

      const isCarbon = tier === "carbon";
      if (isCarbon) sparkOf().visible = true;
      else if (spark) spark.visible = false;

      if (orchestrator) {
        const o = orbitOf(tierKey);
        o.tilt.visible = true;
        o.mesh.geometry = agyOrbitGeometry(tierKey);
      } else if (orbit) {
        orbit.tilt.visible = false;
      }

      if (isTwin) {
        const tw = twinOf();
        tw.visible = true;
        tw.geometry = agyGeometry(tierKey);
      } else if (twinArch) {
        twinArch.visible = false;
      }

      rig.height = (1.25 + (isCarbon ? 0.48 : 0)) * scale + 0.42;
    },
    dispose: () => paint.dispose(),
  };
  return rig;
}

// ── 그 밖의 벤더: 브랜드 마크를 얼굴에 띄운 로봇 ───────────────────────────────────────────────────

function faceTexture(brand: Brand): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = brand.bg;
  ctx.fillRect(0, 0, size, size);
  const scale = (size * 0.62) / 24;
  ctx.translate(size / 2, size / 2);
  ctx.scale(scale, scale);
  ctx.translate(-12, -12);
  const path = new Path2D(brand.d ?? "");
  let paintStyle: string | CanvasGradient = brand.fg;
  if (brand.grad) {
    const g = ctx.createLinearGradient(0, 0, 24, 24);
    brand.grad.forEach((stop, i) => g.addColorStop(i / (brand.grad!.length - 1), stop));
    paintStyle = g;
  }
  if (brand.mode === "stroke") {
    ctx.strokeStyle = paintStyle;
    ctx.lineWidth = 2;
    ctx.stroke(path);
  } else {
    ctx.fillStyle = paintStyle;
    ctx.fill(path);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

const robotFaceMats = new Map<string, THREE.MeshBasicMaterial>();
interface RobotGeos {
  leg: THREE.BufferGeometry;
  torso: THREE.BufferGeometry;
  skull: THREE.BufferGeometry;
  face: THREE.BufferGeometry;
  antenna: THREE.BufferGeometry;
  bulb: THREE.BufferGeometry;
  arm: THREE.BufferGeometry;
}
let robotGeosCache: RobotGeos | undefined;
const ROBOT_LEG_H = 0.22;

function robotGeos(): RobotGeos {
  if (robotGeosCache) return robotGeosCache;
  robotGeosCache = {
    leg: new THREE.BoxGeometry(0.16, ROBOT_LEG_H + 0.04, 0.18),
    torso: new THREE.BoxGeometry(0.66, 0.42, 0.5),
    skull: new THREE.BoxGeometry(0.96, 0.7, 0.72),
    face: new THREE.PlaneGeometry(0.6, 0.6),
    antenna: new THREE.BoxGeometry(0.04, 0.2, 0.04),
    bulb: new THREE.SphereGeometry(0.07, 10, 8),
    arm: new THREE.BoxGeometry(0.14, 0.34, 0.16),
  };
  return robotGeosCache;
}

function robotFaceMat(vendor: string, brand: Brand): THREE.MeshBasicMaterial {
  const key = brandKey(vendor);
  let mat = robotFaceMats.get(key);
  if (!mat) {
    mat = new THREE.MeshBasicMaterial({ map: faceTexture(brand) });
    robotFaceMats.set(key, mat);
  }
  return mat;
}

function robot(vendor: string, seed: number, lite = false): Rig {
  const brand = brandFor(vendor);
  const paint = new Paint();
  const geos = robotGeos();
  const group = new THREE.Group();
  const root = new THREE.Group();
  group.add(root);

  // 검정 계열 브랜드는 껍데기까지 검게 칠하면 밤 장면에서 사라진다 — 껍데기는 은빛으로 두고
  // 브랜드 색은 얼굴 화면에만 쓴다. 흰 브랜드는 반대로 살짝 눌러 하늘에 묻히지 않게 한다.
  const shell = new THREE.Color(brand.bg);
  const hsl = { h: 0, s: 0, l: 0 };
  shell.getHSL(hsl);
  if (hsl.l < 0.16) shell.set("#D5D9E4");
  else if (hsl.l > 0.9) shell.setHSL(hsl.h, hsl.s, 0.84);
  const shellHex = `#${shell.getHexString()}`;
  const accent = brand.accent ?? "#C9D1E3";

  const LEG_H = ROBOT_LEG_H;
  const shellMat = paint.mat(shellHex, { roughness: 0.55 });
  const jointMat = paint.mat("#3A4052");
  const accentMat = paint.mat(accent, { emissive: accent, emissiveIntensity: 0.9 });

  const legL = new THREE.Mesh(geos.leg, jointMat);
  legL.castShadow = !lite;
  legL.position.set(-0.2, LEG_H / 2, 0);
  const legR = new THREE.Mesh(geos.leg, jointMat);
  legR.castShadow = !lite;
  legR.position.set(0.2, LEG_H / 2, 0);
  root.add(legL, legR);

  const body = new THREE.Group();
  body.position.y = LEG_H;
  root.add(body);
  const torso = new THREE.Mesh(geos.torso, shellMat);
  torso.castShadow = !lite;
  torso.position.y = 0.21;
  body.add(torso);

  const head = new THREE.Group();
  head.position.y = 0.46;
  body.add(head);
  const skull = new THREE.Mesh(geos.skull, shellMat);
  skull.castShadow = !lite;
  skull.position.y = 0.35;
  head.add(skull);
  const face = new THREE.Mesh(geos.face, robotFaceMat(vendor, brand));
  face.position.set(0, 0.35, 0.365);
  head.add(face);
  const antenna = new THREE.Mesh(geos.antenna, jointMat);
  antenna.castShadow = !lite;
  antenna.position.y = 0.8;
  const bulb = new THREE.Mesh(geos.bulb, accentMat);
  bulb.position.y = 0.94;
  head.add(antenna, bulb);

  const arms = [-1, 1].map((side) => {
    const arm = new THREE.Group();
    arm.position.set(side * 0.42, 0.34, 0);
    const mesh = new THREE.Mesh(geos.arm, jointMat);
    mesh.castShadow = !lite;
    mesh.position.y = -0.13;
    arm.add(mesh);
    body.add(arm);
    return arm;
  });

  return {
    group,
    height: LEG_H + 0.46 + 0.7 + 0.38,
    animate(pose, t) {
      const tt = t + seed;
      let lift = 0;
      let bob = Math.sin(tt * 1.8) * 0.012;
      let tilt = 0;
      let armL = 0;
      let armR = 0;
      let armRoll = 0;
      let stepA = 0;
      let stepB = 0;
      let nod = 0;
      let crouch = 0;
      let glow = 0.9;

      if (pose === "walk") {
        const p = tt * 10;
        stepA = Math.max(0, Math.sin(p)) * 0.09;
        stepB = Math.max(0, Math.sin(p + Math.PI)) * 0.09;
        bob = Math.abs(Math.sin(p)) * 0.03;
        armL = Math.sin(p) * 0.6;
        armR = -Math.sin(p) * 0.6;
      } else if (pose === "work") {
        const p = tt * 9;
        armR = -1.3 + Math.sin(p) * 0.7;
        armL = -0.3;
        nod = 0.12 + Math.sin(p) * 0.05;
        glow = 1.2 + Math.sin(p) * 0.8;
      } else if (pose === "cheer") {
        lift = Math.abs(Math.sin(tt * 4.2)) * 0.32;
        armRoll = 2.5 + Math.sin(tt * 9) * 0.25;
        glow = 2;
      } else if (pose === "alert") {
        lift = Math.abs(Math.sin(tt * 7.5)) * 0.18;
        tilt = Math.sin(tt * 15) * 0.07;
        armRoll = 2.2;
        glow = 1 + Math.sin(tt * 12) * 1;
      } else if (pose === "sleep") {
        crouch = 1;
        nod = 0.3;
        glow = 0.12;
      }

      root.position.y = lift;
      root.rotation.z = tilt;
      body.position.y = LEG_H * (1 - crouch * 0.6) + bob;
      head.rotation.x = nod;
      arms[0]!.rotation.set(armL, 0, -armRoll);
      arms[1]!.rotation.set(armR, 0, armRoll);
      accentMat.emissiveIntensity = glow;
      const legScale = 1 - crouch * 0.6;
      const legBaseY = (LEG_H / 2) * legScale;
      legL.scale.y = legR.scale.y = legScale;
      legL.position.y = legBaseY + stepA;
      legR.position.y = legBaseY + stepB;
    },
    setDim: (a) => paint.dim(a),
    dispose: () => paint.dispose(),
  };
}


// ── Sakana Code (시그니처 크림슨 복어 Fugu) ─────────────────────────────────────────────────────
type SakanaThemeKey = "default" | Exclude<SakanaTier, "max">;

interface SakanaTheme3D {
  top: string;
  mid: string;
  belly: string;
  fin: string;
  spine: string;
  cheek: string;
  bubble: string;
  emissive: string;
  emissiveIntensity: number;
  scale: number;
}

const SAKANA_3D_THEMES: Record<SakanaThemeKey, SakanaTheme3D> = {
  default: { top: "#FF5A5F", mid: "#E10600", belly: "#FFF5EB", fin: "#FF756B", spine: "#FF9B93", cheek: "#FF8FA3", bubble: "#E0F2FE", emissive: "#E10600", emissiveIntensity: 0.12, scale: 1 },
  ultra: { top: "#FF7B54", mid: "#E10600", belly: "#FFF8E1", fin: "#FFB347", spine: "#FFD166", cheek: "#FF9E80", bubble: "#FEF08A", emissive: "#E10600", emissiveIntensity: 0.2, scale: 1.05 },
  cyber: { top: "#FB3B5B", mid: "#C8102E", belly: "#E0E7FF", fin: "#6366F1", spine: "#38BDF8", cheek: "#F472B6", bubble: "#67E8F9", emissive: "#6366F1", emissiveIntensity: 0.22, scale: 1 },
  namazu: { top: "#64748B", mid: "#334155", belly: "#F1F5F9", fin: "#E10600", spine: "#94A3B8", cheek: "#FCA5A5", bubble: "#E2E8F0", emissive: "#334155", emissiveIntensity: 0.1, scale: 1 },
  marlin: { top: "#38BDF8", mid: "#1D4ED8", belly: "#F0F9FF", fin: "#E10600", spine: "#7DD3FC", cheek: "#93C5FD", bubble: "#BAE6FD", emissive: "#2563EB", emissiveIntensity: 0.16, scale: 1.02 },
};

const sakanaBodyGeos = new Map<SakanaThemeKey, THREE.BufferGeometry>();
let sakanaBaseBody: THREE.BufferGeometry | undefined;

function sakanaBodyGeometry(key: SakanaThemeKey = "default"): THREE.BufferGeometry {
  const hit = sakanaBodyGeos.get(key);
  if (hit) return hit;
  if (!sakanaBaseBody) {
    // 둥글고 통통한 복어(Fugu) 체형: 정면(+Z)이 둥근 볼살이고 뒤(-Z) 꼬리 쪽만 살짝 좁아진다.
    const g = new THREE.SphereGeometry(0.43, 24, 18);
    const pos = g.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 1) {
      let x = pos.getX(i);
      let y = pos.getY(i);
      let z = pos.getZ(i);
      // 좌우는 복어답게 통통하게, 위아래는 살짝 포동하게, 꼬리쪽(-Z)만 살짝 모은다.
      const back = Math.max(0, -z / 0.43);
      const pinch = 1 - back * back * 0.24;
      x *= 1.04 * pinch;
      y *= 0.94 * (1 - back * back * 0.18);
      z *= 1.08;
      // 배(y < 0)를 약간 더 둥글게 부풀려 귀여운 복어 실루엣을 만든다.
      if (y < 0) y *= 1.05;
      pos.setXYZ(i, x, y, z);
    }
    g.computeVertexNormals();
    g.deleteAttribute("uv");
    sakanaBaseBody = g;
  }
  const body = sakanaBaseBody.clone();
  const theme = SAKANA_3D_THEMES[key];
  const topC = new THREE.Color(theme.top);
  const midC = new THREE.Color(theme.mid);
  const bellyC = new THREE.Color(theme.belly);
  const pos = body.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i += 1) {
    const y = pos.getY(i);
    const z = pos.getZ(i);
    // 복어 특유의 투톤: 위·등은 크림슨, 아래 배(앞쪽일수록 더 높게)는 따뜻한 크림색으로 매끈하게 넘어간다.
    const bellyLine = -0.05 + Math.max(0, z) * 0.12;
    if (y >= bellyLine + 0.12) {
      const t = THREE.MathUtils.clamp((y - (bellyLine + 0.12)) / 0.28, 0, 1);
      c.copy(midC).lerp(topC, t);
    } else if (y >= bellyLine - 0.06) {
      const t = THREE.MathUtils.clamp((y - (bellyLine - 0.06)) / 0.18, 0, 1);
      c.copy(bellyC).lerp(midC, t);
    } else {
      c.copy(bellyC);
    }
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  body.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  // 몸통에 고정된 가시·볼터치·입술을 꼭짓점 색으로 통합해 정적 파츠 4개를 단일 드로우콜로 그린다.
  const parts = sakanaPartGeos();
  const merged = mergeOwned([
    body,
    fillVertexColor(parts.spines.clone(), theme.spine),
    fillVertexColor(parts.cheeks.clone(), theme.cheek),
    fillVertexColor(parts.mouth.clone(), "#FF7B7B"),
  ]);
  sakanaBodyGeos.set(key, merged);
  return merged;
}

interface SakanaPartGeos {
  spines: THREE.BufferGeometry;
  tail: THREE.BufferGeometry;
  dorsal: THREE.BufferGeometry;
  pectoral: THREE.BufferGeometry;
  eyes: THREE.BufferGeometry;
  eyesLite: THREE.BufferGeometry;
  cheeks: THREE.BufferGeometry;
  mouth: THREE.BufferGeometry;
  bubble: THREE.BufferGeometry;
}

let sakanaPartsCache: SakanaPartGeos | undefined;

function sakanaPartGeos(): SakanaPartGeos {
  if (sakanaPartsCache) return sakanaPartsCache;

  // 둥글고 귀여운 복어 가시 돌기(10개)를 단일 지오메트리로 합쳐 몸통 병합에 쓴다.
  const spineDirs: Array<[number, number, number]> = [
    [0, 0.96, 0.22],
    [-0.45, 0.84, 0.16],
    [0.45, 0.84, 0.16],
    [-0.78, 0.56, -0.08],
    [0.78, 0.56, -0.08],
    [-0.86, 0.18, -0.34],
    [0.86, 0.18, -0.34],
    [-0.42, 0.68, -0.52],
    [0.42, 0.68, -0.52],
    [0, 0.52, -0.76],
  ];
  const up = new THREE.Vector3(0, 1, 0);
  const spines = mergeOwned(
    spineDirs.map(([dx, dy, dz]) => {
      const dir = new THREE.Vector3(dx, dy, dz).normalize();
      const cone = new THREE.ConeGeometry(0.042, 0.095, 7);
      cone.deleteAttribute("uv");
      cone.translate(0, 0.032, 0);
      const q = new THREE.Quaternion().setFromUnitVectors(up, dir);
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(dir.x * 0.42, dir.y * 0.39, dir.z * 0.43),
        q,
        new THREE.Vector3(1, 1, 1),
      );
      cone.applyMatrix4(m);
      return cone;
    }),
  );

  // 둥근 부채꼴 복어 꼬리지느러미 (YZ 평면, 원점이 꼬리 관절)
  const tailShape = new THREE.Shape();
  tailShape.moveTo(0, 0.045);
  tailShape.quadraticCurveTo(-0.12, 0.2, -0.28, 0.22);
  tailShape.quadraticCurveTo(-0.34, 0, -0.28, -0.22);
  tailShape.quadraticCurveTo(-0.12, -0.2, 0, -0.045);
  tailShape.closePath();
  const tail = new THREE.ExtrudeGeometry(tailShape, { depth: 0.04, bevelEnabled: true, bevelThickness: 0.014, bevelSize: 0.014, bevelSegments: 2 });
  tail.translate(0, 0, -0.02);
  tail.rotateY(Math.PI / 2);

  // 아담하고 둥근 등지느러미
  const dorsalShape = new THREE.Shape();
  dorsalShape.moveTo(-0.12, 0);
  dorsalShape.quadraticCurveTo(-0.08, 0.17, 0.08, 0.13);
  dorsalShape.quadraticCurveTo(0.15, 0.07, 0.14, 0);
  dorsalShape.closePath();
  const dorsal = new THREE.ExtrudeGeometry(dorsalShape, { depth: 0.036, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2 });
  dorsal.translate(0, 0, -0.018);
  dorsal.rotateY(Math.PI / 2);

  // 복어 특유의 동글동글한 작은 가슴지느러미 (XY 평면으로 바깥쪽을 향해 파닥인다)
  const pecShape = new THREE.Shape();
  pecShape.moveTo(0, 0.04);
  pecShape.quadraticCurveTo(0.14, 0.11, 0.2, 0.01);
  pecShape.quadraticCurveTo(0.16, -0.1, 0, -0.05);
  pecShape.closePath();
  const pectoral = new THREE.ExtrudeGeometry(pecShape, { depth: 0.026, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.008, bevelSegments: 2 });
  pectoral.translate(0, 0, -0.013);

  // 정면(+Z)을 향하는 크고 또렷한 눈: 흰자·동공·광택이 함께 깜빡이므로 꼭짓점 색으로 단일 메시로 병합한다.
  const eyeXs = [-0.155, 0.155];
  const makeWhitePupil = (): [THREE.BufferGeometry, THREE.BufferGeometry] => [
    fillVertexColor(
      mergeOwned(
        eyeXs.map((x) => {
          const s = new THREE.SphereGeometry(0.095, 14, 12).scale(1, 1.05, 0.62).translate(x, 0.09, 0.385);
          s.deleteAttribute("uv");
          return s;
        }),
      ),
      "#FFFFFF",
    ),
    fillVertexColor(
      mergeOwned(
        eyeXs.map((x) => {
          const s = new THREE.SphereGeometry(0.064, 12, 10).scale(1, 1.06, 0.55).translate(x * 0.96, 0.09, 0.422);
          s.deleteAttribute("uv");
          return s;
        }),
      ),
      "#111827",
    ),
  ];
  const [whites, pupils] = makeWhitePupil();
  const glints = fillVertexColor(
    mergeOwned([
      ...eyeXs.map((x) => {
        const s = new THREE.SphereGeometry(0.022, 8, 6).translate(x * 0.96 + 0.024, 0.118, 0.45);
        s.deleteAttribute("uv");
        return s;
      }),
      ...eyeXs.map((x) => {
        const s = new THREE.SphereGeometry(0.011, 6, 5).translate(x * 0.96 - 0.018, 0.072, 0.448);
        s.deleteAttribute("uv");
        return s;
      }),
    ]),
    "#FFFFFF",
  );
  const eyesLite = mergeOwned([whites.clone(), pupils.clone()]);
  const eyes = mergeOwned([whites, pupils, glints]);

  // 발그레한 양쪽 볼터치(몸통 병합용)
  const cheeks = mergeOwned(
    [-0.245, 0.245].map((x) => {
      const s = new THREE.SphereGeometry(0.055, 10, 8).scale(1.15, 0.72, 0.35).translate(x, -0.01, 0.375);
      s.deleteAttribute("uv");
      return s;
    }),
  );

  // 복어 특유의 귀여운 'ㅗ'/'o' 오므린 입술(몸통 병합용)
  const mouth = new THREE.TorusGeometry(0.046, 0.021, 10, 16);
  mouth.deleteAttribute("uv");
  mouth.scale(1.18, 0.82, 0.7);
  mouth.translate(0, -0.04, 0.452);

  const bubble = new THREE.SphereGeometry(0.034, 8, 6);

  sakanaPartsCache = { spines, tail, dorsal, pectoral, eyes, eyesLite, cheeks, mouth, bubble };
  return sakanaPartsCache;
}

function sakana(seed: number, lite = false): Rig {
  const paint = new Paint();
  const parts = sakanaPartGeos();
  const group = new THREE.Group();
  const root = new THREE.Group();
  group.add(root);

  const bodyMat = paint.vertexMat({ flatShading: false, roughness: 0.32, metalness: 0.06, emissive: "#E10600", emissiveIntensity: 0.12 });
  const finMat = paint.mat("#FF756B", { flatShading: false, roughness: 0.34, metalness: 0.04, emissive: "#E10600", emissiveIntensity: 0.1 });
  const eyeMat = paint.vertexMat({ roughness: 0.18, flatShading: false });

  const fish = new THREE.Group();
  fish.position.y = 0.56;
  root.add(fish);

  const bodyMesh = new THREE.Mesh(sakanaBodyGeometry("default"), bodyMat);
  bodyMesh.castShadow = !lite;
  fish.add(bodyMesh);

  const dorsal = new THREE.Mesh(parts.dorsal, finMat);
  dorsal.position.set(0, 0.35, -0.14);
  dorsal.castShadow = !lite;
  fish.add(dorsal);

  const tail = new THREE.Group();
  tail.position.set(0, 0.01, -0.42);
  const tailMesh = new THREE.Mesh(parts.tail, finMat);
  tailMesh.castShadow = !lite;
  tail.add(tailMesh);
  fish.add(tail);

  const finL = new THREE.Group();
  finL.position.set(-0.42, -0.02, 0.06);
  const finLMesh = new THREE.Mesh(parts.pectoral, finMat);
  finLMesh.scale.x = -1;
  finL.add(finLMesh);
  fish.add(finL);

  const finR = new THREE.Group();
  finR.position.set(0.42, -0.02, 0.06);
  const finRMesh = new THREE.Mesh(parts.pectoral, finMat);
  finR.add(finRMesh);
  fish.add(finR);

  // 눈은 눈높이(0.09)를 기준으로 깜빡여야 위아래로 어긋나지 않는다.
  const eyes = new THREE.Group();
  eyes.position.y = 0.09;
  const eyeInner = new THREE.Group();
  eyeInner.position.y = -0.09;
  eyeInner.add(new THREE.Mesh(lite ? parts.eyesLite : parts.eyes, eyeMat));
  eyes.add(eyeInner);
  fish.add(eyes);

  // 물방울 입자 3개: 유영할 때 머리 위쪽으로 부드럽게 떠오른다. 경량 팔로워에서는 생략한다.
  const bubbleMat = lite ? undefined : paint.mat("#E0F2FE", { emissive: "#BAE6FD", emissiveIntensity: 0.75, flatShading: false });
  const bubbles = bubbleMat
    ? [0, 1, 2].map((i) => {
        const b = new THREE.Mesh(parts.bubble, bubbleMat);
        b.userData.phase = i / 3;
        b.userData.x = (i - 1) * 0.2;
        b.userData.z = 0.2 + (i % 2) * 0.14;
        group.add(b);
        return b;
      })
    : [];

  const SPARK_Y = 1.24;
  let scale = 1;
  let dimAmount = 0;
  let baseEmissive = 0.12;
  let lastLookKey = "";
  let spark: THREE.Group | undefined;
  const sparkOf = (): THREE.Group => {
    if (spark) return spark;
    const geo = clawdSparkGeo();
    const star = (mat: THREE.Material, size: number, x: number, y: number): THREE.Mesh => {
      const made = new THREE.Mesh(geo, mat);
      made.scale.setScalar(size);
      made.position.set(x, y, 0);
      return made;
    };
    spark = new THREE.Group();
    spark.add(
      star(paint.mat("#FFD766", { roughness: 0.3, emissive: "#FFC93C", emissiveIntensity: 0.68 }), 0.92, 0, 0),
      star(paint.mat("#FFF0B3", { roughness: 0.3, emissive: "#FFD766", emissiveIntensity: 0.72 }), 0.42, 0.28, 0.08),
    );
    spark.position.y = SPARK_Y;
    root.add(spark);
    return spark;
  };

  const rig: Rig = {
    group,
    height: 1.1 + 0.42,
    animate(pose, t) {
      const tt = t + seed;
      if (spark?.visible) {
        spark.children[0]!.rotation.y = t * 1.6;
        spark.children[1]!.rotation.y = -t * 2.3;
        spark.position.y = SPARK_Y + Math.sin(t * 2.2 + seed) * 0.035;
      }

      let hover = 0.14 + Math.sin(tt * 2.2) * 0.055;
      let pitch = Math.sin(tt * 2.2 - 0.5) * 0.05;
      let yaw = Math.sin(tt * 1.4) * 0.06;
      let roll = Math.sin(tt * 2.2) * 0.04;
      let puff = 1 + Math.sin(tt * 2.2) * 0.02;
      let tailWag = Math.sin(tt * 5.2) * 0.28;
      // 복어 특유의 작은 가슴지느러미 파닥임
      let finFlap = Math.sin(tt * 11) * 0.32;
      let eyeY = blink(tt, seed);
      let bubbleSpeed = 0.35;

      if (pose === "walk") {
        hover = 0.2 + Math.sin(tt * 6.5) * 0.045;
        pitch = 0.1;
        yaw = Math.sin(tt * 8.5) * 0.1;
        roll = Math.sin(tt * 8.5) * 0.08;
        tailWag = Math.sin(tt * 13) * 0.52;
        finFlap = Math.sin(tt * 18) * 0.52;
        bubbleSpeed = 1.1;
      } else if (pose === "work") {
        hover = 0.2 + Math.sin(tt * 5.2) * 0.055;
        pitch = 0.12 + Math.sin(tt * 5.2) * 0.04;
        yaw = Math.sin(tt * 3.4) * 0.2;
        puff = 1.03 + Math.sin(tt * 5.2) * 0.025;
        tailWag = Math.sin(tt * 10) * 0.44;
        finFlap = Math.sin(tt * 16) * 0.48;
        bubbleSpeed = 1.45;
      } else if (pose === "cheer") {
        hover = 0.28 + Math.abs(Math.sin(tt * 4.8)) * 0.28;
        pitch = -0.18 + Math.sin(tt * 9.6) * 0.1;
        yaw = Math.sin(tt * 6.2) * 0.32;
        roll = Math.sin(tt * 8.4) * 0.18;
        puff = 1.08 + Math.abs(Math.sin(tt * 4.8)) * 0.06;
        tailWag = Math.sin(tt * 16) * 0.62;
        finFlap = Math.sin(tt * 22) * 0.58;
        bubbleSpeed = 1.8;
      } else if (pose === "alert") {
        // 확인 대기(blocked)일 때는 놀란 복어처럼 통통하게 부풀어 오른다.
        hover = 0.22 + Math.abs(Math.sin(tt * 8)) * 0.14;
        pitch = -0.1;
        roll = Math.sin(tt * 14) * 0.12;
        puff = 1.13 + Math.sin(tt * 10) * 0.03;
        tailWag = Math.sin(tt * 14) * 0.45;
        finFlap = Math.sin(tt * 20) * 0.55;
        bubbleSpeed = 1.2;
      } else if (pose === "sleep") {
        hover = -0.12 + Math.sin(tt * 1.1) * 0.015;
        pitch = 0.06;
        yaw = 0;
        roll = 0.14;
        puff = 0.96 + Math.sin(tt * 1.1) * 0.02;
        tailWag = Math.sin(tt * 1.1) * 0.06;
        finFlap = Math.sin(tt * 1.1) * 0.06;
        eyeY = 0.12;
        bubbleSpeed = 0;
      }

      root.position.y = hover;
      fish.rotation.set(pitch, yaw, roll);
      fish.scale.setScalar(puff);
      tail.rotation.y = tailWag;
      dorsal.rotation.z = -tailWag * 0.2;
      finL.rotation.set(0, -0.25 + finFlap * 0.6, finFlap * 0.5);
      finR.rotation.set(0, 0.25 - finFlap * 0.6, -finFlap * 0.5);
      eyes.scale.y = eyeY;

      for (const b of bubbles) {
        if (bubbleSpeed === 0) {
          b.visible = false;
          continue;
        }
        b.visible = true;
        const life = (tt * bubbleSpeed * 0.48 + (b.userData.phase as number)) % 1;
        b.position.set(
          (b.userData.x as number) + Math.sin(life * Math.PI * 2) * 0.04,
          (0.76 + life * 0.56) * scale,
          (b.userData.z as number) * scale,
        );
        b.scale.setScalar(Math.sin(life * Math.PI) * scale);
      }
    },
    setDim(a) {
      dimAmount = a;
      paint.dim(a);
      bodyMat.emissiveIntensity = baseEmissive * (1 - a * 0.7);
    },
    setLook(look) {
      const tier = sakanaTier(look.model);
      const tierKey: SakanaThemeKey = tier && tier !== "max" ? tier : "default";
      if (tierKey === lastLookKey) return;
      lastLookKey = tierKey;

      const theme = SAKANA_3D_THEMES[tierKey];
      bodyMesh.geometry = sakanaBodyGeometry(tierKey);
      bodyMat.emissive.set(theme.emissive);
      baseEmissive = theme.emissiveIntensity;
      bodyMat.emissiveIntensity = baseEmissive * (1 - dimAmount * 0.7);
      paint.recolor(finMat, theme.fin);
      finMat.emissive.set(theme.emissive);
      if (bubbleMat) {
        paint.recolor(bubbleMat, theme.bubble);
        bubbleMat.emissive.set(theme.bubble);
      }

      scale = theme.scale;
      root.scale.setScalar(scale);

      const isUltra = tier === "ultra";
      if (isUltra) sparkOf().visible = true;
      else if (spark) spark.visible = false;

      rig.height = (1.1 + (isUltra ? 0.34 : 0)) * scale + 0.42;
    },
    dispose: () => paint.dispose(),
  };
  return rig;
}

/** 벤더에 맞는 캐릭터를 만든다. seed 는 같은 종끼리 박자가 겹치지 않게 어긋내는 값이다. */
export function createRig(vendor: string, seed: number, opts?: RigOptions): Rig {
  const lite = opts?.lite === true;
  switch (brandKey(vendor)) {
    case "claude":
      return clawd(seed, lite);
    case "agy":
      return antigravity(seed, lite);
    case "sakana":
      return sakana(seed, lite);
    default:
      return robot(vendor, seed, lite);
  }
}
