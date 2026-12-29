import { describe, expect, test } from "bun:test";

async function withBeatDom(
  run: (ctx: {
    beat: typeof import("./beat.ts").beat;
    setBeatNeeds: typeof import("./beat.ts").setBeatNeeds;
    holdBeat: typeof import("./beat.ts").holdBeat;
    attrs: Set<string>;
    toggles: string[];
  }) => void,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prev = { document: g.document, matchMedia: g.matchMedia };
  const attrs = new Set<string>();
  const toggles: string[] = [];

  g.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  g.document = {
    hidden: false,
    body: {
      toggleAttribute(name: string, force?: boolean) {
        const on = force ?? !attrs.has(name);
        if (on) attrs.add(name);
        else attrs.delete(name);
        toggles.push(`${name}=${on ? 1 : 0}`);
        return on;
      },
      hasAttribute: (name: string) => attrs.has(name),
    },
    addEventListener: () => {},
  };

  try {
    const mod = await import(`./beat.ts?test=${Math.random()}`);
    run({ beat: mod.beat, setBeatNeeds: mod.setBeatNeeds, holdBeat: mod.holdBeat, attrs, toggles });
  } finally {
    g.document = prev.document;
    g.matchMedia = prev.matchMedia;
  }
}

describe("beat 박자 속성 토글 절전", () => {
  test("working·blocked 가 모두 없으면 beat() 가 body 박자 속성을 전혀 토글하지 않는다", () =>
    withBeatDom(({ beat, setBeatNeeds, attrs, toggles }) => {
      setBeatNeeds(false, false);
      beat(1000, 333);
      beat(1333, 333);
      beat(2000, 333);
      expect(toggles).toEqual([]);
      expect(attrs.size).toBe(0);
    }));

  test("working 만 있으면 data-beat 만 토글하고, 사라지면 잔여 속성을 즉시 내린다", () =>
    withBeatDom(({ beat, setBeatNeeds, attrs, toggles }) => {
      setBeatNeeds(true, false);
      beat(1000, 333);
      expect(attrs.has("data-beat")).toBe(true);
      expect(attrs.has("data-beat-quick")).toBe(false);
      expect(attrs.has("data-beat-nudge")).toBe(false);
      expect(toggles.every((t) => t.startsWith("data-beat="))).toBe(true);

      setBeatNeeds(false, false);
      expect(attrs.has("data-beat")).toBe(false);
      const countAfter = toggles.length;
      beat(3000, 333);
      expect(toggles.length).toBe(countAfter);
    }));

  test("blocked 가 있으면 data-beat-quick·data-beat-nudge 만 토글하고, holdBeat 해제 시에도 정리된다", () =>
    withBeatDom(({ beat, setBeatNeeds, holdBeat, attrs }) => {
      setBeatNeeds(false, true);
      beat(1000, 333);
      expect(attrs.has("data-beat")).toBe(false);
      expect(attrs.has("data-beat-quick")).toBe(true);
      expect(attrs.has("data-beat-nudge")).toBe(true);

      const release = holdBeat();
      beat(2000, 333);
      expect(attrs.has("data-beat")).toBe(true);

      release();
      expect(attrs.has("data-beat")).toBe(false);
      setBeatNeeds(false, false);
      expect(attrs.size).toBe(0);
    }));
});
