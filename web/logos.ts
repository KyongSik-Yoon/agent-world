// Claude 와 Antigravity 의 타일 로고. 이 프로젝트 작성자가 상태줄용으로 직접 만든 벡터 로고를 옮긴 것이다
// (Clawd 는 42×42, 아치는 112×112 좌표). 쉬는 동안에는 멈춘 그림이고, 일하는 중일 때만 움직인다.
//
// 움직임을 SVG 안의 CSS 애니메이션 그대로 돌리면 프레임마다 벡터를 다시 칠해서, 로고 8개에 CPU 가 코어의 30% 에서
// 63% 로 뛰었다(will-change 로도 줄지 않았다). 그래서 한 바퀴를 미리 그림 띠로 구워 두고, 그 띠를 한 칸씩 옮겨
// 보여 준다 — 옮기는 일은 합성기가 하므로 다시 칠하지 않는다. 칸은 장면이 그리는 프레임에 맞춰 넘긴다(beat.ts).

import type { AgyTier } from "./brands.ts";
import { COMETS, cometTaper, ORBIT_PAINTS, ORBIT_TILT, type Comet, type OrbitPaint } from "./orbit.ts";

const NS = "http://www.w3.org/2000/svg";

const CLAWD_BODY = "M8 11H34V19H38V23H34V31H31.5V27H30V31H27.5V27H14.5V31H12V27H10.5V31H8V23H4V19H8Z";
const AGY_ARCH =
  "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";
const SAKANA_BODY =
  "M53.5 34.5C53.5 24.5 45.2 17.5 34.8 17.5C24.4 17.5 16.5 24.8 16.5 34.5C16.5 44.2 24.6 50.8 35.2 50.8C45.8 50.8 53.5 44.2 53.5 34.5Z";
const SAKANA_TAIL =
  "M18.2 34.5C14.6 31.4 11.4 26.2 8.2 26.6C6.8 29.8 6.8 39.2 8.2 42.4C11.4 42.8 14.6 37.6 18.2 34.5Z";
const SAKANA_DORSAL =
  "M26.2 19.6C27.6 13.4 34.4 12.4 38.4 17.8C34.4 17.4 30 18.2 26.2 19.6Z";
const SAKANA_FIN =
  "M33.8 36.4C29.4 34.8 25.2 36.8 25.2 40.4C25.2 43.2 29.8 43.2 33.8 39.2Z";
const SAKANA_SPINES =
  "M42.8 18.8L45.4 15.6L46.8 20.2M22.2 22.8L19.4 19.8L24.4 20.2M18.8 28.6L15.2 27.2L19.4 25.6M20.8 43.8L17.4 45.8L22.2 46.2";

/** 타일(112×112 좌표)에서 궤도가 놓이는 자리와 굵기. 허리 높이에 둬 아치의 두 다리를 가리지 않는다. */
const ORBIT_2D = { cx: 56, cy: 46.5, rx: 45, ry: 12.5, width: 7.8, pearl: 7.8 } as const;

/** 궤도 꼬리의 빛깔. 양 끝(앞뒤가 만나는 곳)은 앞뒤가 같은 색이라 이음매가 없고, 앞은 가운데가 밝고 뒤는 가운데가 그늘진다. */
function orbitDefs(name: string, p: OrbitPaint): string {
  const along = `x1="${-ORBIT_2D.rx}" y1="0" x2="${ORBIT_2D.rx}" y2="0" gradientUnits="userSpaceOnUse"`;
  const stops = (list: ReadonlyArray<readonly [number, string, number?]>): string =>
    list.map(([at, color, alpha]) => `<stop offset="${at}%" stop-color="${color}"${alpha === undefined ? "" : ` stop-opacity="${alpha}"`}/>`).join("");
  return `<linearGradient id="lg-orbit-${name}-front" ${along}>${stops([[0, p.deep], [26, p.band], [74, p.band], [100, p.deep]])}</linearGradient>
<linearGradient id="lg-orbit-${name}-back" ${along}>${stops([[0, p.deep], [30, p.deep, 0.78], [70, p.deep, 0.78], [100, p.deep]])}</linearGradient>
<linearGradient id="lg-orbit-${name}-light" ${along}>${stops([[0, p.light, 0], [30, p.light, 0.95], [72, p.light, 0.95], [98, p.light, 0]])}</linearGradient>`;
}

/** 모든 로고가 같이 쓰는 그라디언트·오려 내기. 문서에 한 번만 둔다. 정지 SVG 는 오프스크린 필터 패스를 피하기 위해 <filter> 를 두지 않는다. */
const DEFS = `
<clipPath id="lg-clawd-torso"><path d="M8 11H34V27H8Z"/></clipPath>
<linearGradient id="lg-clawd-body" x1="8" y1="11" x2="34" y2="27" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F09676"/><stop offset="52%" stop-color="#D77757"/><stop offset="100%" stop-color="#B55437"/></linearGradient>
<linearGradient id="lg-clawd-arm" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#DF8160"/><stop offset="100%" stop-color="#9E442A"/></linearGradient>
<linearGradient id="lg-clawd-leg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#9C4128"/><stop offset="32%" stop-color="#BC583B"/><stop offset="100%" stop-color="#7E2E1A"/></linearGradient>
<linearGradient id="lg-clawd-sheen" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#FFF5EE" stop-opacity="0"/><stop offset="35%" stop-color="#FFF5EE" stop-opacity="0.16"/><stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.54"/><stop offset="68%" stop-color="#FFD6C2" stop-opacity="0.16"/><stop offset="100%" stop-color="#FFF5EE" stop-opacity="0"/></linearGradient>
<clipPath id="lg-agy-clip"><path d="${AGY_ARCH}"/></clipPath>
<radialGradient id="lg-agy-red" cx="56" cy="24" r="38" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#EA4335"/><stop offset="48%" stop-color="#EA4335" stop-opacity="0.72"/><stop offset="100%" stop-color="#EA4335" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-yellow" cx="37" cy="50" r="27" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FBBC04"/><stop offset="50%" stop-color="#FBBC04" stop-opacity="0.68"/><stop offset="100%" stop-color="#FBBC04" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-green" cx="31" cy="71" r="28" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#34A853" stop-opacity="0.95"/><stop offset="55%" stop-color="#34A853" stop-opacity="0.5"/><stop offset="100%" stop-color="#34A853" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-violet" cx="74" cy="48" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#9358F7" stop-opacity="0.85"/><stop offset="55%" stop-color="#7B61FF" stop-opacity="0.4"/><stop offset="100%" stop-color="#4285F4" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-flash-0" cx="31" cy="71" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FDE047" stop-opacity="0.96"/><stop offset="52%" stop-color="#FDE047" stop-opacity="0.53"/><stop offset="100%" stop-color="#FDE047" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-flash-1" cx="56" cy="24" r="36" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FB7185" stop-opacity="0.85"/><stop offset="52%" stop-color="#FB7185" stop-opacity="0.47"/><stop offset="100%" stop-color="#FB7185" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-flash-2" cx="76" cy="58" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8" stop-opacity="0.84"/><stop offset="52%" stop-color="#38BDF8" stop-opacity="0.46"/><stop offset="100%" stop-color="#38BDF8" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-hydrogen-0" cx="56" cy="24" r="42" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F0F9FF" stop-opacity="0.96"/><stop offset="52%" stop-color="#F0F9FF" stop-opacity="0.53"/><stop offset="100%" stop-color="#F0F9FF" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-hydrogen-1" cx="32" cy="66" r="32" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#67E8F9" stop-opacity="0.94"/><stop offset="52%" stop-color="#67E8F9" stop-opacity="0.52"/><stop offset="100%" stop-color="#67E8F9" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-hydrogen-2" cx="76" cy="56" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#93C5FD" stop-opacity="0.85"/><stop offset="52%" stop-color="#93C5FD" stop-opacity="0.47"/><stop offset="100%" stop-color="#93C5FD" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-helium-0" cx="56" cy="24" r="42" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#A7F3D0" stop-opacity="0.96"/><stop offset="52%" stop-color="#A7F3D0" stop-opacity="0.53"/><stop offset="100%" stop-color="#A7F3D0" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-helium-1" cx="32" cy="66" r="32" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#2DD4BF" stop-opacity="0.94"/><stop offset="52%" stop-color="#2DD4BF" stop-opacity="0.52"/><stop offset="100%" stop-color="#2DD4BF" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-helium-2" cx="76" cy="56" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8" stop-opacity="0.85"/><stop offset="52%" stop-color="#38BDF8" stop-opacity="0.47"/><stop offset="100%" stop-color="#38BDF8" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-argon-0" cx="32" cy="68" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#818CF8" stop-opacity="0.95"/><stop offset="52%" stop-color="#818CF8" stop-opacity="0.52"/><stop offset="100%" stop-color="#818CF8" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-argon-1" cx="56" cy="24" r="38" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#C084FC" stop-opacity="0.92"/><stop offset="52%" stop-color="#C084FC" stop-opacity="0.51"/><stop offset="100%" stop-color="#C084FC" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-argon-2" cx="74" cy="54" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#60A5FA" stop-opacity="0.88"/><stop offset="52%" stop-color="#60A5FA" stop-opacity="0.48"/><stop offset="100%" stop-color="#60A5FA" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-neon-0" cx="30" cy="70" r="32" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#22D3EE" stop-opacity="0.98"/><stop offset="52%" stop-color="#22D3EE" stop-opacity="0.54"/><stop offset="100%" stop-color="#22D3EE" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-neon-1" cx="56" cy="24" r="38" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F43F5E" stop-opacity="0.92"/><stop offset="52%" stop-color="#F43F5E" stop-opacity="0.51"/><stop offset="100%" stop-color="#F43F5E" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-neon-2" cx="76" cy="46" r="32" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#D946EF" stop-opacity="0.92"/><stop offset="52%" stop-color="#D946EF" stop-opacity="0.51"/><stop offset="100%" stop-color="#D946EF" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-carbon-0" cx="30" cy="72" r="34" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#7B8CA8" stop-opacity="0.92"/><stop offset="52%" stop-color="#7B8CA8" stop-opacity="0.51"/><stop offset="100%" stop-color="#7B8CA8" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-carbon-1" cx="74" cy="64" r="30" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#3B4659" stop-opacity="0.85"/><stop offset="52%" stop-color="#3B4659" stop-opacity="0.47"/><stop offset="100%" stop-color="#3B4659" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-carbon-2" cx="56" cy="23" r="42" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F59E0B" stop-opacity="0.96"/><stop offset="52%" stop-color="#F59E0B" stop-opacity="0.53"/><stop offset="100%" stop-color="#F59E0B" stop-opacity="0"/></radialGradient>
<radialGradient id="lg-agy-carbon-3" cx="56" cy="16" r="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FDE68A" stop-opacity="0.88"/><stop offset="52%" stop-color="#FDE68A" stop-opacity="0.48"/><stop offset="100%" stop-color="#FDE68A" stop-opacity="0"/></radialGradient>
<linearGradient id="lg-agy-sheen" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="32%" stop-color="#FFFFFF" stop-opacity="0.16"/><stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.82"/><stop offset="68%" stop-color="#D2E3FC" stop-opacity="0.22"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
<radialGradient id="lg-agy-glint" cx="0.5" cy="0.5" r="0.5"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.68"/><stop offset="42%" stop-color="#FFF8E1" stop-opacity="0.28"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>
${orbitDefs("gold", ORBIT_PAINTS.default)}
${orbitDefs("sky", ORBIT_PAINTS.flash)}
<radialGradient id="lg-orbit-pearl-shade" cx="0.4" cy="0.36" r="0.66"><stop offset="42%" stop-color="#0B1030" stop-opacity="0"/><stop offset="100%" stop-color="#0B1030" stop-opacity="0.46"/></radialGradient>
<radialGradient id="lg-orbit-pearl-light" cx="0.35" cy="0.3" r="0.46"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.98"/><stop offset="34%" stop-color="#FFFFFF" stop-opacity="0.62"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>
<clipPath id="lg-sakana-body"><path d="${SAKANA_BODY}"/></clipPath>
<linearGradient id="lg-sakana-default" x1="20" y1="18" x2="50" y2="49" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FF5A5F"/><stop offset="48%" stop-color="#E10600"/><stop offset="100%" stop-color="#96060B"/></linearGradient>
<linearGradient id="lg-sakana-default-fin" x1="8" y1="22" x2="36" y2="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FF7A70"/><stop offset="55%" stop-color="#E10600"/><stop offset="100%" stop-color="#8B070C"/></linearGradient>
<linearGradient id="lg-sakana-ultra" x1="20" y1="18" x2="50" y2="49" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FF6B4A"/><stop offset="44%" stop-color="#E10600"/><stop offset="82%" stop-color="#A60A18"/><stop offset="100%" stop-color="#780712"/></linearGradient>
<linearGradient id="lg-sakana-ultra-fin" x1="8" y1="22" x2="36" y2="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FFD166"/><stop offset="48%" stop-color="#F95738"/><stop offset="100%" stop-color="#9B0A16"/></linearGradient>
<linearGradient id="lg-sakana-cyber" x1="20" y1="18" x2="50" y2="49" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FB3B5B"/><stop offset="50%" stop-color="#C8102E"/><stop offset="100%" stop-color="#312E81"/></linearGradient>
<linearGradient id="lg-sakana-cyber-fin" x1="8" y1="22" x2="36" y2="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="55%" stop-color="#818CF8"/><stop offset="100%" stop-color="#C8102E"/></linearGradient>
<linearGradient id="lg-sakana-namazu" x1="20" y1="18" x2="50" y2="49" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#64748B"/><stop offset="48%" stop-color="#334155"/><stop offset="100%" stop-color="#0F172A"/></linearGradient>
<linearGradient id="lg-sakana-namazu-fin" x1="8" y1="22" x2="36" y2="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FF5A5F"/><stop offset="60%" stop-color="#E10600"/><stop offset="100%" stop-color="#7F1D1D"/></linearGradient>
<linearGradient id="lg-sakana-marlin" x1="20" y1="18" x2="50" y2="49" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38BDF8"/><stop offset="50%" stop-color="#1D4ED8"/><stop offset="100%" stop-color="#1E3A8A"/></linearGradient>
<linearGradient id="lg-sakana-marlin-fin" x1="8" y1="22" x2="36" y2="46" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FF5A5F"/><stop offset="58%" stop-color="#E10600"/><stop offset="100%" stop-color="#991B1B"/></linearGradient>
<linearGradient id="lg-sakana-belly" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFF5EB" stop-opacity="0.12"/><stop offset="28%" stop-color="#FFF5EB" stop-opacity="0.92"/><stop offset="100%" stop-color="#FFEAD5" stop-opacity="0.98"/></linearGradient>
<linearGradient id="lg-sakana-sheen" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="36%" stop-color="#FFFFFF" stop-opacity="0.22"/><stop offset="50%" stop-color="#FFFFFF" stop-opacity="0.72"/><stop offset="66%" stop-color="#FFE4E6" stop-opacity="0.2"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>`;

/** 움직이는 띠를 오프스크린 캔버스에 1회 구울 때만 쓰는 윤곽 광채 필터. 정지 DOM SVG 에는 넣지 않아 런타임 필터 비용이 0 이다. */
const BAKE_FILTERS = `
<filter id="lg-clawd-glow" x="-35%" y="-35%" width="170%" height="170%"><feGaussianBlur stdDeviation="2.4"/></filter>
<filter id="lg-agy-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="6"/></filter>
<filter id="lg-sakana-glow" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.4"/></filter>`;

const CLAWD_GLOW = `<path d="${CLAWD_BODY}" fill="#E07A57" filter="url(#lg-clawd-glow)" opacity="0.46"/>`;

const CLAWD = `
<ellipse class="logo-clawd-shadow" cx="21" cy="33.6" rx="13.5" ry="2.1" fill="#2A120A" opacity="0.22"/>
<g class="logo-clawd-float">
  <g class="logo-clawd-legs-a">
    <rect x="8" y="25.8" width="2.5" height="5.2" rx="0.35" fill="url(#lg-clawd-leg)"/><rect x="8" y="27" width="2.5" height="1" fill="#742B17" opacity="0.55"/>
    <rect x="27.5" y="25.8" width="2.5" height="5.2" rx="0.35" fill="url(#lg-clawd-leg)"/><rect x="27.5" y="27" width="2.5" height="1" fill="#742B17" opacity="0.55"/>
  </g>
  <g class="logo-clawd-legs-b">
    <rect x="12" y="25.8" width="2.5" height="5.2" rx="0.35" fill="url(#lg-clawd-leg)"/><rect x="12" y="27" width="2.5" height="1" fill="#742B17" opacity="0.55"/>
    <rect x="31.5" y="25.8" width="2.5" height="5.2" rx="0.35" fill="url(#lg-clawd-leg)"/><rect x="31.5" y="27" width="2.5" height="1" fill="#742B17" opacity="0.55"/>
  </g>
  <g class="logo-clawd-arm-l">
    <rect x="4" y="19" width="4.5" height="4" rx="0.35" fill="url(#lg-clawd-arm)"/><rect x="4" y="19" width="4" height="0.9" fill="#F5AE93" opacity="0.7"/><rect x="4" y="22.1" width="4" height="0.9" fill="#7E2F1A" opacity="0.72"/>
  </g>
  <g class="logo-clawd-arm-r">
    <rect x="33.5" y="19" width="4.5" height="4" rx="0.35" fill="url(#lg-clawd-arm)"/><rect x="34" y="19" width="4" height="0.9" fill="#F5AE93" opacity="0.48"/><rect x="37.1" y="19" width="0.9" height="4" fill="#7E2F1A" opacity="0.68"/><rect x="34" y="22.1" width="4" height="0.9" fill="#7E2F1A" opacity="0.78"/>
  </g>
  <g clip-path="url(#lg-clawd-torso)">
    <rect x="8" y="11" width="26" height="16" fill="url(#lg-clawd-body)"/>
    <path d="M8 11H34L32.4 12.6H9.6Z" fill="#FAD8C8" opacity="0.62"/><path d="M8 11L9.6 12.6V25.4L8 27Z" fill="#F5AE93" opacity="0.42"/>
    <path d="M34 11V27L32.4 25.4V12.6Z" fill="#8B3720" opacity="0.58"/><path d="M9.6 25.4H32.4L34 27H8Z" fill="#7E2F1A" opacity="0.64"/>
    <g transform="rotate(-24 21 19)"><rect class="logo-clawd-sheen" opacity="0" x="-26" y="3" width="14" height="32" fill="url(#lg-clawd-sheen)"/></g>
  </g>
  <g class="logo-clawd-eyes">
    <rect x="11.75" y="14.6" width="2.8" height="4.6" rx="0.35" fill="#09090B"/><rect x="27.45" y="14.6" width="2.8" height="4.6" rx="0.35" fill="#09090B"/>
    <rect x="12.15" y="15.05" width="0.95" height="0.95" rx="0.18" fill="#FFF5EE" opacity="0.88"/><rect x="27.85" y="15.05" width="0.95" height="0.95" rx="0.18" fill="#FFF5EE" opacity="0.88"/>
  </g>
</g>`;

// Code Mode(실험 기능)로 뜬 Clawd: 얼굴에 어두운 터미널 띠를 두르고 눈 자리에 프롬프트 `>_` 를 밝힌다 — 도구를 하나씩 부르는
// 대신 REPL 에 코드를 쓰는 세션이다. 표정만 바꾸면 목록 크기(26px)와 섬에서 구분이 안 되어, 색(어두운 띠 + 민트)으로 가른다.
// 글자는 눈과 같은 묶음(logo-clawd-eyes)이라 곁눈질과 깜빡임을 그대로 한다 — 곁눈질(±1.7)에도 띠 밖으로 나가지 않는 자리다.
const CLAWD_CODE = CLAWD.replace(
  /<g class="logo-clawd-eyes">[\s\S]*?<\/g>/,
  `<rect x="8" y="13.2" width="26" height="7.8" fill="#15171E"/><rect x="8" y="13.2" width="26" height="0.8" fill="#3B4150"/><rect x="8" y="20.2" width="26" height="0.8" fill="#07080B"/>
  <g class="logo-clawd-eyes">
    <path d="M12.6 14.9L16.2 17.1L12.6 19.3" fill="none" stroke="#7DF5C0" stroke-width="1.8" stroke-linecap="square"/>
    <rect x="24.4" y="17.9" width="5.8" height="2.2" fill="#7DF5C0"/>
  </g>`,
);

// 모델 계열은 체급으로 가른다 — 작고 빠른 haiku, 조금 작은 sonnet, 지금 크기의 opus(모르는 모델도), 가장 높은 fable.
// 타일은 더 키울 수 없어 fable 은 opus 크기에 머리 위 금빛 반짝임을 띄운다. 섬의 캐릭터(world/characters.ts)도 같은 규칙이다.
const CLAWD_SCALE: Record<string, number> = { haiku: 0.68, sonnet: 0.8 };
// 몸과 같이 뜨도록 logo-clawd-float 안에 넣는다. 몸이 가장 떴을 때(-1.4)에도 타일 위(y 3.5)로 거의 잘리지 않는 높이다.
const CLAWD_SPARK = `<path d="M21 4.9L21.9 6.8L23.8 7.7L21.9 8.6L21 10.5L20.1 8.6L18.2 7.7L20.1 6.8Z" fill="#FFD766"/><path d="M27.6 4.6L28.1 5.7L29.2 6.2L28.1 6.7L27.6 7.8L27.1 6.7L26 6.2L27.1 5.7Z" fill="#FFE9A6"/>`;

/** 차림을 입힌 Clawd. 열쇠는 `claude`, `claude-code`, 그 뒤에 `+fable` 같은 모델 계열(brands.ts 의 tileLook). */
function clawd(key: string, withGlow = false): string {
  const [base, tier] = key.split("+");
  let body = base === "claude-code" ? CLAWD_CODE : CLAWD;
  if (withGlow) body = body.replace('<g class="logo-clawd-float">', `${CLAWD_GLOW}\n<g class="logo-clawd-float">`);
  if (tier === "fable") {
    const end = body.lastIndexOf("</g>");
    body = `${body.slice(0, end)}${CLAWD_SPARK}${body.slice(end)}`;
  }
  // 발밑(21, 31)을 붙든 채 줄인다 — 작은 모델도 같은 바닥에 선다.
  const scale = tier ? CLAWD_SCALE[tier] : undefined;
  return scale ? `<g transform="translate(21 31) scale(${scale}) translate(-21 -31)">${body}</g>` : body;
}

interface AgyTileTheme {
  base: string;
  grads: readonly string[];
  moteA: string;
  moteB: string;
  stroke: string;
  strokeOpacity: number;
  scale?: number;
}

// Gemini 4 원소 체급(빠름→깊음: flash < hydrogen < argon < neon < carbon)과 기본 Google 4색 아치.
// 섬의 캐릭터(world/characters.ts)와 같은 색감·체급·장식 규칙을 쓴다.
const AGY_THEMES: Record<string, AgyTileTheme> = {
  default: {
    base: "#4285F4",
    grads: ["lg-agy-green", "lg-agy-yellow", "lg-agy-violet", "lg-agy-red"],
    moteA: "#669DF6",
    moteB: "#8AB4F8",
    stroke: "#FFFFFF",
    strokeOpacity: 0.28,
  },
  flash: {
    base: "#F59E0B",
    grads: ["lg-agy-flash-0", "lg-agy-flash-1", "lg-agy-flash-2"],
    moteA: "#FDE047",
    moteB: "#F59E0B",
    stroke: "#FFFFFF",
    strokeOpacity: 0.34,
    scale: 0.68,
  },
  hydrogen: {
    base: "#38BDF8",
    grads: ["lg-agy-hydrogen-0", "lg-agy-hydrogen-1", "lg-agy-hydrogen-2"],
    moteA: "#CFFAFE",
    moteB: "#67E8F9",
    stroke: "#FFFFFF",
    strokeOpacity: 0.34,
    scale: 0.78,
  },
  helium: {
    base: "#0D9488",
    grads: ["lg-agy-helium-0", "lg-agy-helium-1", "lg-agy-helium-2"],
    moteA: "#99F6E4",
    moteB: "#2DD4BF",
    stroke: "#FFFFFF",
    strokeOpacity: 0.34,
    scale: 0.84,
  },
  argon: {
    base: "#5B5CF6",
    grads: ["lg-agy-argon-0", "lg-agy-argon-1", "lg-agy-argon-2"],
    moteA: "#C4B5FD",
    moteB: "#8B5CF6",
    stroke: "#FFFFFF",
    strokeOpacity: 0.32,
    scale: 0.9,
  },
  neon: {
    base: "#2563EB",
    grads: ["lg-agy-neon-0", "lg-agy-neon-1", "lg-agy-neon-2"],
    moteA: "#38BDF8",
    moteB: "#E879F9",
    stroke: "#FFFFFF",
    strokeOpacity: 0.32,
  },
  carbon: {
    base: "#56637A",
    grads: ["lg-agy-carbon-0", "lg-agy-carbon-1", "lg-agy-carbon-2", "lg-agy-carbon-3"],
    moteA: "#FDE68A",
    moteB: "#F59E0B",
    stroke: "#FDE68A",
    strokeOpacity: 0.42,
  },
};

// Carbon 최상위 체급의 금빛 쌍별. 아치와 함께 뜨도록 logo-agy-levitate 안에 넣는다.
const AGY_SPARK = `<path d="M56 2.5L59.4 10.6L67.5 14L59.4 17.4L56 25.5L52.6 17.4L44.5 14L52.6 10.6Z" fill="#FFD766" stroke="#0F172A" stroke-opacity="0.24" stroke-width="1"/><path d="M77 6.5L79 11.2L83.7 13.2L79 15.2L77 19.9L75 15.2L70.3 13.2L75 11.2Z" fill="#FFF0B3" stroke="#0F172A" stroke-opacity="0.22" stroke-width="0.9"/>`;

// Orchestrator 의 궤도(orbit.ts): 구슬 둘이 꼬리를 끌며 아치의 허리를 돈다. 굵기가 고른 선으로 그리면 빛 받는 몸 위에 철사를
// 얹은 것처럼 겉돈다 — 꼬리는 끝이 뾰족한 면으로 채우고, 몸에는 꼬리의 그늘을 드리워 실제로 앞을 지나가게 한다.
interface OrbitLayers {
  back: string;
  front: string;
  /** 아치 위에 떨어지는 앞쪽 꼬리와 구슬의 그늘(아치 모양으로 오려 쓴다). */
  shade: string;
}

/** 꼬리 한 도막의 윤곽. from..to 는 구슬에서 꼬리 쪽으로 잰 각도, width 는 꼬리 굵기에 대한 비율, rise 는 위로 치우친 정도. */
function cometPath(comet: Comet, head: number, from: number, to: number, width = 1, rise = 0): string {
  const { rx, ry } = ORBIT_2D;
  const steps = Math.max(3, Math.ceil((to - from) / 0.11));
  const outer: string[] = [];
  const inner: string[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const back = from + ((to - from) * i) / steps;
    const a = head + back;
    // 앞으로 나올수록 굵고 뒤로 물러날수록 가늘다.
    const half = (ORBIT_2D.width / 2) * comet.size ** 0.5 * cometTaper(1 - back / comet.sweep) * (1 + 0.2 * Math.sin(a));
    const nx = ry * Math.cos(a);
    const ny = rx * Math.sin(a);
    const n = Math.hypot(nx, ny);
    const x = rx * Math.cos(a);
    const y = ry * Math.sin(a) - half * rise;
    const w = (half * width) / n;
    outer.push(`${(x + nx * w).toFixed(2)} ${(y + ny * w).toFixed(2)}`);
    inner.push(`${(x - nx * w).toFixed(2)} ${(y - ny * w).toFixed(2)}`);
  }
  return `M${outer.join("L")}L${inner.reverse().join("L")}Z`;
}

/** 궤도를 아치 뒤·앞으로 갈라 그린다. turn 은 한 바퀴(0…1) 가운데 어디인가 — 띠를 구울 때 칸마다 다르다. */
function agyOrbit(paint: OrbitPaint, band: string, turn: number): OrbitLayers {
  const { cx, cy, rx, ry } = ORBIT_2D;
  const layers = { back: "", front: "", shade: "" };
  const pearls = { back: "", front: "" };
  COMETS.forEach((comet, i) => {
    const head = (((comet.head - turn * Math.PI * 2) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    // 양 끝(0, π)에서 앞뒤가 바뀐다 — 거기서 도막을 끊는다. 이음매가 비치지 않게 조금 겹친다.
    const cuts = [0, ...[1, 2, 3].map((k) => k * Math.PI - head).filter((c) => c > 0 && c < comet.sweep), comet.sweep];
    for (let k = 0; k + 1 < cuts.length; k += 1) {
      const from = cuts[k]!;
      const to = cuts[k + 1]!;
      const side = Math.sin(head + (from + to) / 2) >= 0 ? "front" : "back";
      const a = Math.max(0, from - 0.05);
      const b = Math.min(comet.sweep, to + 0.05);
      const d = cometPath(comet, head, a, b);
      layers[side] += `<path d="${d}" fill="url(#lg-orbit-${band}-${side})"/>`;
      if (side === "front") {
        layers.front += `<path d="${cometPath(comet, head, a, b, 0.3, 0.42)}" fill="url(#lg-orbit-${band}-light)"/>`;
        layers.shade += `<path d="${d}"/>`;
      }
    }
    const depth = Math.sin(head);
    const side = depth >= 0 ? "front" : "back";
    const r = (ORBIT_2D.pearl * comet.size * (1 + 0.13 * depth)).toFixed(2);
    // 궤도 묶음은 기울어 있다 — 구슬의 빛은 아치와 같은 왼쪽 위에서 오도록 되돌려 세운다.
    const at = `translate(${(rx * Math.cos(head)).toFixed(2)} ${(ry * depth).toFixed(2)}) rotate(${((ORBIT_TILT * 180) / Math.PI).toFixed(1)}) scale(${r})`;
    pearls[side] += `<g transform="${at}"><circle r="1" fill="${paint.pearls[i]}"/><circle r="1" fill="url(#lg-orbit-pearl-shade)"/><circle r="1" fill="url(#lg-orbit-pearl-light)"/></g>`;
    if (side === "front") layers.shade += `<circle cx="${(rx * Math.cos(head)).toFixed(2)}" cy="${(ry * depth).toFixed(2)}" r="${r}"/>`;
  });
  const place = `transform="translate(${cx} ${cy}) rotate(${((-ORBIT_TILT * 180) / Math.PI).toFixed(1)})"`;
  return {
    back: `<g ${place}>${layers.back}${pearls.back}</g>`,
    front: `<g ${place}>${layers.front}${pearls.front}</g>`,
    shade: `<g clip-path="url(#lg-agy-clip)"><g transform="translate(0 3.5)" opacity="0.28"><g ${place} fill="#0B1030">${layers.shade}</g></g></g>`,
  };
}

/** 차림을 입힌 Antigravity 아치. 열쇠는 `agy`, `agy-orch`, `-twin`, 그 뒤에 `+carbon` 같은 원소 계열(brands.ts 의 tileLook). */
function agyLogo(key: string, turn = 0, withGlow = false): { viewBox: string; body: string } {
  const [base = "", tier] = key.split("+");
  const orchestrator = base.includes("-orch");
  const twin = base.includes("-twin");
  const theme = (tier && AGY_THEMES[tier]) || AGY_THEMES.default!;
  const hasSpark = tier === "carbon";
  const haloFill = `<path d="${AGY_ARCH}" fill="${theme.base}"/>${theme.grads.map((id) => `<path d="${AGY_ARCH}" fill="url(#${id})"/>`).join("")}`;
  const rects = `<rect width="112" height="112" fill="${theme.base}"/>${theme.grads.map((id) => `<rect width="112" height="112" fill="url(#${id})"/>`).join("")}`;
  const archCore = `
  <g clip-path="url(#lg-agy-clip)">
    ${rects}
    <circle class="logo-agy-glint" opacity="0.32" cx="56" cy="40" r="28" fill="url(#lg-agy-glint)"/>
    <g transform="rotate(-24 56 56)"><rect class="logo-agy-sheen" opacity="0" x="-92" y="-28" width="52" height="168" fill="url(#lg-agy-sheen)"/></g>
  </g>
  <path d="${AGY_ARCH}" fill="none" stroke="${theme.stroke}" stroke-opacity="${theme.strokeOpacity}" stroke-width="2.4"/>`;
  // 궤도는 아치와 같은 자리·크기로 움직이도록 아치 바로 앞뒤에 끼운다.
  const orbitKey = tier && AGY_THEMES[tier] ? (tier as AgyTier) : "default";
  const orbit = orchestrator ? agyOrbit(ORBIT_PAINTS[orbitKey], orbitKey === "flash" ? "sky" : "gold", turn) : undefined;
  const main = orbit ? `${orbit.back}${archCore}${orbit.shade}${orbit.front}` : archCore;
  // Twin 모드: 뒤쪽 우상단에 반투명 쌍둥이 아치를 한 겹 겹친다. 추가 필터 없이 벡터 경로만 써서 굽기·표시 비용이 같다.
  const twinLayer = twin
    ? `<g opacity="0.46" transform="translate(56 56) translate(15 -6) scale(0.84) translate(-56 -56)"><g clip-path="url(#lg-agy-clip)">${rects}</g><path d="${AGY_ARCH}" fill="none" stroke="${theme.stroke}" stroke-opacity="0.65" stroke-width="3"/></g><g transform="translate(56 56) translate(-9 5) scale(0.86) translate(-56 -56)">${main}</g>`
    : main;
  const archMoved = hasSpark ? `<g transform="translate(0 6)">${twinLayer}</g>` : twinLayer;
  const haloTransform = [hasSpark ? "translate(0 6)" : "", twin ? "translate(-6 4) scale(0.88)" : ""].filter(Boolean).join(" ");
  const haloMoved = haloTransform ? ` transform="${haloTransform}"` : "";
  const haloLayer = withGlow ? `<g class="logo-agy-halo" opacity="0.48" filter="url(#lg-agy-glow)"${haloMoved}>${haloFill}</g>\n` : "";
  let body = `
${haloLayer}<circle class="logo-agy-mote-a" opacity="0" cx="50" cy="90" r="2.6" fill="${theme.moteA}"/><circle class="logo-agy-mote-b" opacity="0" cx="62" cy="92" r="2.1" fill="${theme.moteB}"/>
<g class="logo-agy-levitate">${archMoved}${hasSpark ? AGY_SPARK : ""}</g>`;
  // 발밑(56, 96)을 붙든 채 줄인다 — 작은 모델(flash·hydrogen·helium·argon)도 같은 바닥에 선다.
  if (theme.scale) body = `<g transform="translate(56 96) scale(${theme.scale}) translate(-56 -96)">${body}</g>`;
  return { viewBox: orchestrator ? (hasSpark ? "0 0 112 112" : "0 2 112 110") : hasSpark ? "2 0 108 112" : "2 4 108 108", body };
}

interface SakanaTileTheme {
  body: string;
  fin: string;
  glow: string;
  bubbleA: string;
  bubbleB: string;
  stroke: string;
}

const SAKANA_THEMES: Record<string, SakanaTileTheme> = {
  default: { body: "lg-sakana-default", fin: "lg-sakana-default-fin", glow: "#E10600", bubbleA: "#FFE4E6", bubbleB: "#FCA5A5", stroke: "#FFE4E6" },
  ultra: { body: "lg-sakana-ultra", fin: "lg-sakana-ultra-fin", glow: "#E10600", bubbleA: "#FEF08A", bubbleB: "#FCA5A5", stroke: "#FDE68A" },
  cyber: { body: "lg-sakana-cyber", fin: "lg-sakana-cyber-fin", glow: "#E10600", bubbleA: "#67E8F9", bubbleB: "#A5B4FC", stroke: "#BAE6FD" },
  namazu: { body: "lg-sakana-namazu", fin: "lg-sakana-namazu-fin", glow: "#475569", bubbleA: "#E2E8F0", bubbleB: "#FCA5A5", stroke: "#E2E8F0" },
  marlin: { body: "lg-sakana-marlin", fin: "lg-sakana-marlin-fin", glow: "#2563EB", bubbleA: "#BAE6FD", bubbleB: "#FCA5A5", stroke: "#E0F2FE" },
};

const SAKANA_SPARK = `<path d="M36 4.8L37.9 9.1L42.2 11L37.9 12.9L36 17.2L34.1 12.9L29.8 11L34.1 9.1Z" fill="#FFD766" stroke="#780712" stroke-opacity="0.24" stroke-width="0.6"/><path d="M47.6 6.8L48.7 9.4L51.3 10.5L48.7 11.6L47.6 14.2L46.5 11.6L43.9 10.5L46.5 9.4Z" fill="#FFF0B3" stroke="#780712" stroke-opacity="0.2" stroke-width="0.5"/>`;

/** Sakana Code 복어(Fugu) 2D 로고. 3D 복어 아바타와 같은 크림슨·크림 투톤, 돌기, 볼터치, 오므린 입, 파닥이는 지느러미를 쓴다. */
function sakanaLogo(key: string, withGlow = false): { viewBox: string; body: string } {
  const [, tier] = key.split("+");
  const theme = (tier && SAKANA_THEMES[tier]) || SAKANA_THEMES.default!;
  const hasSpark = tier === "ultra";
  const haloLayer = withGlow
    ? `<g class="logo-sakana-halo" opacity="0.38" filter="url(#lg-sakana-glow)"><path d="${SAKANA_BODY}" fill="${theme.glow}"/><path d="${SAKANA_TAIL}" fill="${theme.glow}"/></g>\n`
    : "";
  const body = `
<ellipse class="logo-sakana-shadow" cx="35" cy="56" rx="16.5" ry="2.6" fill="#3B080A" opacity="0.22"/>
${haloLayer}<circle class="logo-sakana-bubble-a" opacity="0" cx="55.5" cy="24" r="2.2" fill="${theme.bubbleA}"/>
<circle class="logo-sakana-bubble-b" opacity="0" cx="51" cy="18.5" r="1.5" fill="${theme.bubbleB}"/>
<g class="logo-sakana-swim">
  <g class="logo-sakana-tail">
    <path d="${SAKANA_TAIL}" fill="url(#${theme.fin})"/>
    <path d="M16.4 34.5C13.6 32.5 11.4 29.4 9.6 28.4" fill="none" stroke="#FFF5EB" stroke-opacity="0.45" stroke-width="1" stroke-linecap="round"/>
  </g>
  <g class="logo-sakana-dorsal">
    <path d="${SAKANA_DORSAL}" fill="url(#${theme.fin})"/>
    <path d="M29 18C31.2 14.8 34.6 14.6 36.8 17.2" fill="none" stroke="#FFF5EB" stroke-opacity="0.45" stroke-width="1" stroke-linecap="round"/>
  </g>
  <path d="${SAKANA_SPINES}" fill="url(#${theme.fin})" stroke="${theme.stroke}" stroke-opacity="0.35" stroke-width="0.6" stroke-linejoin="round"/>
  <g clip-path="url(#lg-sakana-body)">
    <rect x="15" y="16" width="40" height="36" fill="url(#${theme.body})"/>
    <path d="M15 37.5C24 40.5 41 40.8 55 34.5V52H15Z" fill="url(#lg-sakana-belly)"/>
    <path d="M23 23.8C29.5 19.2 41.5 19.6 49.2 26.2" fill="none" stroke="#FFFFFF" stroke-opacity="0.42" stroke-width="2.2" stroke-linecap="round"/>
    <g transform="rotate(-24 35 34)"><rect class="logo-sakana-sheen" opacity="0" x="-14" y="10" width="18" height="48" fill="url(#lg-sakana-sheen)"/></g>
  </g>
  <path d="${SAKANA_BODY}" fill="none" stroke="${theme.stroke}" stroke-opacity="0.36" stroke-width="1.15"/>
  <ellipse cx="42.2" cy="38.2" rx="3.4" ry="2.1" fill="#FF8FA3" opacity="0.62"/>
  <ellipse cx="52.6" cy="36.2" rx="2.3" ry="1.8" fill="#FF7B7B" stroke="#96060B" stroke-opacity="0.28" stroke-width="0.7"/>
  <circle cx="52.8" cy="36.2" r="0.8" fill="#7F1D1D" opacity="0.65"/>
  <g class="logo-sakana-fin">
    <path d="${SAKANA_FIN}" fill="url(#${theme.fin})" stroke="#FFF5EB" stroke-opacity="0.45" stroke-width="0.8"/>
  </g>
  <g class="logo-sakana-eye">
    <circle cx="43.8" cy="31.2" r="4.8" fill="#FFFFFF"/>
    <circle cx="44.8" cy="31.2" r="2.95" fill="#111827"/>
    <circle cx="46.0" cy="29.8" r="1.15" fill="#FFFFFF"/>
    <circle cx="43.6" cy="32.6" r="0.55" fill="#FFFFFF" opacity="0.85"/>
  </g>
  ${hasSpark ? SAKANA_SPARK : ""}
</g>`;
  return { viewBox: hasSpark ? "3 2 57 58" : "3 6 57 54", body };
}

/**
 * 한 바퀴의 움직임. 원본의 박자를 한 바퀴 길이에 맞췄다(Clawd 는 걸음 네 번 = 3.84초, 아치는 3.6초).
 * 두 로고 모두 한 칸이 240ms 다(beat.ts 의 LOGO_STEP_MS). Clawd 의 한 걸음(0.96초)이 꼭 네 칸이라, 칸마다
 * 원본 keyframes 의 꼭짓점(다리가 가장 올라간 때, 몸이 가장 뜬 때)이 그대로 찍힌다. 눈을 감는 두 순간은 칸 사이에
 * 떨어지면 찍히지 않으므로(원본은 31%·65%) 가장 가까운 칸의 시각(31.25%·62.5%)으로 옮겨 두었다.
 * 프레임을 구울 때만 쓴다: --t 로 시각을 정하고 멈춰 둔 채 그린다.
 */
// perf-ok-block: 멈춰 둔 채(paused) 그림 띠로 굽는 데만 쓴다 — 화면에서 돌지 않는다(beat.ts 가 칸을 넘긴다)
const MOTION: Record<string, string> = {
  claude: `
*{animation-play-state:paused!important}
.logo-clawd-shadow{transform-box:view-box;transform-origin:21px 33.6px;animation:shadow .96s ease-in-out var(--t) infinite}
.logo-clawd-float{transform-box:view-box;transform-origin:21px 21px;animation:float .96s ease-in-out var(--t) infinite}
.logo-clawd-legs-a,.logo-clawd-legs-b{transform-box:view-box;transform-origin:21px 27px;animation:step .96s ease-in-out var(--t) infinite}
.logo-clawd-legs-b{animation-delay:calc(var(--t) - .48s)}
.logo-clawd-arm-l{transform-box:view-box;transform-origin:8px 21px;animation:arm-l .96s ease-in-out var(--t) infinite}
.logo-clawd-arm-r{transform-box:view-box;transform-origin:34px 21px;animation:arm-r .96s ease-in-out var(--t) infinite}
.logo-clawd-eyes{transform-box:view-box;transform-origin:21px 16.9px;animation:gaze 3.84s ease-in-out var(--t) infinite}
.logo-clawd-sheen{transform-box:view-box;opacity:1;animation:sheen 3.84s cubic-bezier(.4,0,.2,1) var(--t) infinite}
@keyframes shadow{0%,50%,100%{transform:scaleX(1);opacity:.24}25%,75%{transform:scaleX(.86);opacity:.15}}
@keyframes float{0%,50%,100%{transform:translateY(0)}25%,75%{transform:translateY(-1.4px)}}
@keyframes step{0%,100%{transform:translate(0,.2px)}25%{transform:translate(.25px,-1.7px)}50%{transform:translate(-.15px,.6px)}75%{transform:translate(0,.4px)}}
@keyframes arm-l{0%,100%{transform:translateY(-.55px) rotate(3.5deg)}50%{transform:translateY(.65px) rotate(-3.5deg)}}
@keyframes arm-r{0%,100%{transform:translateY(.65px) rotate(3.5deg)}50%{transform:translateY(-.55px) rotate(-3.5deg)}}
@keyframes gaze{0%,28%,68%,100%{transform:translateX(0) scaleY(1)}31.25%{transform:translateX(0) scaleY(.12)}34%,46%{transform:translateX(1.7px) scaleY(1)}50%,59.5%{transform:translateX(-1.7px) scaleY(1)}62.5%{transform:translateX(-1.7px) scaleY(.12)}}
@keyframes sheen{0%{transform:translateX(0)}52%,100%{transform:translateX(72px)}}`,
  agy: `
*{animation-play-state:paused!important}
.logo-agy-levitate{transform-box:view-box;transform-origin:56px 56px;animation:levitate 3.6s ease-in-out var(--t) infinite}
.logo-agy-halo{transform-box:view-box;transform-origin:56px 56px;animation:halo 3.6s ease-in-out var(--t) infinite}
.logo-agy-glint{transform-box:view-box;opacity:1;animation:glint 3.6s ease-in-out var(--t) infinite}
.logo-agy-sheen{transform-box:view-box;opacity:1;animation:sheen 3.6s cubic-bezier(.4,0,.2,1) var(--t) infinite}
.logo-agy-mote-a,.logo-agy-mote-b{transform-box:view-box;animation:mote 1.8s ease-out var(--t) infinite}
.logo-agy-mote-b{animation-delay:calc(var(--t) - .9s)}
@keyframes levitate{0%,100%{transform:translateY(2px)}50%{transform:translateY(-3.2px)}}
@keyframes halo{0%,100%{opacity:.44;transform:scale(.95)}50%{opacity:.86;transform:scale(1.08)}}
@keyframes glint{0%,100%{transform:translate(-22px,22px)}25%,75%{transform:translate(0,-12px)}50%{transform:translate(22px,22px)}}
@keyframes sheen{0%{transform:translateX(0)}48%,100%{transform:translateX(244px)}}
@keyframes mote{0%{transform:translateY(4px);opacity:0}30%{opacity:.85}100%{transform:translateY(-24px);opacity:0}}`,
  sakana: `
*{animation-play-state:paused!important}
.logo-sakana-shadow{transform-box:view-box;transform-origin:35px 56px;animation:s-shadow 1.8s ease-in-out var(--t) infinite}
.logo-sakana-halo{transform-box:view-box;transform-origin:35px 34.5px;animation:s-halo 1.8s ease-in-out var(--t) infinite}
.logo-sakana-swim{transform-box:view-box;transform-origin:35px 34.5px;animation:s-swim 1.8s ease-in-out var(--t) infinite}
.logo-sakana-tail{transform-box:view-box;transform-origin:18px 34.5px;animation:s-tail .9s ease-in-out var(--t) infinite}
.logo-sakana-dorsal{transform-box:view-box;transform-origin:32px 19px;animation:s-dorsal 1.8s ease-in-out var(--t) infinite}
.logo-sakana-fin{transform-box:view-box;transform-origin:33.5px 38px;animation:s-fin .6s ease-in-out var(--t) infinite}
.logo-sakana-eye{transform-box:view-box;transform-origin:43.8px 31.2px;animation:s-eye 3.6s ease-in-out var(--t) infinite}
.logo-sakana-sheen{transform-box:view-box;opacity:1;animation:s-sheen 3.6s cubic-bezier(.4,0,.2,1) var(--t) infinite}
.logo-sakana-bubble-a,.logo-sakana-bubble-b{transform-box:view-box;animation:s-bubble 1.8s ease-out var(--t) infinite}
.logo-sakana-bubble-b{animation-delay:calc(var(--t) - .9s)}
@keyframes s-shadow{0%,100%{transform:scaleX(1);opacity:.24}50%{transform:scaleX(.84);opacity:.14}}
@keyframes s-halo{0%,100%{opacity:.34;transform:scale(.96)}50%{opacity:.66;transform:scale(1.06)}}
@keyframes s-swim{0%,100%{transform:translateY(1.6px) rotate(1.6deg) scale(1)}50%{transform:translateY(-2.4px) rotate(-2deg) scale(1.035)}}
@keyframes s-tail{0%,100%{transform:rotate(-9deg) scaleX(.92)}50%{transform:rotate(9deg) scaleX(1.05)}}
@keyframes s-dorsal{0%,100%{transform:rotate(-3.5deg)}50%{transform:rotate(3.5deg)}}
@keyframes s-fin{0%,100%{transform:rotate(-16deg)}50%{transform:rotate(14deg)}}
@keyframes s-eye{0%,28%,66%,100%{transform:translate(0,0) scaleY(1)}33.33%{transform:translate(0,0) scaleY(.12)}40%,56%{transform:translate(.8px,-.5px) scaleY(1)}73.33%{transform:translate(0,0) scaleY(.12)}}
@keyframes s-sheen{0%{transform:translateX(0)}48%,100%{transform:translateX(108px)}}
@keyframes s-bubble{0%{transform:translate(0,4px) scale(.7);opacity:0}28%{opacity:.92}100%{transform:translate(4px,-16px) scale(1.15);opacity:0}}`,
};
// perf-ok-end

interface Logo {
  /** 타일을 채우도록 둘레의 빈 곳을 조금 잘라 본다(좌표계는 그대로다). */
  viewBox: string;
  /** 정지 SVG 본문 — 주변 번짐(halo)과 필터 없이 선명하게 그린다. */
  body: string;
  /** 움직이는 띠(bake) 본문 — 1회 비트맵 굽기에서만 윤곽 광채를 쓴다. */
  bakeBody: string;
  /** 칸마다 모양 자체가 바뀌는 로고(궤도를 도는 구슬)가 그 칸의 그림을 준다. 없으면 bakeBody 를 움직임(MOTION)만 달리해 쓴다. */
  bodyAt?: (frame: number) => string;
  /** 한 바퀴의 길이(초)와 그것을 나눈 칸 수 — 한 칸이 240ms. */
  seconds: number;
  frames: number;
  /** 한 바퀴의 움직임(MOTION 의 열쇠). */
  motion: string;
}

const LOGOS = new Map<string, Logo>();

/** 그 열쇠의 로고. Clawd 와 AGY 는 차림(Code Mode·Orchestrator·모델 계열)마다 실제로 쓸 때만 만들어 둔다 — 띠도 차림마다 지연 굽기한다. */
function logoOf(key: string): Logo | undefined {
  let logo = LOGOS.get(key);
  if (logo) return logo;
  if (/^claude(-code)?(\+\w+)?$/.test(key)) {
    logo = { viewBox: "2 3.5 38 38", body: clawd(key, false), bakeBody: clawd(key, true), seconds: 3.84, frames: 16, motion: "claude" };
    LOGOS.set(key, logo);
  } else if (/^agy(-orch)?(-twin)?(\+\w+)?$/.test(key)) {
    const built = agyLogo(key, 0, false);
    const baked = agyLogo(key, 0, true);
    logo = { viewBox: built.viewBox, body: built.body, bakeBody: baked.body, seconds: 3.6, frames: 15, motion: "agy" };
    if (key.startsWith("agy-orch")) logo.bodyAt = (frame) => agyLogo(key, frame / 15, true).body;
    LOGOS.set(key, logo);
  } else if (/^sakana(\+\w+)?$/.test(key)) {
    const built = sakanaLogo(key, false);
    const baked = sakanaLogo(key, true);
    logo = { viewBox: built.viewBox, body: built.body, bakeBody: baked.body, seconds: 3.6, frames: 15, motion: "sakana" };
    LOGOS.set(key, logo);
  }
  return logo;
}

/** 띠의 한 칸 크기(px). 가장 큰 타일(46px)을 2배 밀도로 그릴 만큼. */
const FRAME_PX = 92;

let defsReady = false;
const protos = new Map<string, SVGSVGElement>();
/** 구워 둔 띠의 주소. 굽는 중이면 그 약속. */
const strips = new Map<string, string | Promise<string | null>>();
const stillness = matchMedia("(prefers-reduced-motion: reduce)");

function ensureDefs(): void {
  if (defsReady) return;
  defsReady = true;
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  // display:none 으로 두면 일부 브라우저가 그 안의 필터와 오려 내기를 못 쓴다. 크기만 없앤다.
  svg.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden");
  svg.innerHTML = `<defs>${DEFS}</defs>`;
  document.body.append(svg);
}

/** 직접 만든 로고가 있는 벤더인가. */
export function hasLogo(key: string): boolean {
  return logoOf(key) !== undefined;
}

/**
 * 한 바퀴를 칸칸이 그려 가로로 이어 붙인 띠를 만든다. 그리지 못하면 null — 그때는 멈춘 그림으로 남는다.
 * 칸마다 data: SVG 를 따로 디코드하면 Blink 가 칸 수만큼(차림 5종이면 79개) SVG 문서를 만들어 MemoryCache 에
 * 붙들어 두고, Oilpan(cppgc) + V8 Major GC 가 뒤따라 CPU 를 쓴다. 한 띠의 모든 칸을 중첩 <svg> 한 장으로 묶어
 * blob URL 로 디코드한 뒤 즉시 해제해 SVG 문서를 띠당 1개로 줄이고 캐시 잔류를 없앤다.
 */
async function bake(key: string): Promise<string | null> {
  const logo = logoOf(key)!;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = FRAME_PX * logo.frames;
    canvas.height = FRAME_PX;
    const ctx = canvas.getContext("2d")!;
    let cells = "";
    for (let i = 0; i < logo.frames; i += 1) {
      const t = ((i / logo.frames) * logo.seconds).toFixed(4);
      cells += `<svg x="${i * FRAME_PX}" y="0" width="${FRAME_PX}" height="${FRAME_PX}" viewBox="${logo.viewBox}" style="--t:-${t}s">${logo.bodyAt?.(i) ?? logo.bakeBody}</svg>`;
    }
    const sheet = `<svg xmlns="${NS}" width="${canvas.width}" height="${FRAME_PX}"><defs>${DEFS}${BAKE_FILTERS}</defs><style>${MOTION[logo.motion]}</style>${cells}</svg>`;
    const svgUrl = URL.createObjectURL(new Blob([sheet], { type: "image/svg+xml;charset=utf-8" }));
    try {
      const img = new Image();
      img.src = svgUrl;
      await img.decode();
      ctx.drawImage(img, 0, 0, canvas.width, FRAME_PX);
      img.src = "";
    } finally {
      URL.revokeObjectURL(svgUrl);
    }
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done));
    return blob ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  }
}

/** 지금 몇 번째 칸인가. 모든 로고가 같이 넘어간다. */
let step = 0;
/** 문서에 붙은 활성 띠들 — 매 박자 querySelectorAll 로 전체 DOM 을 훑지 않는다. */
const activeStrips = new Set<HTMLElement>();
/** 목록 서랍(#roster)이 화면에 보이는지. 휴대폰에서 서랍이 닫혀 있는 동안은 안의 띠 transform 을 건드리지 않는다. */
let rosterVisible = true;
let rosterEl: HTMLElement | null = null;
let detailEl: HTMLElement | null = null;
let onDetailWake: (() => void) | undefined;
let wakeQueued = false;

/** 상태 창(#detail)에 움직이는 로고 띠가 붙었을 때 받을 콜백을 등록한다(beat.ts 의 solo 박자 깨우기). */
export function onDetailStrip(fn: () => void): void {
  onDetailWake = fn;
}

/** 타일이 DOM 에 붙은 직후(같은 턴 끝)에 #detail 안의 로고 띠 유무를 확인해 solo 박자를 깨운다. */
function scheduleDetailWake(): void {
  if (!onDetailWake || wakeQueued) return;
  wakeQueued = true;
  queueMicrotask(() => {
    wakeQueued = false;
    if (hasDetailStrip()) onDetailWake?.();
  });
}

/** 띠를 지금의 칸에 놓는다. */
function place(strip: HTMLElement): void {
  const frames = Number(strip.dataset.frames);
  strip.style.transform = `translateX(${-((step % frames) / frames) * 100}%)`;
}

/** 목록 서랍이 열리고 닫힐 때 알린다. 열리면 쉬던 동안 밀린 칸을 바로 맞춘다. */
export function setRosterVisible(visible: boolean): void {
  if (visible === rosterVisible) return;
  rosterVisible = visible;
  if (!visible) return;
  detailEl ??= document.getElementById("detail");
  const hiddenDetail = detailEl && detailEl.hidden ? detailEl : null;
  for (const strip of activeStrips) {
    if (!strip.isConnected) {
      activeStrips.delete(strip);
      continue;
    }
    if (hiddenDetail?.contains(strip)) continue;
    place(strip);
  }
  if (hasDetailStrip()) onDetailWake?.();
}

/** 상태 창(#detail)이나 보이는 목록(#roster) 안에 움직이는 로고 띠가 붙어 있는지. solo 박자가 전체 DOM 을 훑지 않게 한다. */
export function hasDetailStrip(): boolean {
  if (activeStrips.size === 0) return false;
  detailEl ??= document.getElementById("detail");
  const detailVisible = Boolean(detailEl && !detailEl.hidden);
  if (!rosterVisible && !detailVisible) return false;
  const hiddenDetail = detailVisible ? null : detailEl;
  for (const strip of activeStrips) {
    if (!strip.isConnected) {
      activeStrips.delete(strip);
      continue;
    }
    if (hiddenDetail?.contains(strip)) continue;
    if (rosterVisible || detailEl?.contains(strip)) return true;
  }
  return false;
}

/** 모든 로고를 한 칸 넘긴다. 장면이 그리는 프레임 안에서 불린다(beat.ts). */
export function stepLogos(): void {
  step += 1;
  if (activeStrips.size === 0) return;
  detailEl ??= document.getElementById("detail");
  const detailVisible = Boolean(detailEl && !detailEl.hidden);
  if (!rosterVisible && !detailVisible) return;
  const hiddenRoster = rosterVisible ? null : (rosterEl ??= document.getElementById("roster"));
  const hiddenDetail = detailVisible ? null : detailEl;
  for (const strip of activeStrips) {
    if (!strip.isConnected) {
      activeStrips.delete(strip);
      continue;
    }
    if (hiddenRoster?.contains(strip) || hiddenDetail?.contains(strip)) continue;
    place(strip);
  }
}

/** 타일마다 떼어 둔 정지 SVG 를 보관해 애니메이션 종료 시 복제 없이 복원한다. */
const staticSvgs = new WeakMap<HTMLElement, SVGSVGElement>();

function protoOf(key: string): SVGSVGElement {
  let proto = protos.get(key);
  if (!proto) {
    proto = document.createElementNS(NS, "svg");
    proto.setAttribute("viewBox", logoOf(key)!.viewBox);
    proto.setAttribute("aria-hidden", "true");
    proto.innerHTML = logoOf(key)!.body;
    protos.set(key, proto);
  }
  return proto;
}

/** 정지 SVG 를 타일에 부착한다(이미 있으면 건드리지 않는다). */
function attachStaticSvg(tile: HTMLElement, key: string): void {
  if (tile.querySelector("svg")) return;
  let svg = staticSvgs.get(tile);
  if (!svg) {
    svg = protoOf(key).cloneNode(true) as SVGSVGElement;
    staticSvgs.set(tile, svg);
  }
  tile.append(svg);
}

/** 움직이는 띠를 타일에 얹고, 뒤에 숨어 있을 정지 SVG 는 DOM 에서 분리해 유지 비용을 없앤다. */
function play(tile: HTMLElement, key: string, url: string): void {
  if (!tile.hasAttribute("data-active") || tile.querySelector(".logo-strip")) return;
  const svg = tile.querySelector("svg");
  if (svg) {
    staticSvgs.set(tile, svg);
    svg.remove();
  }
  const strip = document.createElement("span");
  strip.className = "logo-strip";
  strip.style.backgroundImage = `url(${url})`;
  const frames = logoOf(key)!.frames;
  strip.dataset.frames = String(frames);
  strip.style.width = `${frames * 100}%`;
  place(strip);
  tile.append(strip);
  activeStrips.add(strip);
  scheduleDetailWake();
}

/** 타일 자리에 놓을 로고. active 면 움직인다. */
export function logoTile(key: string, size: number, active: boolean): HTMLElement {
  ensureDefs();
  const tile = document.createElement("span");
  tile.className = "brand-tile brand-logo";
  tile.dataset.logo = key;
  tile.style.width = tile.style.height = `${size}px`;
  // 이미 구워 둔 띠가 있고 바로 움직일 타일이면 정지 SVG 를 붙였다 떼지 않는다.
  const readyStrip = active && !stillness.matches && typeof strips.get(key) === "string";
  if (!readyStrip) attachStaticSvg(tile, key);
  setLogoActive(tile, active);
  return tile;
}

/** 로고의 움직임을 켜고 끈다. 로고가 아닌 타일에는 아무 일도 하지 않는다. */
export function setLogoActive(tile: Element, active: boolean): void {
  if (!(tile instanceof HTMLElement) || !tile.classList.contains("brand-logo")) return;
  const on = active && !stillness.matches;
  const key = tile.dataset.logo!;
  if (on === tile.hasAttribute("data-active")) {
    if (!on) attachStaticSvg(tile, key);
    return;
  }
  tile.toggleAttribute("data-active", on);
  if (!on) {
    const existing = tile.querySelector<HTMLElement>(".logo-strip");
    if (existing) {
      activeStrips.delete(existing);
      existing.remove();
    }
    attachStaticSvg(tile, key);
    return;
  }
  let strip = strips.get(key);
  if (!strip) {
    strip = bake(key).then((url) => {
      if (url) strips.set(key, url);
      return url;
    });
    strips.set(key, strip);
  }
  if (typeof strip === "string") play(tile, key, strip);
  else void strip.then((url) => url && play(tile, key, url));
}
