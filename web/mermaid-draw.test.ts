import { expect, test } from "bun:test";
import { draw } from "./mermaid-draw.ts";

const rootOf = (svg: string): string => /^<svg\b[^>]*>/.exec(svg)![0];

test.each([
  ["보통", ""],
  ["원문이 useMaxWidth 를 끔", '%%{init: {"sequence": {"useMaxWidth": false}}}%%\n'],
])("그림의 제 크기를 맨 앞 <svg> 에 px 로 적고, 속의 글은 손대지 않는다: %s", async (_, init) => {
  const { svg, width, height } = await draw(`${init}sequenceDiagram\n  A->>B: 글 width="100%" 끝`, "day");
  const root = rootOf(svg);
  expect(root).toContain(` width="${width}" height="${height}"`);
  expect(root).not.toContain('"100%"');
  expect(root.match(/ width=/g)).toHaveLength(1);
  expect(svg.slice(root.length)).toContain("글 width=&quot;100%&quot; 끝");
});

test("원문의 지시문은 테마와 글꼴을 바꾸지 못한다", async () => {
  const src = "flowchart TD\n  A --> B";
  const plain = await draw(src, "night");
  const told = await draw(`%%{init: {"theme": "forest", "fontFamily": "Papyrus"}}%%\n${src}`, "night");
  const bare = (svg: string): string => svg.replaceAll(/\bd\d+\b/g, "d");
  expect(bare(told.svg)).toBe(bare(plain.svg));
});
