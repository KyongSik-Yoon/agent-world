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

  test("Antigravity 는 수면·깜빡임 시 눈이 눈높이 피벗에서 제자리로 감기고 발밑으로 내려가지 않는다", () => {
    const rig = createRig("agy", 0);
    const root = rig.group.children[0]!;
    // eyes 그룹은 arch 다음 자식으로 추가되며 2개 메시(흰자·동공)를 가진다.
    const eyesGroup = root.children.find((c) => c instanceof THREE.Group && c.children.length === 2) as THREE.Group;
    expect(eyesGroup).toBeDefined();

    const expectedEyeY = (96 - 37) * (1.25 / 78);
    expect(eyesGroup.position.y).toBeCloseTo(expectedEyeY, 4);

    // 눈 뜬 상태와 깜빡임·수면 상태 모두 눈 메시가 발밑으로 내려가지 않고 눈높이 피벗에서 제자리로 감긴다.
    rig.animate("idle", 1.0); // blink = 1, roll = 0
    root.updateMatrixWorld(true);
    const openBox = new THREE.Box3().setFromObject(eyesGroup);
    const openCenterY = (openBox.min.y + openBox.max.y) / 2 - root.position.y;

    rig.animate("idle", 0.05); // blink = 0.12, roll = 0
    expect(eyesGroup.scale.y).toBeCloseTo(0.12, 4);
    root.updateMatrixWorld(true);
    const blinkBox = new THREE.Box3().setFromObject(eyesGroup);
    const blinkCenterY = (blinkBox.min.y + blinkBox.max.y) / 2 - root.position.y;

    rig.animate("sleep", 1.0); // eyes.scale.y = 0.12, roll = 0.16
    expect(eyesGroup.scale.y).toBeCloseTo(0.12, 4);
    root.updateMatrixWorld(true);
    const sleepBox = new THREE.Box3().setFromObject(eyesGroup);
    const sleepCenterY = (sleepBox.min.y + sleepBox.max.y) / 2 - root.position.y;

    expect(openCenterY).toBeCloseTo(expectedEyeY, 3);
    expect(blinkCenterY).toBeCloseTo(expectedEyeY, 3);
    expect(sleepCenterY).toBeCloseTo(expectedEyeY * Math.cos(root.rotation.z), 3);
    expect(blinkBox.max.y - blinkBox.min.y).toBeLessThan((openBox.max.y - openBox.min.y) * 0.25);
    rig.dispose();
  });

  test("Sakana 몸통과 Antigravity 아치·쌍둥이 아치는 vertexMat 을 사용해 dim 시에도 mat.color 를 유지한다", () => {
    const sakana = createRig("sakana", 0);
    sakana.setDim(1);
    const sakanaBody = collectMeshes(sakana.group)[0]!;
    const sakanaMat = sakanaBody.material as THREE.MeshStandardMaterial;
    expect(sakanaMat.vertexColors).toBe(true);
    expect(sakanaMat.customProgramCacheKey()).toBe("vertex-dim");
    expect(sakanaMat.color.getHexString()).toBe("ffffff");
    expect(sakanaMat.emissiveIntensity).toBeCloseTo(0.12 * (1 - 0.7), 4);
    sakana.dispose();

    const agy = createRig("agy", 0);
    agy.setLook?.({ vendor: "agy", model: "carbon", twin: true });
    agy.setDim(1);
    const agyMeshes = collectMeshes(agy.group);
    const vertexMeshes = agyMeshes.filter((m) => (m.material as THREE.MeshStandardMaterial).vertexColors === true);
    // arch + twinArch 최소 2개 이상이 vertexMat 이어야 한다.
    expect(vertexMeshes.length).toBeGreaterThanOrEqual(2);
    for (const m of vertexMeshes) {
      const mat = m.material as THREE.MeshStandardMaterial;
      expect(mat.customProgramCacheKey()).toBe("vertex-dim");
      expect(mat.color.getHexString()).toBe("ffffff");
    }
    const archMat = agyMeshes[0]!.material as THREE.MeshStandardMaterial;
    expect(archMat.emissiveIntensity).toBeCloseTo(0.35 * (1 - 0.7), 4);
    agy.dispose();
  });
});
