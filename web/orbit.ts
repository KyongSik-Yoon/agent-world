// Antigravity Orchestrator 의 궤도: 크고 작은 구슬 둘(계획·실행)이 꼬리를 끌며 아치의 허리를 돈다.
// 타일 로고(logos.ts)와 섬의 캐릭터(world/characters.ts)가 같은 모양·색을 쓰도록 여기 한 곳에 둔다.
import type { AgyTier } from "./brands.ts";

/** 각도는 위에서 본 궤도의 자리(라디안): 0 = 오른쪽, π/2 = 보는 사람 앞, π = 왼쪽. 구슬은 각도가 줄어드는 쪽으로 돈다. */
export interface Comet {
  /** 멈춘 그림에서 구슬이 있는 자리. */
  head: number;
  /** 구슬 뒤로 꼬리가 이어지는 길이. */
  sweep: number;
  /** 큰 구슬을 1 로 본 크기. */
  size: number;
}

export const COMETS: readonly [Comet, Comet] = [
  { head: 0.5, sweep: 2.86, size: 1 },
  { head: 0.5 + Math.PI, sweep: 2.74, size: 0.72 },
];

/** 오른쪽이 들리게 기운 정도. */
export const ORBIT_TILT = 0.33;

/** 꼬리 굵기: 끝(0)에서 뾰족하게 시작해 구슬(1)에 닿을수록 차오른다. */
export const cometTaper = (u: number): number => Math.sin((Math.min(1, Math.max(0, u)) * Math.PI) / 2) ** 0.9;

export interface OrbitPaint {
  /** 꼬리의 색: 그늘, 제 색, 빛 받는 곳. */
  deep: string;
  band: string;
  light: string;
  /** 큰 구슬과 작은 구슬의 색. 그 모델의 몸에서 떨어져 나온 빛깔이다. */
  pearls: readonly [string, string];
}

const GOLD = { deep: "#CC6B0A", band: "#F7A916", light: "#FFE9A8" } as const;
// 몸이 호박색인 flash 는 금빛 꼬리가 묻힌다 — 몸의 하늘색 쪽으로 돌린다.
const SKY = { deep: "#1D4ED8", band: "#38A6F8", light: "#D6F1FF" } as const;

export const ORBIT_PAINTS: Record<"default" | AgyTier, OrbitPaint> = {
  default: { ...GOLD, pearls: ["#4C8DF6", "#34A853"] },
  flash: { ...SKY, pearls: ["#FB7185", "#FDC22E"] },
  hydrogen: { ...GOLD, pearls: ["#38BDF8", "#818CF8"] },
  helium: { ...GOLD, pearls: ["#2DD4BF", "#38BDF8"] },
  argon: { ...GOLD, pearls: ["#A78BFA", "#60A5FA"] },
  neon: { ...GOLD, pearls: ["#22D3EE", "#E058F0"] },
  carbon: { ...GOLD, pearls: ["#FFE7B0", "#94A3B8"] },
};
