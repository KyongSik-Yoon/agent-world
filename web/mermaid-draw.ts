// 머메이드 그리개. 본 묶음에 넣지 않고 따로 묶어(server/diagram.ts) 그림이 처음 필요할 때만 받는다 — 화면 쪽은 diagram.ts 다.
//
// 여기서 나가는 것은 SVG 글자뿐이다. mermaid 13 은 글자 폭을 캔버스로 재고 문서에는 아무것도 넣지 않으며, 화면은 그 글자를
// <img> 로만 보인다. 그림 원문은 에이전트가 쓴 글이라, 색과 글꼴과 안전 설정은 원문의 지시문(%%{init}%%)이 바꾸지 못하게 잠근다.
import mermaid from "mermaid";

export type DiagramTheme = "day" | "night";

export interface Drawn {
  svg: string;
  width: number;
  height: number;
}

/** <img> 속의 SVG 는 웹 글꼴을 읽지 못한다. 폭을 잰 글꼴로 그려지도록, 서버가 내주는 글꼴(IBM Plex Sans KR)을 빼고 기기의 글꼴만 적는다. */
const FONT = '"Pretendard Variable", Pretendard, "Noto Sans KR", "Noto Sans CJK KR", "Apple SD Gothic Neo", system-ui, sans-serif';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  fontFamily: FONT,
  secure: ["theme", "themeVariables", "darkMode", "fontFamily", "altFontFamily"],
});

let made = 0;

/** 원문을 그린다. 문법이 틀렸거나 모르는 그림이면 던진다. */
export async function draw(src: string, theme: DiagramTheme): Promise<Drawn> {
  made += 1;
  const { svg, width, height } = await mermaid.render(`d${made}`, src, { config: { theme: theme === "night" ? "dark" : "default" } });
  const [w, h] = [Math.ceil(width), Math.ceil(height)];
  // 폭이 100% 로 적혀 나온다. <img> 는 그림의 제 크기를 여기서 읽으므로 px 로 적어 준다. 원문의 지시문이 useMaxWidth 를 끄면 이미
  // px 이므로, 그림 속의 다른 것을 고치지 않게 맨 앞의 <svg> 안에서만 바꾼다.
  return { svg: svg.replace(/^<svg\b[^>]*>/, (tag) => tag.replace(' width="100%"', ` width="${w}" height="${h}"`)), width: w, height: h };
}
