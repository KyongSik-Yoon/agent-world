// herdr(0.9.5)의 ANSI 화면은 한 번도 쓰이지 않은 빈 칸에 앞 칸의 스타일을 그대로 입혀 보낸다. 앱이 배경색을 켠 채 커서만 옮기면
// (Claude Code 2.1.337 의 시작 로고: 눈의 검은 배경 → `\e[12G` → 배경 끔) 실제 터미널에서는 비어 있는 건너뛴 칸이 배경색 공백으로
// 읽혀, 로고 오른쪽에 검은 덩어리가 그려졌다. 두 경우는 읽어 온 글만으로는 가릴 수 없어 그 꼴만 좁게 잡는다:
// 배경이 깔린 블록 문자 조각의 꼬리에 공백이 둘 넘게 붙고, 바로 뒤에서 배경이 꺼지는 것.

// eslint-disable-next-line no-control-regex
const SKIPPED = /(\x1b\[48;[0-9;:]*m[▀-▟]+)( {2,})(?=\x1b\[0m(?!(?:\x1b\[[0-9;:]*m)*\x1b\[48;))/g;

/** 블록 그림 뒤의 건너뛴 칸에 번진 배경색을 걷는다. 칸 수는 그대로다. */
export function clearSkippedCells(text: string): string {
  return text.includes("\x1b[48;") ? text.replace(SKIPPED, "$1\x1b[49m$2") : text;
}
