import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as THREE from "three";
import { createRig } from "./characters.ts";

function collectMeshes(root: THREE.Object3D): THREE.Mesh[] {
  const out: THREE.Mesh[] = [];
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) out.push(obj);
  });
  return out;
}

/** THREE.SVGLoader 가 Bun 테스트 환경에서 단일 `<svg><path d="..."/></svg>` 를 읽을 수 있는 최소 DOMParser 목. */
class MinimalSvgDomParser {
  parseFromString(text: string): unknown {
    const dMatch = /<path\s+d="([^"]+)"/.exec(text);
    const makeEl = (nodeName: string, attrs: Record<string, string>, childNodes: unknown[] = []) => ({
      nodeName,
      nodeType: 1,
      childNodes,
      hasAttribute: (k: string) => k in attrs,
      getAttribute: (k: string) => attrs[k] ?? null,
    });
    const pathEl = dMatch ? [makeEl("path", { d: dMatch[1]! })] : [];
    return { documentElement: makeEl("svg", {}, pathEl) };
  }
}

describe("web/world/characters 드로우콜 병합 및 팔로워 경량화", () => {
  const g = globalThis as Record<string, unknown>;
  const prevDomParser = g.DOMParser;

  beforeEach(() => {
    g.DOMParser = MinimalSvgDomParser;
  });

  afterEach(() => {
    g.DOMParser = prevDomParser;
  });

  test("Sakana 복어는 정적 파츠와 눈 파츠를 병합해 메시 수를 줄이고 모든 모델 테마에서 동작한다", () => {
    const full = createRig("sakana", 1.2);
    const meshes = collectMeshes(full.group);
    // 몸통(가시·볼터치·입술 통합 1) + 등지느러미(1) + 꼬리(1) + 좌우 가슴지느러미(2) + 눈(흰자·동공·광택 통합 1) + 물방울(3) = 9
    expect(meshes.length).toBe(9);
    expect(meshes.some((m) => m.castShadow)).toBe(true);

    for (const model of ["sakana-fugu", "sakana-ultra", "sakana-cyber", "sakana-namazu", "sakana-marlin"]) {
      full.setLook?.({ vendor: "sakana", model });
      full.animate("work", 1.5);
      full.setDim(0.5);
    }
    full.dispose();
  });

  test("lite 옵션(서브에이전트 팔로워)은 castShadow 와 미세 입자·눈 광택을 생략한다", () => {
    for (const vendor of ["claude", "agy", "sakana"] as const) {
      const full = createRig(vendor, 0.5);
      const lite = createRig(vendor, 0.5, { lite: true });
      const fullMeshes = collectMeshes(full.group);
      const liteMeshes = collectMeshes(lite.group);

      expect(liteMeshes.length).toBeLessThan(fullMeshes.length);
      expect(liteMeshes.every((m) => !m.castShadow)).toBe(true);

      // 경량 모드에서도 애니메이션·차림 변경·흐림이 오류 없이 동작한다.
      lite.setLook?.({ vendor, codeMode: true, model: vendor === "agy" ? "neon" : vendor === "sakana" ? "sakana-ultra" : "sonnet" });
      lite.animate("walk", 2.0);
      lite.setDim(0.75);

      full.dispose();
      lite.dispose();
    }
  });
});
