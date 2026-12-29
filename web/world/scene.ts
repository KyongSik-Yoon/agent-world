// 3D 장면: 렌더러·카메라·조작, 스냅샷을 배우들로 옮기는 일, 고르기.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

import type { AgentView, WorldSnapshot } from "../../shared/types.ts";
import { beat, setBeatNeeds } from "../beat.ts";
import { t } from "../i18n.ts";
import { Actor, PICK_LAYER } from "./actor.ts";
import { Environment, type Theme } from "./environment.ts";
import { labels, type Size } from "./labels.ts";
import { buildLayout, groupLots, lotsKey, shellSpot, type Layout, type Plot } from "./layout.ts";
import { isTap, nearestHit, pressStart, TOUCH_SNAP_PX, type Press } from "./pick.ts";

export interface SceneCallbacks {
  onSelect(id: string | null): void;
  onHover(id: string | null): void;
  /** 집 문패를 눌렀다. */
  onPlot(workspaceId: string): void;
}

const FOG: Record<Theme, string> = { day: "#CBE7F6", night: "#161B33" };

/**
 * 한 프레임에 칠할 화소 수의 상한. 4K 창에서 화소마다 그림자를 계산하면 내장 그래픽이 버티지 못한다.
 * 그리는 시간을 보고 해상도를 오르내리던 조절은 걷어냈다: 그 시간은 화소 수가 아니라 다른 프로그램의 부하를 따라
 * 움직여서(배율 1.0·0.6 을 번갈아 재도 차이가 부하 변동에 묻혔다), 다른 일로 바쁠 때마다 화면만 흐려졌다가 3초마다
 * 한 단계씩 돌아오며 그때마다 캔버스가 비어 번쩍였다.
 */
const MAX_PIXELS = 3.6e6;
/**
 * 손대지 않고 켜 둔 동안의 최소 프레임 간격(ms). 종일 띄워 두는 화면이라 평소에는 초당 30장쯤이면 충분하다.
 * 화면 박자의 배수로 올림하므로 60Hz 에서는 두 박자, 120Hz 에서는 네 박자에 한 번(어느 쪽이든 30장)이 된다.
 */
const IDLE_FRAME_MS = 33;
/** 마지막 조작 뒤 이만큼은 조작 중으로 친다. */
const ACTIVE_MS = 2500;
/**
 * 조작 중의 프레임 간격(ms). 60Hz 까지는 화면 주사율 그대로 그리고, 그보다 빠른 화면에서는 박자를 걸러 초당 60장 언저리로
 * 묶는다(120Hz 는 두 박자에 한 번, 144Hz 는 72장). 60장 밑으로는 내리지 않는다(90Hz 는 거르지 않는다).
 * 120Hz 실제 창 실측(번갈아 3회): 거르지 않으면 메인 스레드가 차서 초당 73장 남짓을 들쭉날쭉 그리며 크롬이 코어의
 * 242% 를 썼다. 거르면 57장, 178%. 쉬는 동안(IDLE_FRAME_MS 24 → 33)은 40장 64% → 30장 51%.
 * 거른 박자에 화면이 나가지 않게 해야 이득이 온전하다 — 이름표의 비켜 서기 transition 이 그 박자마다 한 장씩 내보내
 * 화면 출력이 116장이었다. 그것을 장면 프레임으로 옮긴 뒤(labels.ts) 60장 그대로 60장 출력, 93%.
 */
const ACTIVE_FRAME_MS = 1000 / 60;
/**
 * 프레임 검사(dev/perf/run.ts)용: 주소에 `?perf-skip=1` 을 붙이면 60Hz 화면에서도 조작 중에 박자를 그만큼 거른다.
 * 120Hz 화면에서만 드러나던 회귀(거른 박자에 화면이 따로 나가는 것)를 60Hz 헤드리스에서 잡으려고 둔다.
 */
const FORCED_SKIP = Number(new URLSearchParams(location.search).get("perf-skip")) || 0;
/**
 * 장면 밖에서 온 일(목록의 줄에 올려놓기, 걸러 보기)에 캐릭터가 반응하는 동안 — 커지고 밝아지는 전환이 끝날 때까지 —
 * 주사율 그대로 그리는 시간. 가장 느린 전환(밝기, 시정수 약 170ms)이 눈에 띄지 않을 만큼 가라앉는 데 맞췄다.
 */
const EASE_MS = 800;
/**
 * 한동안 손대지 않았거나 다른 창을 쓰는 중이면 "곁눈질 화면"이다 — 초당 3장으로 줄인다.
 * 일하는 캐릭터는 늘 일터 사이를 오가므로, 걷는 동안을 예외로 두면 이 단계에 들어갈 틈이 없다.
 * 실제 세션(4K 60Hz, 17명) 실측: 12장 20%, 6장 15%, 3장 11.5%, 1장 9.7% — 3장 밑으로는 얻는 것이 적다.
 * 333ms 는 로고 한 칸(240ms)보다 길어 로고는 장마다 한 칸씩 고르게 넘어간다.
 */
const AMBIENT_AFTER_MS = 20_000;
/**
 * 손가락으로 쓰는 기기(휴대폰·태블릿)는 5초면 곁눈질 화면으로 내려간다. 휴대폰 크기 실측에서 섬을 30장으로 그리는 동안이 다른 어느
 * 화면보다 무거웠고(렌더러+GPU 43%, 상태 창은 7~9%), 세션을 오가는 사이마다 20초씩 그 값을 냈다. 5초 넘게 가만히 보면 걸음이
 * 끊겨 보이는 것과 맞바꾼 값이다(사용자 선택, 2026-11-22).
 */
const AMBIENT_AFTER_TOUCH_MS = 5_000;
/**
 * 휴대폰에서 아무도 걷거나 일하지 않는 완전 정적 상태가 이만큼 이어지면 초당 1장(1000ms)으로 한 단계 더 낮춘다.
 * 3D 섬을 띄워 둔 채 손대지 않는 동안 GPU·배터리 깨어남을 1/3 로 줄이며, 터치하거나 에이전트가 움직이면 즉시 깨어난다.
 */
const DEEP_AMBIENT_AFTER_TOUCH_MS = 30_000;
const touchDevice = matchMedia("(pointer: coarse)");
const AMBIENT_FRAME_MS = 333;
const DEEP_AMBIENT_FRAME_MS = 1000;
/** 한 장 사이에 흐르게 둘 시간의 상한(초). 곁눈질 화면의 간격보다 길어야 그 동안에도 캐릭터가 제 속도로 걷는다. */
const MAX_STEP_S = 0.4;
/** 고른 캐릭터가 가려졌을 때 돌아 볼 각도들(도). 덜 도는 쪽부터 본다. */
const VIEW_TURNS = [0, 25, -25, 50, -50, 80, -80, 115, -115, 150, -150, 180];
/** 캐릭터가 보이는지 확인하는 높이들 — 발치, 몸통, 머리. */
const VIEW_HEIGHTS = [0.35, 0.9, 1.4];
const UP = new THREE.Vector3(0, 1, 0);
/** 카메라가 옮겨 가는 데 쓰는 시간의 상한. 시정수 약 240ms 라 2초면 남은 거리가 천분의 일 아래다. */
const FLIGHT_MAX_MS = 5000;
/** 고른 뒤 이 안에 창이 열려 빈 자리가 달라지면 비추는 거리를 다시 잡는다. */
const RESTAGE_MS = 1200;
/** 집터 중심에서 마당 끝(대문 앞, 쉼터)까지의 거리 — 본채 기준. 별채는 Plot.scale 만큼 줄어든다. */
const YARD_REACH = 5;
/** 광장 한가운데에서 완료한 캐릭터들이 서는 바깥 고리까지. */
const PLAZA_REACH = 9;
/** 자리를 비출 때의 거리: 홀로 선 집(reach 5)이 21 — 문패를 눌러 집을 볼 때의 거리와 같다. */
const STAGE_BASE = 13.5;
/** 집터 전체를 한 화면에 담는 한계. 이보다 넓으면 고른 캐릭터의 집 하나만 비춘다. */
const LOT_REACH_MAX = 10;
const STAGE_PER_REACH = 1.5;
/** 작은 별채를 비출 때도 이보다 다가가지 않는다 — 이웃한 일터와 동거인이 같이 보이는 거리. */
const STAGE_MIN = 21;
/** 고른 것이 "이미 보인다"고 칠 때 빈 자리의 가장자리에서 떨어져 있어야 하는 거리(px)와 위쪽 막대 아래의 여유. */
const FREE_MARGIN = 56;
const FREE_TOP = 120;
/** 걷는 캐릭터가 없을 때 그림자 지도를 다시 그리는 간격(제자리 몸짓·수정 회전은 초당 ~15회면 충분하다). */
const SHADOW_MS = 65;
/** 걷거나 활발히 움직이는 캐릭터가 하나도 없을 때(수면·정적 대기 + 수정만 회전)의 그림자 지도 갱신 간격. */
const SHADOW_IDLE_MS = 200;
/** 곁눈질 모드(초당 3장)에서 정적 대기일 때 그림자 지도 갱신 간격 — 매 프레임(333ms) 1024×1024 그림자 패스를 다시 그리지 않게 1초로 늦춘다. */
const SHADOW_AMBIENT_IDLE_MS = 1000;
/** 셸 단말기 이름표의 중심·크기 상수(매 프레임 배열 할당 방지). */
const SHELL_CENTER: readonly [number, number] = [0.5, 0.5];
const SHELL_SIZES: readonly Size[] = [[30, 16]];

let sharedShellAssets:
  | { standGeo: THREE.BoxGeometry; standMat: THREE.MeshStandardMaterial; screenGeo: THREE.BoxGeometry; screenMat: THREE.MeshStandardMaterial }
  | undefined;

function shellAssets() {
  return (sharedShellAssets ??= {
    standGeo: new THREE.BoxGeometry(0.62, 0.5, 0.42),
    standMat: new THREE.MeshStandardMaterial({ color: "#3a4256", roughness: 0.7 }),
    screenGeo: new THREE.BoxGeometry(0.7, 0.46, 0.06),
    screenMat: new THREE.MeshStandardMaterial({ color: "#10141f", emissive: "#3ddc97", emissiveIntensity: 0.55, roughness: 0.4 }),
  });
}

export class WorldScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly labels = labels;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(36, 1, 0.5, 600);
  private readonly controls: OrbitControls;
  private readonly env: Environment;
  private readonly actors = new Map<string, Actor>();
  /** 매 프레임 [...this.actors.values()] 배열을 새로 만들지 않기 위한 사본(추가·제거 때만 갱신). */
  private actorList: Actor[] = [];
  /** 포인터 이동마다 새로 만들지 않기 위한 클릭 상자 사본(추가·제거 때만 갱신). */
  private hitList: THREE.Mesh[] = [];
  private readonly raycaster = new THREE.Raycaster();
  /** 레이캐스팅 결과 재사용 버퍼. */
  private readonly pickHits: THREE.Intersection[] = [];
  /** 고른 캐릭터까지 시야가 트였는지 보는 광선. */
  private readonly sight = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  /** 캔버스 화면 사각형 캐시 — pointermove 마다 동기 getBoundingClientRect() 를 부르지 않는다. */
  private readonly canvasRect = { left: 0, top: 0, width: 1, height: 1 };
  private rectDirty = true;
  /** 호버 레이캐스팅 보류 좌표 — 장면 프레임에서 프레임당 최대 1회 처리한다. */
  private pendingHoverX = 0;
  private pendingHoverY = 0;
  private hasPendingHover = false;
  /** 지금 곁눈질 화면(초당 3장 이하)으로 그리는 중이다. */
  private ambient = false;
  /** 휴대폰 완전 정적 대기(초당 1장) 상태인지. */
  private deepAmbient = false;
  /** 현재 스냅샷에 working 상태 에이전트가 있는지. */
  private hasWorking = false;
  private readonly probe = new THREE.Vector3();
  private readonly clock = new THREE.Clock();
  private layout: Layout = buildLayout([]);
  /** 지금 지어 둔 무대의 스페이스 구성. 아직 한 번도 짓지 않았으면 null — 스페이스가 하나도 없어도 섬은 지어야 한다. */
  private layoutKey: string | null = null;
  /** 에이전트 없는 셸 pane 들 — 집 앞의 작은 단말기로 세운다. */
  private readonly shells = new Map<string, THREE.Group>();
  private shellKey = "";
  private placeKey = "";
  private coordKey = "";
  private lastProjects: WorldSnapshot["projects"];
  private selectedId: string | null = null;
  private hoveredId: string | null = null;
  /**
   * 카메라가 부드럽게 옮겨 갈 목표. 사용자가 직접 움직이면 지운다.
   * position 이 있으면 바라보는 방향까지 그 자리로 되돌린다(고르기 전 시점으로 돌아갈 때).
   * at 은 떠난 시각(performance.now). 옮겨 가는 양은 그 뒤에 흐른 시간만큼만 센다 — 아래 frame() 참고.
   */
  private flight: { target: THREE.Vector3; distance: number; position?: THREE.Vector3; at: number } | null = null;
  /** 무언가를 고르기 직전의 시점 — 고르기를 풀면 여기로 돌아간다. */
  private home: { target: THREE.Vector3; position: THREE.Vector3 } | null = null;
  private downAt: Press | null = null;
  private lastFrameAt = 0;
  /** 쉬는 동안 다음 프레임을 그리려는 때. 0 이면 시각표가 없다(조작 중이거나 방금 깨어났다). */
  private dueAt = 0;
  /** 바로 앞 프레임의 requestAnimationFrame 시각. 연달아 온 프레임 사이의 간격으로 화면 주사율을 잰다. */
  private lastStamp = 0;
  /** 연달아 그린 프레임 사이의 간격 표본(ms) 링 버퍼. 가운데 값이 화면이 한 번 바뀌는 간격이다. */
  private readonly refreshSamples = new Float64Array(31);
  private readonly refreshSorted = new Float64Array(31);
  private refreshCount = 0;
  private refreshCursor = 0;
  private refreshMs = 1000 / 60;
  /** 장면을 직접 건드린(끌기·휠·단축키·고르기) 마지막 때. 이 뒤 ACTIVE_MS 는 주사율 그대로 그린다. */
  private lastInputAt = performance.now();
  /** 화면 어디든 손이 닿은 마지막 때 — 곁눈질 화면으로 내려갈지만 정한다. */
  private lastSeenAt = performance.now();
  /** 이때까지는 장면 안에서 전환이 진행 중이라 주사율 그대로 그린다. */
  private easeUntil = 0;
  private shadowAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 예약된 requestAnimationFrame 핸들 — 중복 tick 루프를 막는다. */
  private raf = 0;
  /** 다른 화면(터미널 전체 화면)에 덮여 보이지 않는다 — 그리지 않는다. */
  private covered = false;
  /** 덮여 있는 동안 들어온 최신 스냅샷 — 걷힐 때 1회만 장면에 반영한다. */
  private pendingSnapshot: WorldSnapshot | null = null;
  /** 덮여 있는 동안 선택(fly=true)이 들어와 복귀 시 카메라 이동을 맞춰야 하는지. */
  private pendingSelectFly = false;
  /** 현재 로스터 필터 함수와 덮인 동안 필터가 바뀌어 복귀 시 재적용이 필요한지. */
  private filterPass: ((view: AgentView) => boolean) | null = null;
  private filterDirty = false;
  /** 큰 모달 대화상자(플랜·리뷰·빌더 등)가 열려 있다 — 장면은 곁눈질(초당 3장)으로 낮춘다. */
  private dialogOpen = false;
  /** 덮여 있어 다음 프레임을 걸지 않고 멈춰 있다. */
  private parked = false;
  /** 앱이 가려져(다른 앱·탭·꺼진 화면) 그림 버퍼와 그림자 지도를 내려놓았다. */
  private released = false;
  /** 이번 프레임이 앞 프레임에서 곧바로 이어 건 것이다(타이머로 쉬었다 온 것이 아니다). */
  private chained = false;
  /** 조작 중에 그리지 않고 넘길 남은 박자 수 — 빠른 화면에서 초당 60장 언저리로 묶는다(ACTIVE_FRAME_MS). */
  private skip = 0;
  /** 지금 평소(30장) 박자 거르기 중이다 — 조작이 들어오면(wake) 남은 거르기를 즉시 푼다. */
  private idling = false;
  /** 이름표 층을 다시 놓아야 하는 프레임 수(스냅샷·크기·고르기가 바뀐 직후). */
  private labelsDirty = 3;
  private readonly lastCamera = new THREE.Matrix4();
  /** 직전 프레임에 걸어가는 캐릭터가 있었는지. */
  private walking = false;
  /**
   * 화면 좌우를 덮고 있는 패널의 폭(px) — 목록과 상태 창. 장면의 한가운데가 창의 한가운데가 아니라 패널 사이
   * 빈 자리의 한가운데에 오도록 시야를 그만큼 옆으로 민다. 창이 좁을수록(화면 절반에 띄운 창) 차이가 크다.
   */
  private inset = { left: 0, right: 0, bottom: 0 };
  /** 지금 시야가 옆으로 밀려 있는 정도(px). inset 을 부드럽게 따라간다. */
  private shiftX = 0;
  /** 가운데 아래의 무대(터미널 화면)가 덮은 만큼 시야를 위로 올린 정도(px). */
  private shiftY = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: SceneCallbacks,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    // 그림자 가장자리는 부드럽게 거른다(PCFSoft). 그냥 PCF 는 지도 한 칸이 화면 여러 화소인 가까운 거리에서 가장자리가
    // 톱니로 보이고, 캐릭터가 움직이면 그 톱니가 자글거린다. 비용 차이는 재 봐도 잡히지 않았다.
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // 그림자 지도는 필요한 프레임에만 다시 그린다(frame 에서 직접 요청한다).
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.append(this.renderer.domElement);

    container.append(this.labels.domElement);

    this.scene.fog = new THREE.Fog(FOG.day, 70, 210);
    this.env = new Environment((workspaceId) => this.callbacks.onPlot(workspaceId));
    this.scene.add(this.env.group);

    this.raycaster.layers.set(PICK_LAYER);
    this.camera.position.set(0, 34, 44);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.minDistance = 7;
    this.controls.maxDistance = 130;
    this.controls.minPolarAngle = 0.2;
    this.controls.maxPolarAngle = 1.36;
    this.controls.target.set(0, 0.5, 0);
    // 이동은 땅과 나란히 — 화면 기준으로 밀면 카메라가 기울어 있을 때 땅속으로 파고든다.
    this.controls.screenSpacePanning = false;
    // 휠 버튼(가운데)과 오른쪽 버튼 드래그는 맵 이동이다. 휠 굴리기는 그대로 확대·축소.
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    this.controls.addEventListener("start", () => {
      this.flight = null;
    });

    const el = this.renderer.domElement;
    // 이름표·말풍선·문패 위에서 굴린 휠(터치패드의 두 손가락 벌리기 포함)도 카메라로 보낸다.
    // 그러지 않으면 그 위에서는 카메라가 꿈쩍도 않고, 벌리기 동작은 브라우저가 페이지를 확대해 버린다.
    this.labels.domElement.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        el.dispatchEvent(new WheelEvent("wheel", e));
      },
      { passive: false },
    );
    el.addEventListener("pointermove", (e) => this.onPointerMove(e));
    el.addEventListener("pointerdown", (e) => {
      this.downAt = pressStart(e);
      if (e.pointerType !== "touch") {
        this.hasPendingHover = false;
        this.setHover(this.pickAt(e.clientX, e.clientY));
      }
    });
    el.addEventListener("pointerup", (e) => this.onPointerUp(e));
    el.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      this.hasPendingHover = false;
      this.setHover(null);
    });

    // 조작하는 동안에는 화면 주사율 그대로, 가만히 두면 느긋하게 그린다.
    const touched = (e: Event): void => {
      const now = performance.now();
      // 휴대폰에서 목록 서랍 안을 만지는 것은 섬을 보고 있다는 뜻이 아니다 — 서랍이 화면의 62% 를 덮고 눈은 목록에 있다. 그것까지
      // 보는 중으로 치면 목록을 넘기는 내내 섬을 30장으로 그렸다(휴대폰 크기 실측: 렌더러 26 → 15%, GPU 27.5 → 18%, 사용자 선택
      // 2026-11-22). 서랍을 여는 단추는 서랍 밖이라 지금처럼 5초 동안 깨운다.
      // 입력란(input·textarea 등)이나 모달 대화상자(dialog) 안에서의 입력도 시선이 장면 밖에 있으므로 3D 장면을 깨우지 않는다.
      const target = e.target instanceof Element ? e.target : null;
      const inDialog = target !== null && target.closest("dialog") !== null;
      const aimed = !inDialog && this.aimedAtScene(e);
      if (!inDialog && !(touchDevice.matches && target?.closest("#roster")) && !(e.type === "keydown" && !aimed)) {
        this.lastSeenAt = now;
      }
      // 목록·위쪽 막대·입력란에서 온 입력은 장면을 움직이지 않는다. 그것까지 조작으로 치면 목록 위에서 포인터만
      // 움직여도, 지시를 타이핑만 해도 장면을 주사율 그대로 그린다(4K 60Hz 실측: 코어의 71~95%, 가만히 둘 때 33%).
      // 곁눈질 화면으로 내려가지만 않게 하고, 장면이 반응할 일이 생기면(올려놓기·고르기) 그쪽에서 따로 깨운다.
      if (!aimed) return;
      this.lastInputAt = now;
      this.wake();
    };
    for (const type of ["pointermove", "pointerdown", "wheel", "keydown", "touchstart"]) window.addEventListener(type, touched, { passive: true });
    // 다른 창에서 돌아오면 다시 보기 시작한 것이다 — 곁눈질 화면의 긴 간격(333ms)을 기다리지 않고 바로 평소 박자로 올린다.
    window.addEventListener("focus", () => {
      this.lastSeenAt = performance.now();
      this.wake();
    });

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.overview(false);
    this.scheduleFrame();
    document.addEventListener("visibilitychange", () => this.setAway(document.visibilityState === "hidden"));
  }

  /**
   * 휴대폰은 가려진 앱을 메모리가 큰 것부터 내리고, 내려간 앱은 돌아올 때 문서를 처음부터 다시 읽는다. 가려지는 순간 큰 GPU 버퍼
   * 둘 — 캔버스의 그림 버퍼와 그림자 지도 — 을 내려놓고, 돌아오면 그 자리에서 다시 잡아 한 장 그린다(휴대폰 크기 헤드리스에서
   * GPU 메모리 184 → 137MB). 데스크톱은 내려갈 일이 없어 하지 않는다.
   *
   * WebGL 컨텍스트를 통째로 버리면(forceContextLoss) 곱절이 빠지지만 쓰지 않는다 — three 가 되살릴 때마다 옛 내부 상태를
   * 붙들어, 오갈 때마다 JS 힙이 1.8MB 씩 쌓였다(40번에 7 → 78MB). 이 방식은 40번에 7.3 → 7.6MB 로 그대로다.
   */
  private setAway(away: boolean): void {
    if (away === this.released || (away && !touchDevice.matches)) return;
    this.released = away;
    if (away) {
      this.pauseLoop();
      this.renderer.setSize(1, 1, false);
      this.scene.traverse((o) => {
        const shadow = (o as Partial<THREE.DirectionalLight>).shadow;
        if (!shadow?.map) return;
        shadow.map.dispose();
        shadow.map = null;
      });
      return;
    }
    this.resize();
    // 그림자 지도는 다음 프레임에 새로 잡아 그린다. 돌아온 첫 화면에 빈 캔버스가 비치지 않게 여기서 바로 한 장 그린다.
    this.shadowAt = 0;
    if (!this.covered) {
      this.flushPending();
      this.parked = false;
      this.clock.getDelta();
      this.frame();
      this.scheduleFrame();
    }
  }

  /** 좌우 패널이 덮은 폭과 가운데 아래 무대가 덮은 높이를 알려 준다. 시야는 다음 프레임들에 걸쳐 부드럽게 옮겨 간다. */
  setInsets(left: number, right: number, bottom = 0): void {
    if (left === this.inset.left && right === this.inset.right && bottom === this.inset.bottom) return;
    this.inset = { left, right, bottom };
    if (this.layoutKey === null) {
      // 아직 아무것도 그리기 전이면 미끄러져 들어오지 않고 처음부터 제자리에서 시작한다.
      this.shiftX = (left - right) / 2;
      this.shiftY = bottom / 2;
      this.applyShift();
      return;
    }
    // 옮겨 가는 동안은 화면 전체가 움직인다 — 주사율 그대로 그린다.
    this.lastInputAt = performance.now();
    this.wake();
    // 고르면 상태 창과 무대가 한두 프레임 뒤에 열린다. 그 전의 빈 자리로 잰 거리로 떠났으면 열린 뒤의 자리로 고쳐 잡는다 —
    // 안 그러면 같은 집이 처음 고를 때와 다른 주민에서 옮겨 올 때 다른 크기로 보인다.
    if (this.selectedId && this.flight && performance.now() - this.flight.at < RESTAGE_MS && !this.selectedId.startsWith("ws:")) this.restage();
  }

  /** 패널에 덮이지 않은 자리의 가로세로 비. 처음 화면의 거리를 여기에 맞춘다. */
  private freeAspect(): number {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    return Math.max(w - this.inset.left - this.inset.right, w * 0.4) / h;
  }

  /** 시야를 패널 사이 빈 자리의 한가운데로 민다. */
  private applyShift(): void {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    if (Math.abs(this.shiftX) < 0.5 && Math.abs(this.shiftY) < 0.5) this.camera.clearViewOffset();
    else this.camera.setViewOffset(w, h, -this.shiftX, this.shiftY, w, h);
    this.labelsDirty = Math.max(this.labelsDirty, 1);
  }

  private resize(): void {
    // 내려놓은 동안에는 버퍼를 다시 잡지 않는다 — 돌아올 때 지금 크기로 한 번 잡는다.
    if (this.released) return;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.applyShift();
    // 브라우저 확대/축소가 바뀌면 화소 비율도 바뀐다. 처음 값에 묶어 두면 필요 이상으로 그리거나 흐려진다.
    this.renderer.setPixelRatio(this.pixelRatio(w, h));
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.rectDirty = true;
    this.labelsDirty = 3;
  }

  /** 기기 화소 비율을 따르되, 한 프레임의 화소 수가 상한을 넘지 않게 한다. */
  private pixelRatio(w: number, h: number): number {
    const native = Math.min(window.devicePixelRatio, 2);
    return Math.min(native, Math.sqrt(MAX_PIXELS / (w * h)));
  }

  setTheme(theme: Theme): void {
    this.env.setTheme(theme);
    (this.scene.fog as THREE.Fog).color.set(FOG[theme]);
    // 쉬는 중이어도 바뀐 하늘을 다음 프레임에 바로 그린다.
    this.wake();
  }

  /** Space 를 누르고 있는 동안에는 왼쪽 드래그가 회전이 아니라 맵 이동이다(Figma 식). */
  setPanMode(on: boolean): void {
    this.controls.mouseButtons.LEFT = on ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
    this.container.classList.toggle("panning", on);
  }

  /** 스냅샷을 장면에 반영한다: 배치가 바뀌었으면 무대를 다시 짓고, 배우를 만들고 치우고 갱신한다. */
  sync(snapshot: WorldSnapshot): void {
    // 장면이 덮여 있고 초기 무대가 이미 지어졌다면, 매초 3D/이름표 DOM 을 갱신하지 않고 최신 스냅샷만 보관한다.
    if (this.covered && this.layoutKey !== null) {
      this.pendingSnapshot = snapshot;
      return;
    }
    this.pendingSnapshot = null;
    // 집터의 구성(어느 스페이스가 어느 저장소의 본채·별채인지)이 바뀔 때만 무대를 다시 짓는다.
    const lots = groupLots(snapshot.workspaces);
    const key = lotsKey(lots);
    let labelsChanged = false;
    if (key !== this.layoutKey) {
      const first = this.layoutKey === null;
      this.layoutKey = key;
      this.layout = buildLayout(lots);
      this.env.rebuild(this.layout, snapshot.workspaces);
      if (first) this.overview(false);
      this.shadowAt = 0;
      labelsChanged = true;
    } else {
      for (const ws of snapshot.workspaces) if (this.env.labelSign(ws)) labelsChanged = true;
    }

    const seen = new Set<string>();
    let actorsChanged = false;
    for (const view of snapshot.agents) {
      seen.add(view.id);
      const actor = this.actors.get(view.id);
      if (actor && actor.view.vendor === view.vendor) {
        // 고른 캐릭터가 다른 자리로 가도(지시를 받아 광장에서 집으로, 일을 마치고 광장으로) 카메라는 따라가지 않는다 —
        // 지시할 때마다 화면이 섬을 가로질러 어지러웠다. 카메라는 고를 때만 움직이고, 다시 보려면 한 번 더 고른다.
        if (actor.apply(view)) labelsChanged = true;
        continue;
      }
      if (actor) this.removeActor(view.id);
      const created = new Actor(
        view,
        (id) => this.callbacks.onSelect(id),
        (id) => this.setHover(id),
      );
      created.selected = view.id === this.selectedId;
      this.actors.set(view.id, created);
      this.scene.add(created.group);
      actorsChanged = true;
      labelsChanged = true;
    }
    for (const id of [...this.actors.keys()]) {
      if (!seen.has(id)) {
        this.removeActor(id);
        actorsChanged = true;
        labelsChanged = true;
      }
    }
    if (actorsChanged) {
      this.actorList = [...this.actors.values()];
      this.hitList = this.actorList.map((a) => a.hit);
      this.placeKey = "";
      this.shadowAt = 0;
    }

    if (this.syncShells(snapshot)) labelsChanged = true;
    const projects = snapshot.projects;
    if (projects !== this.lastProjects || actorsChanged) {
      this.lastProjects = projects;
      let nextCoordKey = "";
      if (projects && projects.length > 0) {
        for (let i = 0; i < projects.length; i += 1) {
          const cid = projects[i]!.coordinatorPaneId;
          if (cid) nextCoordKey += `${cid}\n`;
        }
      }
      if (nextCoordKey !== this.coordKey || actorsChanged) {
        this.coordKey = nextCoordKey;
        const coordSet = nextCoordKey ? new Set(nextCoordKey.slice(0, -1).split("\n")) : null;
        for (const [id, actor] of this.actors) {
          if (actor.setCoordinator(Boolean(coordSet?.has(id)))) labelsChanged = true;
        }
      }
    }
    this.place(snapshot.agents);
    if (this.filterPass) {
      for (const actor of this.actors.values()) {
        const muted = !this.filterPass(actor.view);
        if (muted !== actor.muted) {
          actor.muted = muted;
          labelsChanged = true;
        }
      }
    }
    if (labelsChanged) this.labelsDirty = 3;
    let working = 0;
    let blocked = 0;
    let done = 0;
    for (let i = 0; i < snapshot.agents.length; i += 1) {
      const s = snapshot.agents[i]!.status;
      if (s === "working") working += 1;
      else if (s === "blocked") blocked += 1;
      else if (s === "done") done += 1;
    }
    const prevWorking = this.hasWorking;
    this.hasWorking = working > 0;
    setBeatNeeds(this.hasWorking, blocked > 0);
    this.env.setSignal(blocked, done);
    if ((this.hasWorking && !prevWorking) || (labelsChanged && this.deepAmbient)) this.wake();
  }

  /** 셸 pane 마다 집 앞에 단말기를 하나 세운다. 누르면 그 셸의 터미널을 본다. */
  private syncShells(snapshot: WorldSnapshot): boolean {
    const shells = snapshot.panes.filter((p) => !p.agentId && this.layout.plots.has(p.workspaceId));
    const key = `${this.layoutKey}#${shells.map((p) => p.id).join("|")}`;
    if (key === this.shellKey) return false;
    this.shellKey = key;
    for (const group of this.shells.values()) {
      this.scene.remove(group);
      group.traverse((o) => {
        if (o.userData.label instanceof HTMLElement) this.labels.detach(o.userData.label);
      });
    }
    this.shells.clear();
    const assets = shells.length > 0 ? shellAssets() : undefined;
    const perPlot = new Map<string, number>();
    for (const pane of shells) {
      const plot = this.layout.plots.get(pane.workspaceId)!;
      const k = perPlot.get(pane.workspaceId) ?? 0;
      perPlot.set(pane.workspaceId, k + 1);
      const group = new THREE.Group();
      group.position.copy(shellSpot(plot, k));
      group.rotation.y = plot.facing;
      const stand = new THREE.Mesh(assets!.standGeo, assets!.standMat);
      stand.position.y = 0.25;
      stand.castShadow = true;
      const screen = new THREE.Mesh(assets!.screenGeo, assets!.screenMat);
      screen.position.set(0, 0.76, 0);
      screen.rotation.x = -0.22;
      screen.castShadow = true;
      const el = document.createElement("button");
      el.type = "button";
      el.className = "shell-tag";
      el.textContent = ">_";
      el.title = `${t("셸 {id}", { id: pane.id })}${pane.label ? ` · ${pane.label}` : ""}`;
      el.addEventListener("click", () => this.callbacks.onSelect(pane.id));
      const tag = new THREE.Object3D();
      tag.position.set(0, 1.25, 0);
      tag.userData.label = el;
      // 셸 표시는 가장 덜 급하다. 다른 이름표와 겹치면 숨는다(단말기 자체는 그대로 보이고 눌린다).
      this.labels.attach({ el, anchor: tag, center: SHELL_CENTER, order: pane.id, rank: () => 6, sizes: () => SHELL_SIZES, hideable: () => true });
      group.add(stand, screen, tag);
      this.shells.set(pane.id, group);
      this.scene.add(group);
    }
    return true;
  }

  /** 광장 순번과 집터 안 순번을 매긴다 — 먼저 끝난 에이전트가 광장 앞자리에 선다. */
  private place(agents: readonly AgentView[]): void {
    let key = "";
    for (let i = 0; i < agents.length; i += 1) {
      const a = agents[i]!;
      const bucket = a.status === "unknown" ? "idle" : a.status;
      key += `${a.id}\0${a.workspaceId}\0${bucket}\0${bucket === "done" ? a.statusSince : 0}\n`;
    }
    if (key === this.placeKey) return;
    this.placeKey = key;

    const done: AgentView[] = [];
    const groups = new Map<string, AgentView[]>();
    for (let i = 0; i < agents.length; i += 1) {
      const a = agents[i]!;
      if (a.status === "done") {
        done.push(a);
        continue;
      }
      const bucket = a.status === "unknown" ? "idle" : a.status;
      const k = `${a.workspaceId}|${bucket}`;
      let list = groups.get(k);
      if (!list) {
        list = [];
        groups.set(k, list);
      }
      list.push(a);
    }
    done.sort((a, b) => a.statusSince - b.statusSince || a.id.localeCompare(b.id));
    for (let i = 0; i < done.length; i += 1) {
      const actor = this.actors.get(done[i]!.id);
      if (actor && (actor.placement.plaza !== i || actor.placement.inPlot !== 0)) {
        actor.placement = { plaza: i, inPlot: 0 };
      }
    }
    for (const list of groups.values()) {
      list.sort((a, b) => a.id.localeCompare(b.id));
      for (let i = 0; i < list.length; i += 1) {
        const actor = this.actors.get(list[i]!.id);
        if (actor && (actor.placement.plaza !== 0 || actor.placement.inPlot !== i)) {
          actor.placement = { plaza: 0, inPlot: i };
        }
      }
    }
  }

  private removeActor(id: string): void {
    const actor = this.actors.get(id);
    if (!actor) return;
    this.scene.remove(actor.group);
    actor.dispose();
    this.actors.delete(id);
    if (this.hoveredId === id) this.hoveredId = null;
  }

  /** 고른 에이전트를 표시하고, fly 면 카메라가 그 자리를 비춘다. 고른 것을 다시 고르면(다른 데를 보다가) 다시 비춘다. */
  select(id: string | null, fly = true): void {
    const before = this.selectedId;
    if (id === before && !(id && fly)) return;
    this.labelsDirty = 3;
    // 고르는 것은 어떻게 골랐든(목록에서 키보드로, 알림을 눌러서) 조작이다 — 다가가는 동안은 주사율 그대로 그린다.
    // 포인터나 키 입력만 조작으로 치면 그 밖의 길로 고른 때는 카메라가 초당 30장으로 끊겨 움직인다.
    if (fly) {
      this.lastInputAt = performance.now();
      this.wake();
    } else if (id !== before) this.ease();
    if (id && !before && fly) {
      // 돌아오는 중에 다시 골랐으면, 가던 곳이 돌아갈 자리다.
      const returning = this.flight?.position ? this.flight : null;
      this.home = { target: (returning?.target ?? this.controls.target).clone(), position: (returning?.position ?? this.camera.position).clone() };
    }
    this.selectedId = id;
    if (!id) {
      // 고르기를 풀면 다가가기 전에 보던 자리와 배율로 돌아간다. 고른 주민이 사라져 풀린 것(fly 가 false)이면 보던 자리에
      // 그대로 둔다 — 내보내기를 눌렀을 뿐인데 화면이 섬 전체로 물러나면 어지럽다.
      if (before && this.home && fly) {
        this.flight = { target: this.home.target, position: this.home.position, distance: this.home.position.distanceTo(this.home.target), at: performance.now() };
      }
      this.home = null;
    }
    for (const [actorId, actor] of this.actors) actor.selected = actorId === id;
    if (this.covered && this.layoutKey !== null) {
      this.pendingSelectFly = Boolean(id && fly);
      return;
    }
    this.pendingSelectFly = false;
    if (id && fly) this.restage();
  }

  /** 고른 것이 있는 자리를 비춘다. */
  private restage(): void {
    const id = this.selectedId;
    if (!id) return;
    const actor = this.actors.get(id);
    const shell = this.shells.get(id);
    if (actor) this.showStage(this.stageOf(actor), actor);
    else if (shell) this.showStage(this.stageAt(this.plotNear(shell.position)), undefined, shell.position);
    else if (id.startsWith("ws:")) this.flyToPlot(id.slice(3));
  }

  /**
   * 고른 캐릭터가 있는(있게 될) 자리 — 그 집터 전체나 광장 — 와 그것이 다 들어오는 거리.
   *
   * 캐릭터 하나에 바짝 다가가지 않고 사는 곳을 비춘다. 한 사람만 크게 보이는 화면은 옆 창들이 이미 말하는 것을 되풀이할
   * 뿐이고, 고를 때마다 카메라가 섬을 가로질러 다가갔다 따라다녀 어지러웠다. 집터를 비추면 같은 집의 다른 주민을 골라도
   * 카메라는 그대로다. 걷는 중이면 가고 있는 곳을 비춘다 — 따라가지 않아도 캐릭터가 화면 안으로 걸어 들어온다.
   */
  private stageOf(actor: Actor): { target: THREE.Vector3; distance: number; reach: number } {
    const plot = actor.view.status === "done" ? undefined : this.layout.plots.get(actor.view.workspaceId);
    return this.stageAt(plot);
  }

  private stageAt(plot: Plot | undefined): { target: THREE.Vector3; distance: number; reach: number } {
    let target = new THREE.Vector3(0, 0.8, 0);
    // 광장의 바깥 고리까지.
    let reach = PLAZA_REACH;
    if (plot) {
      const span = (houses: readonly Plot[]): void => {
        target = houses.reduce((sum, house) => sum.add(house.center), new THREE.Vector3()).divideScalar(houses.length).setY(0.8);
        reach = Math.max(...houses.map((house) => house.center.distanceTo(target) + YARD_REACH * house.scale));
      };
      span(this.layout.lots.find((lot) => lot.houses.includes(plot))?.houses ?? [plot]);
      // 별채가 여럿 늘어선 집터는 다 담으면 캐릭터가 점이 된다 — 그때는 그 집만 비춘다.
      if (reach > LOT_REACH_MAX) span([plot]);
    }
    // 패널과 무대에 덮이지 않은 자리가 좁을수록 같은 것을 담으려면 더 물러서야 한다.
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    const free = Math.min((w - this.inset.left - this.inset.right) / w / 0.5, (h - this.inset.bottom) / h / 0.7);
    const distance = Math.max(STAGE_MIN, STAGE_BASE + reach * STAGE_PER_REACH) / Math.min(1, Math.max(free, 0.55));
    return { target, distance: Math.min(distance, this.controls.maxDistance), reach };
  }

  private plotNear(at: THREE.Vector3): Plot | undefined {
    let best: Plot | undefined;
    for (const plot of this.layout.plots.values()) if (!best || plot.center.distanceTo(at) < best.center.distanceTo(at)) best = plot;
    return best;
  }

  /** 이 자리가 패널과 무대에 덮이지 않은 화면 안쪽에 보이는가. */
  private inFreeView(at: THREE.Vector3): boolean {
    const p = this.probe.copy(at).setY(0.9).project(this.camera);
    if (p.z > 1) return false;
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    const x = (p.x * 0.5 + 0.5) * w;
    const y = (0.5 - p.y * 0.5) * h;
    return x > this.inset.left + FREE_MARGIN && x < w - this.inset.right - FREE_MARGIN && y > FREE_TOP && y < h - this.inset.bottom - FREE_MARGIN;
  }

  /**
   * 자리를 비춘다. 이미 그 자리를 보고 있고 고른 것이 가려지지 않았으면 카메라를 움직이지 않는다.
   * 무대(터미널 화면)가 열리며 시야가 위로 올라가는 중이면 그 뒤의 자리로 따진다 — 지금은 보여도 곧 무대 밑으로 들어간다.
   */
  private showStage(stage: { target: THREE.Vector3; distance: number; reach: number }, actor?: Actor, at: THREE.Vector3 = actor!.group.position): void {
    const now = performance.now();
    // 같은 자리로 가는 중이면 가던 길을 그대로 간다. 그새 창이 열려 빈 자리가 달라졌으면 거리만 고친다.
    if (this.flight && this.flight.target.distanceTo(stage.target) < 0.5) {
      this.flight.position?.sub(this.flight.target).setLength(stage.distance).add(this.flight.target);
      this.flight.distance = stage.distance;
      return;
    }
    const distance = this.distance();
    const settled = Math.abs(this.shiftY - this.inset.bottom / 2) < 1 && Math.abs(this.shiftX - (this.inset.left - this.inset.right) / 2) < 1;
    const here = !this.flight && settled && this.controls.target.distanceTo(stage.target) < stage.reach && distance <= stage.distance * 1.35 && this.inFreeView(at);
    if (here) {
      const position = actor ? this.clearView(actor, this.controls.target, distance) : undefined;
      if (position) this.flight = { target: this.controls.target.clone(), distance, position, at: now };
      return;
    }
    this.flight = { target: stage.target, distance: stage.distance, position: actor ? this.clearView(actor, stage.target, stage.distance) : undefined, at: now };
  }

  /**
   * 고른 캐릭터가 가려지지 않는 카메라 자리. 지금 보는 방향 그대로 다가가도 보이면 undefined.
   *
   * 다가가는 방향에 집이나 나무가 서 있으면 고른 캐릭터가 그 뒤에 숨는다(특히 문 앞에서 일하는 캐릭터가 지붕 뒤로).
   * 지금 방향에서 좌우로 조금씩 돌려 가며 캐릭터까지 시야가 트였는지 광선으로 확인하고, 가장 덜 돌아도 되는 자리를 고른다.
   * 고를 때 한 번 하는 일이라 광선 수십 개의 비용은 문제가 되지 않는다.
   */
  private clearView(actor: Actor, target: THREE.Vector3, distance: number): THREE.Vector3 | undefined {
    const offset = this.camera.position.clone().sub(this.controls.target);
    if (offset.lengthSq() < 1e-6) return undefined;
    offset.normalize();
    const blockers: THREE.Object3D[] = [];
    this.env.group.traverse((o) => {
      if (o instanceof THREE.Mesh) blockers.push(o);
    });
    const feet = actor.group.position;
    const marks = VIEW_HEIGHTS.map((y) => new THREE.Vector3(feet.x, y, feet.z));
    const eye = new THREE.Vector3();
    const dir = new THREE.Vector3();
    let best: THREE.Vector3 | undefined;
    let least = Number.POSITIVE_INFINITY;
    for (const degrees of VIEW_TURNS) {
      eye.copy(offset).applyAxisAngle(UP, (degrees * Math.PI) / 180).multiplyScalar(distance).add(target);
      let hidden = 0;
      for (const mark of marks) {
        dir.copy(mark).sub(eye);
        const reach = dir.length();
        this.sight.set(eye, dir.divideScalar(reach));
        // 캐릭터 바로 곁의 소품(작업대, 텃밭)은 가리는 것으로 치지 않는다.
        this.sight.far = reach - 0.9;
        if (this.sight.intersectObjects(blockers, false).length > 0) hidden += 1;
      }
      if (hidden < least) {
        least = hidden;
        best = degrees === 0 ? undefined : eye.clone();
        if (hidden === 0) break;
      }
    }
    return best;
  }

  /** 로스터 필터: 통과하지 못한 배우를 흐리게 한다. null 이면 모두 또렷하게. */
  setFilter(pass: ((view: AgentView) => boolean) | null): void {
    this.filterPass = pass;
    if (this.covered && this.layoutKey !== null) {
      this.filterDirty = true;
      return;
    }
    this.filterDirty = false;
    this.applyFilterToActors(true);
  }

  /** 저장된 로스터 필터를 현재 배우들에게 반영한다. */
  private applyFilterToActors(easeOnChange: boolean): void {
    const pass = this.filterPass;
    let changed = false;
    for (const actor of this.actors.values()) {
      const muted = pass ? !pass(actor.view) : false;
      changed ||= muted !== actor.muted;
      actor.muted = muted;
    }
    // 걸러진 이름표는 자리 차례에서 밀린다 — 아무도 걷지 않는 화면에서도 바로 다시 놓는다.
    this.labelsDirty = 3;
    // 검색어를 치는 동안 걸러지는 캐릭터가 그대로면 장면에는 바뀌는 것이 없다.
    if (changed && easeOnChange) this.ease();
  }

  /** 덮여 있던 동안 미뤄 둔 스냅샷·필터·선택 카메라 이동을 한 번에 맞춘다. */
  private flushPending(): void {
    const snapshot = this.pendingSnapshot;
    this.pendingSnapshot = null;
    if (snapshot) this.sync(snapshot);
    if (this.filterDirty) {
      this.filterDirty = false;
      this.applyFilterToActors(false);
    }
    if (this.pendingSelectFly) {
      this.pendingSelectFly = false;
      if (this.selectedId) {
        this.lastInputAt = performance.now();
        this.restage();
      }
    } else if (this.flight) {
      this.flight.at = performance.now();
    }
  }

  setExternalHover(id: string | null): void {
    this.hasPendingHover = false;
    this.setHover(id, false);
  }

  private setHover(id: string | null, notify = true): void {
    if (id === this.hoveredId) return;
    this.hoveredId = id;
    for (const [actorId, actor] of this.actors) actor.hovered = actorId === id;
    // 올려놓은 이름표는 접혀 있었어도 다 펴져야 한다 — 카메라도 캐릭터도 가만히 있는 화면에서도.
    this.labelsDirty = 3;
    this.renderer.domElement.style.cursor = id ? "pointer" : "";
    this.ease();
    if (notify) this.callbacks.onHover(id);
  }

  /**
   * 이 입력이 장면을 움직이는가: 장면 위의 포인터·휠·누르기, 글을 치는 중이 아닐 때의 키(단축키·Space 로 밀기).
   * 장면 밖을 누른 것은 치지 않는다 — 휴대폰은 모든 입력이 누르기라, 목록을 넘기거나 위 막대를 누르기만 해도 장면을
   * 2.5초씩 주사율 그대로 그렸다(휴대폰 크기 실측: 렌더러가 코어의 21% → 44%). 단추가 장면을 움직일 때는 그 일이
   * 스스로 깨운다: 한눈에 보기와 고르기는 카메라가 옮겨 가는 동안, 패널 여닫기는 setInsets, 낮밤 바꾸기는 setTheme.
   */
  private aimedAtScene(e: Event): boolean {
    const target = e.target instanceof Element ? e.target : null;
    if (e.type === "keydown") return target?.closest("input, textarea, select, [contenteditable], dialog") == null;
    return target !== null && this.container.contains(target);
  }

  /** 다음 화면 박자에 tick 을 한 번만 건다. */
  private scheduleFrame(): void {
    if (this.raf === 0) this.raf = requestAnimationFrame(this.tick);
  }

  /** 느긋하게 쉬는 중이었으면 다음 차례를 기다리지 않고 바로 그린다. */
  private wake(): void {
    if (this.idling) {
      this.idling = false;
      this.skip = 0;
    }
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dueAt = 0;
    this.scheduleFrame();
  }

  /** 캐릭터의 크기·밝기가 바뀌어 가는 동안은 주사율 그대로 그린다 — 장면 밖에서 시킨 일이어도 전환은 매끄러워야 한다. */
  private ease(): void {
    this.easeUntil = performance.now() + EASE_MS;
    this.wake();
  }

  private distance(): number {
    return this.camera.position.distanceTo(this.controls.target);
  }

  /** 처음 화면으로 돌아간다: 마을 전체가 보이는 자리·배율·각도. */
  overview(animate = true): void {
    this.home = null;
    this.pendingSelectFly = false;
    // 세로로 긴 화면(휴대폰)은 가로 시야가 좁아 같은 거리에서는 섬의 양옆이 잘린다. 좁은 만큼 물러서되,
    // 캐릭터가 점이 되지 않을 만큼만.
    const narrow = Math.min(Math.max(1, 1.6 / this.freeAspect()), 1.9);
    const distance = Math.min((this.layout.islandRadius * 2.35 + 6) * narrow, this.controls.maxDistance);
    const target = new THREE.Vector3(0, 0.5, 1.5);
    const position = target.clone().addScaledVector(new THREE.Vector3(0, 0.72, 0.7).normalize(), distance);
    if (animate) {
      this.flight = { target, distance, position, at: performance.now() };
      this.wake();
      return;
    }
    this.controls.target.copy(target);
    this.camera.position.copy(position);
    this.controls.update();
  }

  private flyToPlot(workspaceId: string): void {
    const plot = this.layout.plots.get(workspaceId);
    if (plot) this.flight = { target: plot.center.clone().setY(0.8), distance: 21, at: performance.now() };
  }

  private getCanvasRect(): { left: number; top: number; width: number; height: number } {
    if (this.rectDirty) {
      const r = this.renderer.domElement.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        this.canvasRect.left = r.left;
        this.canvasRect.top = r.top;
        this.canvasRect.width = r.width;
        this.canvasRect.height = r.height;
        this.rectDirty = false;
      }
    }
    return this.canvasRect;
  }

  private pickAt(clientX: number, clientY: number): string | null {
    if (this.hitList.length === 0) return null;
    const rect = this.getCanvasRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.pickHits.length = 0;
    this.raycaster.intersectObjects(this.hitList, false, this.pickHits);
    return (this.pickHits[0]?.object.userData.actorId as string | undefined) ?? null;
  }

  /** 손가락이 빗나갔을 때: 닿은 자리 가까이에 있는 캐릭터. */
  private snapAt(clientX: number, clientY: number): string | null {
    const rect = this.getCanvasRect();
    const hit = nearestHit(this.hitList, this.camera, rect.width, rect.height, clientX - rect.left, clientY - rect.top, TOUCH_SNAP_PX);
    return (hit?.userData.actorId as string | undefined) ?? null;
  }

  private onPointerMove(e: PointerEvent): void {
    if (e.buttons !== 0 || e.pointerType === "touch") {
      this.hasPendingHover = false;
      return;
    }
    this.pendingHoverX = e.clientX;
    this.pendingHoverY = e.clientY;
    this.hasPendingHover = true;
  }

  private onPointerUp(e: PointerEvent): void {
    const down = this.downAt;
    this.downAt = null;
    // 끌어서 카메라를 돌린 것은 클릭이 아니다.
    if (!isTap(down, e)) return;
    this.hasPendingHover = false;
    this.callbacks.onSelect(this.pickAt(e.clientX, e.clientY) ?? (e.pointerType === "touch" ? this.snapAt(e.clientX, e.clientY) : null));
  }

  /** 예약된 타이머·rAF 를 즉시 취소하고 루프를 멈춰 둔다. */
  private pauseLoop(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.raf !== 0) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    this.dueAt = 0;
    this.chained = false;
    this.parked = true;
  }

  /** 화면이 다른 것에 덮여 있는 동안에는 그리기를 멈추고, 걷히면 바로 이어 그린다. */
  setCovered(covered: boolean): void {
    this.covered = covered;
    if (covered) {
      this.pauseLoop();
      return;
    }
    if (!this.released) this.flushPending();
    if (!this.parked || this.released) return;
    this.parked = false;
    this.clock.getDelta(); // 덮여 있던 동안은 흐르지 않은 것으로 친다 — 걷히는 순간 캐릭터가 건너뛰지 않게.
    this.scheduleFrame();
  }

  /** 큰 모달 대화상자가 열려 있는 동안에는 뒤의 3D 장면을 곁눈질(초당 3장)으로 낮춘다. */
  setDialogOpen(open: boolean): void {
    if (open === this.dialogOpen) return;
    this.dialogOpen = open;
    if (!open) {
      this.lastSeenAt = performance.now();
      this.wake();
    }
  }

  /**
   * 지금 몇 ms 간격으로 그릴지: 조작 중 0(주사율 그대로, 60Hz 넘는 화면은 박자를 걸러 60장 언저리 — ACTIVE_FRAME_MS), 가만히 두면 30장쯤, 곁눈질 화면이면 3장.
   * 카메라가 옮겨 가는 중(flight)이면 조작 중이다 — 닿으면 flight 는 지워진다.
   */
  private pace(now: number): number {
    if (this.dialogOpen) return AMBIENT_FRAME_MS;
    if (this.flight !== null || now - this.lastInputAt < ACTIVE_MS || now < this.easeUntil) return 0;
    const quiet = now - Math.max(this.lastInputAt, this.lastSeenAt);
    if (touchDevice.matches && !this.walking && !this.hasWorking && quiet > DEEP_AMBIENT_AFTER_TOUCH_MS) return DEEP_AMBIENT_FRAME_MS;
    return quiet > (touchDevice.matches ? AMBIENT_AFTER_TOUCH_MS : AMBIENT_AFTER_MS) || !document.hasFocus() ? AMBIENT_FRAME_MS : IDLE_FRAME_MS;
  }

  /**
   * 한 프레임을 그리고 다음 차례를 잡는다.
   *
   * 조작 중(60장)과 평소(30장)는 rAF 박자 거르기(skip)로 화면 박자에 딱 맞춰 그린다.
   * 평소 30장을 타이머(setTimeout)로 쉬면 유휴 상태에서 브라우저가 즉시 그리며 직전 박자 시각을 돌려주거나
   * 4ms 여유를 넘겨 다음 박자로 밀려, 60Hz 에서 16.7ms↔50.0ms 로 번갈아 뚝뚝 끊겼다. 그리는 것이 없는
   * 박자는 크롬이 화면을 내보내지 않고, 박자 거르기 동안 주사율(60Hz↔120Hz)도 계속 잴 수 있다.
   * 곁눈질 화면(초당 3장, 333ms)만 타이머로 푹 쉰다.
   */
  private readonly tick = (stamp?: number): void => {
    this.raf = 0;
    if (this.covered || this.released) {
      this.parked = true;
      this.dueAt = 0;
      return;
    }
    const chained = this.chained;
    this.chained = false;
    if (chained && this.skip > 0) {
      this.skip -= 1;
      if (stamp !== undefined && this.lastStamp > 0) this.sampleRefresh(stamp - this.lastStamp);
      this.lastStamp = stamp ?? 0;
      this.chained = true;
      this.scheduleFrame();
      return;
    }
    this.frame();
    const now = performance.now();
    const pace = this.pace(now);
    // 곁눈질 화면에서는 이름표가 비켜 서는 transition 을 끈다(스타일시트의 body[data-ambient]). 장면은 초당 3장 이하로 끊어
    // 그리는데 transition 은 0.18초 동안 화면 박자마다 한 장씩 내보내, 걷는 캐릭터의 이름표가 한 번 비켜 설 때마다 11장이 더 나갔다.
    const isAmbient = pace >= AMBIENT_FRAME_MS;
    if (isAmbient !== this.ambient) {
      this.ambient = isAmbient;
      document.body.toggleAttribute("data-ambient", this.ambient);
    }
    this.deepAmbient = pace >= DEEP_AMBIENT_FRAME_MS;
    if (pace === 0 || pace === IDLE_FRAME_MS) {
      // 연달아 온 프레임 사이의 간격이 화면이 바뀌는 간격이다. 창을 다른 모니터로 옮기면 따라 바뀐다.
      if (chained && stamp !== undefined && this.lastStamp > 0) this.sampleRefresh(stamp - this.lastStamp);
      this.lastStamp = stamp ?? 0;
      this.dueAt = 0;
      this.chained = true;
      this.idling = pace === IDLE_FRAME_MS;
      // 조작 중: 60Hz 이하 0, 120Hz 면 1(60장). 평소: 60Hz 면 1(30장), 120Hz 면 3(30장).
      this.skip =
        pace === 0
          ? FORCED_SKIP || Math.max(0, Math.floor(ACTIVE_FRAME_MS / this.refreshMs + 0.05) - 1)
          : Math.max(0, Math.ceil((IDLE_FRAME_MS - 1) / this.refreshMs) - 1);
      this.scheduleFrame();
      return;
    }
    this.idling = false;
    this.skip = 0;
    this.lastStamp = 0;
    // 곁눈질 화면(초당 3장): 간격을 화면 박자의 배수로 올림해 타이머로 쉰다.
    const period = Math.ceil((pace - 1) / this.refreshMs) * this.refreshMs;
    const base = this.dueAt > 0 && Math.abs(this.lastFrameAt - this.dueAt) < period ? this.dueAt : this.lastFrameAt;
    this.dueAt = base + period;
    if (stamp !== undefined) this.dueAt = stamp + Math.round((this.dueAt - stamp) / this.refreshMs) * this.refreshMs;
    const wait = this.dueAt - now;
    if (wait < 6) this.scheduleFrame();
    else {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.scheduleFrame();
      }, wait - 4);
    }
  };

  private sampleRefresh(ms: number): void {
    // 한두 프레임을 거른 간격이나 탭 전환 뒤의 긴 간격은 버린다(30Hz~360Hz).
    if (ms < 2.5 || ms > 34) return;
    const samples = this.refreshSamples;
    samples[this.refreshCursor] = ms;
    this.refreshCursor = (this.refreshCursor + 1) % samples.length;
    if (this.refreshCount < samples.length) this.refreshCount += 1;
    const n = this.refreshCount;
    if (n < 9) return;
    // 재사용 버퍼에 옮겨 삽입 정렬로 중앙값을 구한다(n ≤ 31, 힙 할당 없음).
    const sorted = this.refreshSorted;
    for (let i = 0; i < n; i += 1) {
      const v = samples[i]!;
      let j = i - 1;
      while (j >= 0 && sorted[j]! > v) {
        sorted[j + 1] = sorted[j]!;
        j -= 1;
      }
      sorted[j + 1] = v;
    }
    this.refreshMs = sorted[n >> 1]!;
  }

  private frame(): void {
    const now = performance.now();
    // 이름표의 깜빡임과 일하는 로고는 이 프레임에 묻어 넘어간다 — 따로 화면을 내보내지 않게.
    beat(now, Math.min(now - this.lastFrameAt, AMBIENT_FRAME_MS));
    this.lastFrameAt = now;
    if (this.hasPendingHover) {
      this.hasPendingHover = false;
      this.setHover(this.pickAt(this.pendingHoverX, this.pendingHoverY));
    }

    const dt = Math.min(this.clock.getDelta(), MAX_STEP_S);
    const t = this.clock.elapsedTime;

    const actors = this.actorList;
    let walking = false;
    let activeShadow = false;
    for (const actor of actors) {
      actor.update(t, dt, this.layout, this.camera);
      walking ||= actor.moving;
      activeShadow ||= actor.shadowActive;
    }
    this.walking = walking;
    // 걸어가는 동안에는 서로 겹치지 않게 살짝 비켜 간다. 자리에 닿은 배우는 밀지도 밀리지도 않는다.
    for (let i = 0; i < actors.length; i += 1) {
      for (let j = i + 1; j < actors.length; j += 1) {
        const moving = Number(actors[i]!.transit) + Number(actors[j]!.transit);
        if (moving === 0) continue;
        const a = actors[i]!.group.position;
        const b = actors[j]!.group.position;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const d = Math.hypot(dx, dz);
        if (d >= 1.25 || d < 1e-4) continue;
        // 한쪽만 걷는 중이면 걷는 쪽이 다 비킨다.
        const push = (((1.25 - d) / d) * Math.min(1, dt * 8)) / moving;
        if (actors[i]!.transit) actors[i]!.nudge(-dx * push, -dz * push);
        if (actors[j]!.transit) actors[j]!.nudge(dx * push, dz * push);
      }
    }

    // 카메라는 고른 캐릭터를 따라다니지 않는다 — 그 캐릭터가 사는 자리를 비추고(showStage) 닿으면 멈춘다.
    // 카메라가 옮겨 가는 양은 떠난 뒤에 흐른 시간으로만 센다. 곁눈질 화면(초당 3장)에서 상태가 바뀌어 떠나면 첫 장의
    // dt 는 쉬던 동안(최대 MAX_STEP_S)이라, 그대로 쓰면 한 장에 80% 를 건너뛰어 화면이 번쩍 바뀐다. 캐릭터는 dt 그대로 걷는다.
    // 닿지 못하는 목표(조작 한계에 걸린 거리 등)를 붙들고 주사율대로 그리기를 이어 가지 않는다.
    if (this.flight && now - this.flight.at > FLIGHT_MAX_MS) this.flight = null;
    const flown = this.flight ? Math.min(dt, Math.max(0, now - this.flight.at) / 1000) : 0;
    if (this.flight?.position) {
      const k = 1 - Math.exp(-flown * 4.2);
      this.controls.target.lerp(this.flight.target, k);
      this.camera.position.lerp(this.flight.position, k);
      if (this.camera.position.distanceTo(this.flight.position) < 0.03) this.flight = null;
    } else if (this.flight) {
      const k = 1 - Math.exp(-flown * 4.2);
      const offset = this.probe.copy(this.camera.position).sub(this.controls.target);
      const distance = offset.length() + (this.flight.distance - offset.length()) * k;
      this.controls.target.lerp(this.flight.target, k);
      this.camera.position.copy(this.controls.target).addScaledVector(offset.normalize(), distance);
      if (this.controls.target.distanceTo(this.flight.target) < 0.02 && Math.abs(distance - this.flight.distance) < 0.05) this.flight = null;
    }

    // 패널이 열리고 닫히면 시야의 한가운데를 빈 자리 쪽으로 부드럽게 옮긴다.
    const wantShift = (this.inset.left - this.inset.right) / 2;
    const wantLift = this.inset.bottom / 2;
    if (Math.abs(wantShift - this.shiftX) > 0.25 || Math.abs(wantLift - this.shiftY) > 0.25) {
      const k = 1 - Math.exp(-dt * 7);
      this.shiftX += (wantShift - this.shiftX) * k;
      this.shiftY += (wantLift - this.shiftY) * k;
      if (Math.abs(wantShift - this.shiftX) <= 0.25) this.shiftX = wantShift;
      if (Math.abs(wantLift - this.shiftY) <= 0.25) this.shiftY = wantLift;
      this.applyShift();
    }

    this.env.update(t, dt);
    this.controls.update();
    // 맵을 밀다가 섬을 잃어버리지 않게, 바라보는 곳이 섬 언저리를 벗어나지 않게 한다.
    const target = this.controls.target;
    const away = Math.hypot(target.x, target.z);
    const limit = this.layout.islandRadius + 4;
    if (away > limit) {
      const dx = target.x * (limit / away - 1);
      const dz = target.z * (limit / away - 1);
      target.x += dx;
      target.z += dz;
      this.camera.position.x += dx;
      this.camera.position.z += dz;
    }
    // 그림자 지도는 걷는 캐릭터가 있으면 매 프레임 다시 그린다 — 한 프레임만 늦어도 그림자가 발밑에서 앞뒤로 떨린다.
    // 아무도 걷지 않으면 활동 자세가 있을 때는 SHADOW_MS, 평소 정적 대기는 SHADOW_IDLE_MS, 곁눈질 정적 대기는 SHADOW_AMBIENT_IDLE_MS 마다 갱신한다.
    const shadowInterval = activeShadow ? SHADOW_MS : this.ambient ? SHADOW_AMBIENT_IDLE_MS : SHADOW_IDLE_MS;
    if (this.walking || now - this.shadowAt >= shadowInterval) {
      this.renderer.shadowMap.needsUpdate = true;
      this.shadowAt = now;
    }
    this.renderer.render(this.scene, this.camera);
    // 이름표(DOM)는 카메라나 캐릭터가 움직였을 때만 다시 놓는다. 가만히 있는 동안 매 프레임 위치와 겹침 순서를
    // 다시 쓰면 그리는 것보다 스타일 계산이 더 든다.
    const cameraMoved = !this.lastCamera.equals(this.camera.matrixWorld);
    if (cameraMoved || this.walking || this.labelsDirty > 0 || this.labels.dirty) {
      // 자세한 모습으로 돌아가려고 기다리는 이름표가 있으면 다음 프레임에도 본다.
      if (this.labels.update(this.camera, now, this.ambient)) this.labelsDirty = Math.max(this.labelsDirty, 1);
      else if (this.labelsDirty > 0) this.labelsDirty -= 1;
      this.lastCamera.copy(this.camera.matrixWorld);
    }
  }
}
