import { expect, test } from "bun:test";
import { clearSkippedCells } from "./termgap.ts";

const O = "\x1b[38;2;215;119;87m";
const K = "\x1b[48;2;0;0;0m";
const R = "\x1b[0m";

test("로고 뒤의 건너뛴 칸은 배경을 걷는다", () => {
  const line = `${R}${O} ▐${R}${O}${K}▛███▛█   ${R}\x1b[1mClaude Code ${R}`;
  expect(clearSkippedCells(line)).toBe(`${R}${O} ▐${R}${O}${K}▛███▛█\x1b[49m   ${R}\x1b[1mClaude Code ${R}`);
});

test("배경이 이어지는 그림과 배경 깔린 글 줄은 그대로 둔다", () => {
  const picture = `${O}${K}▛██  ${R}${O}\x1b[48;2;9;9;9m██${R}`;
  const prompt = `${R}\x1b[48;2;237;237;237m❯   ${R}text`;
  const eye = `${O}${K}▛█ ${R}x`;
  for (const line of [picture, prompt, eye]) expect(clearSkippedCells(line)).toBe(line);
});
