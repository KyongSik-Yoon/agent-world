// 이름표의 깜빡임·들썩임과 일하는 로고의 박자. CSS 애니메이션으로 따로 돌리지 않고, 장면이 한 장 그릴 때 같이 넘긴다.
//
// CSS 애니메이션은 계단식이어도 제 박자가 올 때마다 화면을 한 장씩 더 내보낸다. 그것도 요소마다 시작한 때가 달라
// 서로 겹치지도 않는다. 실제 창에서 재니(4K 60Hz, 에이전트 22명 중 일하는 로고 6개, 띄워만 둔 상태) 장면은 초당
// 12장을 그리는데 화면 출력은 37장이었고, 크롬이 코어의 39% 를 썼다. 화면을 한 장 내보내는 데는 무엇이 바뀌었든
// 고정비가 든다 — 그래서 바꿀 것을 장면의 프레임 안에서 바꿔 그 프레임에 묻어 나가게 한다.
//
// 장면이 그리지 않는 동안(터미널 전체 화면에 덮였을 때, 탭이 가려졌을 때)에는 박자도 선다.
import { hasDetailStrip, onDetailStrip, stepLogos } from "./logos.ts";

interface Tick {
  /** 박자 사이의 간격(ms). */
  readonly every: number;
  at: number;
  run(count: number): void;
  count: number;
}

/** 박자가 홀수 번째인 동안 body 에 이 속성이 붙는다. 모양은 style.css 가 정한다. */
function flip(attribute: string): (count: number) => void {
  return (count) => document.body.toggleAttribute(attribute, count % 2 === 1);
}

/** 일하는 로고가 한 칸 넘어가는 간격(ms). 굽는 칸 수도 여기에 맞춘다(logos.ts). */
export const LOGO_STEP_MS = 240;
/** 일하는 점과 대화상자 진행 막대가 깜빡이는 반주기(ms). */
const BEAT_MS = 600;
/** solo 타이머가 rAF 경계로 몇 ms 일찍 깨어나도 헛돌지 않게 허용하는 여유(ms). */
const SOLO_SLOP_MS = 16;

const logoTick: Tick = { every: LOGO_STEP_MS, at: 0, count: 0, run: stepLogos };
// 일하는 에이전트의 점과 대화상자 진행 막대: 0.6초마다 흐려졌다 돌아온다.
const beatTick: Tick = { every: BEAT_MS, at: 0, count: 0, run: flip("data-beat") };
// 확인이 필요한 에이전트의 점은 두 배로 빨리 깜빡이고, 말풍선은 0.45초마다 들썩인다.
const quickTick: Tick = { every: 300, at: 0, count: 0, run: flip("data-beat-quick") };
const nudgeTick: Tick = { every: 450, at: 0, count: 0, run: flip("data-beat-nudge") };

const ticks: Tick[] = [logoTick, beatTick, quickTick, nudgeTick];

/** 장면에 working / blocked 에이전트가 있는지 — 해당 대상이 없으면 body[data-beat*] 속성 토글을 건너뛰어 유휴 스타일 재계산을 없앤다. */
let needWorking = false;
let needBlocked = false;

function resetTick(tick: Tick): void {
  if (tick.count % 2 === 1) tick.run((tick.count = 0));
}

function tickNeeded(tick: Tick): boolean {
  if (tick === beatTick) return needWorking || beatHolders > 0;
  if (tick === quickTick || tick === nudgeTick) return needBlocked;
  return true;
}

/** 현재 스냅샷의 working·blocked 유무를 알린다. 해당 상태가 사라지면 잔여 body 박자 속성을 즉시 내린다. */
export function setBeatNeeds(working: boolean, blocked: boolean): void {
  if (working === needWorking && blocked === needBlocked) return;
  needWorking = working;
  needBlocked = blocked;
  if (!needWorking && beatHolders === 0) resetTick(beatTick);
  if (!needBlocked) {
    resetTick(quickTick);
    resetTick(nudgeTick);
  }
}

/**
 * 장면의 다음 프레임에 얹어 할 일들. 제 requestAnimationFrame 으로 그리면 장면이 쉬는 사이에 화면을 한 장 더 내보낸다 —
 * 곁눈질 화면(초당 3장)에서 0.4초마다 바뀌는 터미널 미리보기가 그렇게 출력을 두 배로 늘렸다.
 */
const riders = new Set<() => void>();
let stranded: ReturnType<typeof setTimeout> | undefined;
/** 장면이 이만큼 그리지 않으면(덮였거나 멈췄다) 기다리지 않고 따로 그린다. 곁눈질 화면의 간격(333ms)보다 길다. */
const RIDE_WAIT_MS = 700;

function flush(): void {
  clearTimeout(stranded);
  stranded = undefined;
  if (riders.size === 0) return;
  const run = [...riders];
  riders.clear();
  for (const fn of run) fn();
}

/** 장면의 다음 프레임 안에서 fn 을 부른다. 돌려주는 함수로 무른다. */
export function rideFrame(fn: () => void): () => void {
  riders.add(fn);
  // 장면이 멈춰 있으면 얹을 프레임이 오지 않는다 — 기다리지 않고 바로 그린다.
  stranded ??= setTimeout(() => requestAnimationFrame(flush), covered ? 0 : RIDE_WAIT_MS);
  return () => riders.delete(fn);
}

const stillness = matchMedia("(prefers-reduced-motion: reduce)");
const touchDevice = matchMedia("(pointer: coarse)");
/**
 * 휴대폰에서 장면이 덮여 멈춘 상태 창(#detail) 위에 로고만 혼자 화면을 깨울 때의 간격(ms).
 * 3D 장면 프레임에 얹어 가는 데스크톱과 달리, 정적 상태 창에서는 로고 한 칸마다 전체 화면 합성과 고주사율 유지를
 * 일으키므로 간격을 두 배(480ms, 초당 약 2장)로 늦춰 GPU·배터리 부담을 반으로 줄인다.
 */
const SOLO_LOGO_TOUCH_MS = LOGO_STEP_MS * 2;

function soloEvery(tick: Tick): number {
  return tick === logoTick && touchDevice.matches ? SOLO_LOGO_TOUCH_MS : tick.every;
}

/** 장면이 덮여 멈췄다(터미널 전체 화면·휴대폰 상태 창·넓힌 상태 창). */
let covered = false;
/** 장면은 덮여 멈췄는데 그 위의 창(상태 창·목록)에서 일하는 로고 띠가 보이는 중이다. */
let solo = false;
/** 장면이 덮여 있어도 data-beat 박자가 필요한 요소 수(진행 중인 대화상자 막대 등). */
let beatHolders = 0;
let soloTimer: ReturnType<typeof setTimeout> | undefined;
let soloRaf: number | undefined;
let soloDueAt = Infinity;

function stopSolo(): void {
  clearTimeout(soloTimer);
  soloTimer = undefined;
  soloDueAt = Infinity;
  if (soloRaf !== undefined) {
    cancelAnimationFrame(soloRaf);
    soloRaf = undefined;
  }
}

function soloTargets(): Tick[] {
  const active: Tick[] = [];
  if (solo && hasDetailStrip()) active.push(logoTick);
  if (covered && beatHolders > 0) active.push(beatTick);
  return active;
}

function scheduleSolo(): void {
  if (soloRaf !== undefined || document.hidden || stillness.matches) return;
  const active = soloTargets();
  if (active.length === 0) {
    stopSolo();
    return;
  }
  const now = performance.now();
  let nextAt = Infinity;
  for (const tick of active) {
    const every = soloEvery(tick);
    if (tick.at === 0 || now - tick.at > every * 2) tick.at = now;
    const due = tick.at + every;
    if (due < nextAt) nextAt = due;
  }
  if (soloTimer !== undefined && soloDueAt <= nextAt + SOLO_SLOP_MS) return;
  clearTimeout(soloTimer);
  soloDueAt = nextAt;
  soloTimer = setTimeout(() => {
    soloTimer = undefined;
    soloDueAt = Infinity;
    if (document.hidden || stillness.matches || soloTargets().length === 0) return;
    soloRaf = requestAnimationFrame(() => {
      soloRaf = undefined;
      if (document.hidden || stillness.matches) return;
      const due = soloTargets();
      if (due.length === 0) return;
      const t = performance.now();
      for (const tick of due) {
        if (t - tick.at < soloEvery(tick) - SOLO_SLOP_MS) continue;
        tick.at = t;
        tick.run((tick.count += 1));
      }
      scheduleSolo();
    });
  }, Math.max(0, nextAt - now));
}

/** 상태 창(#detail)에 움직이는 로고 띠가 추가되거나 화면이 다시 보일 때 solo 박자를 깨운다. */
export function wakeSolo(): void {
  scheduleSolo();
}

/**
 * 장면이 덮여 멈춘 동안에도 `body[data-beat]` 박자가 필요함을 알린다(대화상자의 진행 막대 등).
 * 돌려주는 함수를 부르면 놓아 주며, 남은 수요가 없으면 타이머를 바로 멈춘다.
 */
export function holdBeat(): () => void {
  beatHolders += 1;
  if (beatHolders === 1 && covered) {
    if (beatTick.count % 2 === 1) beatTick.run((beatTick.count = 0));
    beatTick.at = performance.now();
    wakeSolo();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    beatHolders = Math.max(0, beatHolders - 1);
    if (beatHolders === 0) {
      if (!needWorking) resetTick(beatTick);
      scheduleSolo();
    }
  };
}

onDetailStrip(wakeSolo);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopSolo();
  else wakeSolo();
});
stillness.addEventListener("change", () => {
  if (stillness.matches) {
    stopSolo();
    for (const tick of ticks) if (tick.count % 2 === 1) tick.run((tick.count = 0));
  } else wakeSolo();
});

/**
 * 장면이 덮여 멈춘 동안 그 위에 보이는 창의 박자를 따로 이어 간다. 평소는 일하는 로고만 넘기고(깜빡이는 이름표는
 * 장면과 같이 가려져 있다), 대화상자 진행 막대처럼 `holdBeat()` 를 잡은 동안에는 `data-beat` 도 같이 넘긴다.
 * 움직일 대상이 없거나 탭이 가려지면 타이머를 멈추고, 붙거나 복귀할 때 다시 깨운다.
 */
export function setSolo(on: boolean, sceneCovered = on): void {
  if (on === solo && sceneCovered === covered) return;
  solo = on;
  covered = sceneCovered;
  stopSolo();
  if (!covered) return;
  if (riders.size > 0) {
    clearTimeout(stranded);
    stranded = setTimeout(() => requestAnimationFrame(flush), 0);
  }
  wakeSolo();
}

/**
 * 장면이 한 장 그릴 때마다 부른다. frameMs 는 지금 장면이 그리는 간격이다.
 *
 * 박자는 프레임에 맞춰서만 넘어가므로, 간격을 그대로 기다리면 프레임이 느릴 때(띄워만 둔 화면의 80ms) 어떤 칸은
 * 세 프레임, 어떤 칸은 네 프레임 동안 보여 걸음이 절뚝인다. 반 프레임 일찍 넘겨, 늘 가장 가까운 프레임에서 넘어가게 한다.
 */
export function beat(now: number, frameMs: number): void {
  flush();
  if (stillness.matches) {
    for (const tick of ticks) resetTick(tick);
    return;
  }
  for (const tick of ticks) {
    if (!tickNeeded(tick)) {
      resetTick(tick);
      continue;
    }
    if (now - tick.at < tick.every - frameMs / 2) continue;
    tick.at = now;
    tick.run((tick.count += 1));
  }
}
