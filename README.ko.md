<div align="center">

<img src="docs/img/icon.svg" width="68" height="68" alt="Agent World 아이콘" />

# Agent World

**herdr 에 띄워 둔 코딩 에이전트들이 사는 3D 마을 대시보드 — 공간 상태 표시, 실시간 터미널, 플랜·리뷰 카드, 모바일 PWA 알림 답장, 여러 PC 전체 보기.**

[English](README.md) · **한국어** · [홈페이지](https://agent-world.ksyoon.com/)

[![최신 릴리스](https://img.shields.io/github/v/release/KyongSik-Yoon/agent-world?label=%EB%A6%B4%EB%A6%AC%EC%8A%A4&color=3B6EF5&style=flat-square)](https://github.com/KyongSik-Yoon/agent-world/releases/latest)
[![플랫폼](https://img.shields.io/badge/%ED%94%8C%EB%9E%AB%ED%8F%BC-Linux%20%C2%B7%20macOS-1A2238?style=flat-square)](#herdr-플러그인으로-쓰기)
[![런타임](https://img.shields.io/badge/%EB%9F%B0%ED%83%80%EC%9E%84-Bun%20%2B%20herdr%200.9.5%2B-D77757?style=flat-square)](#herdr-플러그인으로-쓰기)
[![에이전트](https://img.shields.io/badge/%EC%97%90%EC%9D%B4%EC%A0%84%ED%8A%B8-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity%20%C2%B7%20Sakana%20Code-4A4F8C?style=flat-square)](#동작-원리)
[![홈페이지](https://img.shields.io/badge/%ED%99%88%ED%8E%98%EC%9D%B4%EC%A7%80-agent--world.ksyoon.com-2FBF71?style=flat-square)](https://agent-world.ksyoon.com/)
[![라이선스: MIT](https://img.shields.io/github/license/KyongSik-Yoon/agent-world?color=2FBF71&style=flat-square)](LICENSE)

<br />

<a href="https://agent-world.ksyoon.com/">
  <img src="docs/img/demo.gif" alt="Agent World 시연: 3D 섬 위 공간 상태 표시, 실시간 터미널과 플랜 승인, 모바일 PWA 푸시 알림 답장, 여러 PC 전체 보기와 낮·밤 테마" width="880" />
</a>

<sub>인터랙티브 소개 페이지: <a href="https://agent-world.ksyoon.com/">agent-world.ksyoon.com</a> · 100% 로컬 동작 — 루프백(<code>127.0.0.1</code>)에만 묶이고 필요 시 Tailscale 로 안전하게 엽니다.</sub>

</div>

---

[herdr](https://herdr.dev) 에 띄워 둔 코딩 에이전트를 3D 마을로 보여 주는 로컬 대시보드입니다. 에이전트 하나가 캐릭터 하나이고, **캐릭터가 서 있는 곳을 보면 상태를 알 수 있습니다.** herdr 창으로 돌아가지 않고 여기서 바로 지시를 보내고, 플랜·질문에 답하고, 실시간 터미널을 쓰고, 새 워크스페이스(집)와 워크트리를 만듭니다.

```sh
herdr plugin install KyongSik-Yoon/agent-world
```

**herdr 0.9.5 이상**과 **[Bun](https://bun.sh)**만 있으면 설치는 끝입니다(Bun 1.4.4 에서 확인). `Agent World: open in browser` 동작을 부르면 브라우저로 열립니다. herdr 에는 플러그인 동작 팔레트가 없으니 처음 한 번 키를 묶어 두세요([herdr 플러그인으로 쓰기](#herdr-플러그인으로-쓰기)).

> 스크린샷은 실제 세션이 아니라 가상의 프로젝트를 흉내 낸 시험용 세션(`dev/mock-herdr.ts`)에서 찍었습니다.

## 무엇을 할 수 있나

### 서 있는 곳이 상태

<img src="docs/img/overview.webp" alt="섬 위의 집 네 채와 에이전트 아홉. 광장에는 일을 끝낸 캐릭터 둘이 초록 빛기둥 아래 서 있고, 왼쪽 목록은 확인 필요·완료·작업 중·대기로 묶여 있다" width="960" />

| 상태 | 캐릭터가 서 있는 자리 |
| --- | --- |
| **작업 중** | 자기 워크스페이스 집터 마당에서 일합니다. 말풍선에 지금 하는 일이 뜹니다. |
| **확인 필요** | 집터 대문 앞에 나와 **빨간 빛기둥** 아래에서 뜁니다. |
| **완료** | 가운데 광장으로 걸어 나와 **초록 빛기둥** 아래에서 기다립니다. |
| **대기** | 집 옆에서 졸고 있습니다(흐리게 보입니다). |

탭을 하나씩 넘겨 볼 필요 없이, 광장에 누가 나와 있고 대문 앞에서 누가 뛰는지만 보면 됩니다. `N` 을 누르면 확인할 캐릭터로 차례로 이동합니다.

### 상태 창, 지시 보내기 및 실시간 터미널

<img src="docs/img/detail.webp" alt="작업 중인 캐릭터의 상태 창. 모델, effort, 컨텍스트, 브랜치와 마지막 지시·응답이 보이고 아래에 빠른 키 줄과 입력창이 있다. 카메라는 그 캐릭터가 사는 집을 비추고, 가운데 아래에는 그 터미널 화면이 흐른다" width="960" />

- **한 창에 모인 맥락** — 캐릭터를 누르면 모델, effort, 컨텍스트, 브랜치, 마지막 지시와 응답(`복사`로 마크다운 원문 복사), 방금 친 명령의 결과(`/context`·플러그인 명령처럼 모델에게 가지 않는 명령, Claude Code), 활동 로그(한 줄 요약을 누르면 응답 전문·실행 명령 원문 펼침), 터미널 화면이 한 창에 나옵니다.
- **자연스러운 카메라 & 창 크기** — 카메라는 해당 집터(완료 시 광장)를 비추고, 같은 집 주민을 고르면 움직이지 않으며, 창을 닫으면(`✕` / `Esc`) 보던 자리와 배율로 돌아옵니다. 창 왼쪽 가장자리를 끌어 폭을 조절하고(기억됨), 두 번 누르면 초기화됩니다.
- **전달 확인, 파일 첨부 & 초안 보존** — 아래 입력창(`C`)에서 Enter 로 보내고 Shift+Enter 로 줄을 바꿉니다(터치 기기는 Enter 가 줄바꿈, 보내기 단추로 전송). 에이전트 로그에 사용자 턴이 찍힌 것(또는 Claude Code 대기열 진입)을 확인한 뒤 전달 완료를 알립니다. 파일은 종류를 가리지 않고 붙여넣기·드래그·`＋` 로 한 번에 8개까지 함께 보냅니다 — 이미지(PNG·JPEG·GIF·WebP, 장당 10MB)는 작은 그림으로, 그 밖의 파일(PDF·로그·압축 파일 등, 개당 50MB)은 이름과 크기로 보입니다. 10,000자 이상의 긴 글을 입력창에 붙여 넣으면 자동으로 `.txt` 파일로 첨부됩니다. 작성 중이던 입력·첨부·질문 답안·플랜/변경 줄 댓글 초안은 주민을 바꾸거나 창을 닫고(`Esc`) 새로고침해도 최대 24시간 동안 유지됩니다.
- **`/` 스킬·명령 선택기** — **Claude Code**·**Antigravity**·**Sakana Code** 세션에서 입력창 맨 앞에 `/` 를 치면 스킬과 안전한 내장 명령(`/clear`, `/compact`, `/context`, Antigravity 프롬프트 명령 `/plan`, `/goal`, `/grill-me`, `/teamwork`, `/boost`, `/browser`, `/schedule`, `/learn` 등)을 걸러 고릅니다. 바로 보내지 않고 `/이름 ` 만 채워 넣습니다.
- **멈추기 & 세션 전용 모델 변경** — 일하는 중 오른쪽 끝 `멈추기`로 현재 턴만 깔끔하게 끊습니다(Claude Code 의 대기 지시·백그라운드 에이전트 포함, 완료 알림 없이 확인 처리). 모델 줄의 `바꾸기…`로 Claude Code·Codex·Antigravity 의 모델과 effort 를 **그 세션에만** 바꿉니다(다른 세션 기본값 유지). Antigravity 는 herdr 가 되살리면 기본 모델로 뜨므로, 월드가 세션마다 쓰던 모델로 돌려놓습니다.
- **가운데 터미널 & 전체 화면** — 넓은 화면에서는 목록과 상태 창 사이 아래에 터미널이 실시간으로 흐르며, 눌러서 바로 입력(한글 IME 포함, `Shift+Esc` 또는 바깥 클릭으로 해제)합니다. 입력 중에는 마우스 클릭·올리기·휠(전체 화면 Claude Code)도 그대로 터미널로 갑니다. 머리줄 단추로 세로로 끝까지 늘였다가 원래 높이로 되돌릴 수 있습니다. `` ` `` 로 크게 열어 `지난 출력 보기`(전체 화면 Claude Code 는 마우스 휠 줄 단위 스크롤)를 쓰고, **ghostty** 색·테마·글꼴을 그대로 휴대폰까지 보여 줍니다.
- **완료 확인 & herdr 이동** — 끝난 캐릭터는 `확인 완료`(`D`)를 누르거나 새 지시를 보낼 때까지 광장에서 기다립니다(토스트에서 되돌리기 가능). `herdr 에서 열기`(`Enter`)로 해당 pane 으로 이동하며 Hyprland 에서는 터미널 창도 앞으로 올립니다.

<img src="docs/img/terminal.webp" alt="크게 연 터미널. 에이전트의 화면이 색까지 그대로 보이고, 키 입력은 pane 으로 바로 간다" width="960" />

### 질문·플랜·아티팩트·리뷰 카드

<img src="docs/img/blocked.webp" alt="확인 필요 상태. 캐릭터가 대문 앞에서 빨간 고리를 두르고 있고, 상태 창 위쪽에 에이전트가 띄운 권한 대화상자가 그대로 보인다" width="960" />

- **원본 권한·질문 대화상자** — 에이전트가 권한이나 질문을 띄우면 상태 창 위쪽에 그 화면을 그대로 보여 주고, 아래 빠른 키 줄로 번호나 키를 그대로 보냅니다.
- **질문에 골라 답하기 (`desk-look 0.83.1+`, Antigravity)** — Claude(`desk-look`)의 질문 카드와 Antigravity(`agy`)의 `ask_question` 창은 터미널 화면 대신 양식으로 그립니다. 선택지를 누르거나(여러 개 고르기 포함) 직접 적고 `답 보내기`(또는 Enter)를 누르면 질문이 여럿이어도 한 번에 전해지고, 세션 로그로 전달까지 확인합니다. 그 밖의 권한 확인과 대화상자는 위의 터미널 화면과 빠른 키로 답합니다.
- **플랜 읽기·승인·줄 댓글 (`desk-plan`)** — 플랜 승인 카드의 `플랜 읽기`로 제목·표·코드가 살아 있는 전문을 띄웁니다(에이전트 수정 시 실시간 갱신). `승인하고 시작`, `고쳐 달라고 하기`(`Ctrl+Enter`), **`줄 댓글`**(줄 번호/범위 선택 후 원문 인용 피드백)을 지원하며, 그린 글에서도 문단·항목·표 행에 바로 답니다(`J`/`K` 이동, `Shift` 로 범위, `C` 댓글, `L` 줄 보기, `I` 글 칸 — 마우스 없이), 터미널에서 이미 답한 경우 중복 입력을 막고 세션 로그로 전달까지 확인합니다.
- **Antigravity 아티팩트** — 승인을 기다리는 아티팩트(`/artifact to review`)와 조사·감사 보고서도 같은 창에서 열어 `승인하고 진행`, `고쳐 달라고 하기`, 줄 댓글로 응답합니다.
- **리뷰 보고 (`desk-review`)** — `/desk-review:simplify-review` 가 끝나면 `리뷰 읽기`(`R`)로 남은 결함·고친 것·넘긴 정리 등을 한눈에 보고, 수정할 항목을 골라 `고치게 하기`로 바로 보냅니다.
- **문서 미리보기 (`desk-look`)** — Claude 가 쓴 `.md` 나 `preview` 도구로 연 문서에 `읽기`(`M`)가 붙어 실시간 갱신과 줄 댓글 코멘트를 보냅니다. 리뷰·문서·아티팩트 카드에는 경과 시각("3시간 전")이 표시되며 `×` 로 닫을 수 있습니다.
- **응답 속의 코드** — 응답·문서·MR 설명에 든 코드는 변경 읽기와 같은 모양으로 그립니다. 에이전트가 글자로 적어 둔 파일 이름과 줄 번호는 머리와 번호 칸으로 옮기고, 더한 줄과 뺀 줄은 색으로 가르며, 복사하면 코드만 나옵니다. 크게 보기에서 줄 번호를 누르면 그 줄에 댓글을 답니다. 응답에 적힌 파일이 이 에이전트의 변경에 들어 있으면 파일 이름(`src/app.ts:42`)이나 코드 상자의 머리를 눌러 변경 읽기의 그 줄로 건너가고(크게 보기에서는 `G`), 옮겨 적은 코드에서 그 변경이 더한 줄은 초록으로 보입니다.
- **머메이드 그림** — 응답·문서·MR 설명에 든 ` ```mermaid ` 코드는 그림으로 그려 보여 줍니다. 상자 머리의 `코드`로 원문과 오가고, 넓은 그림은 상자 안에서 옆으로 밀어 봅니다. 그리개는 그림이 처음 보일 때만 받습니다.
- **변경 읽기 (MR·PR 리뷰)** — `변경 읽기`(`G`)로 이 에이전트의 브랜치가 바꾼 파일을 한 창에서 훑습니다. 왼쪽에는 파일 목록이나 MR 설명이, 오른쪽에는 바뀐 코드가 놓이고, 설명 속 코드 링크를 누르면 그 줄로 갑니다. 줄 댓글은 코드의 줄에도 MR 설명의 문단·항목·표 행에도 다른 읽기 창과 같은 키로 달고(더블클릭, `J`/`K`, `Shift`, `C`, `I` — 마지막에 만진 칸에서 움직이고, `S` 로 왼쪽 칸을 바꿉니다), `N`/`P` 로 변경 사이를, `←`/`→` 로 파일 사이를 건너며, `L` 로 파일 전체를 펴고 `V` 로 봤음을 표시합니다. 데스크톱에서는 `F` 로 창을 화면에 꽉 채우고, 두 칸 사이의 선을 끌어 비율을 바꾸거나 끝까지 끌어 한쪽을 접으며(`B` 는 왼쪽 접기), 선을 더블클릭하면 처음 비율로 돌아갑니다. 모은 댓글은 `코멘트 보내기`(`Ctrl+Enter`)로 에이전트에게만 가고 GitLab·GitHub 에는 남지 않습니다. 코드는 이 PC 의 git 에서 읽어 아직 커밋하지 않은 고침도 보이고, 이미 올렸거나 합쳐서 남은 것이 없으면 마지막에 올린(합친) 변경을, 에이전트가 다른 브랜치에서 고치고 돌아왔으면 그 브랜치의 변경을 브랜치 이름과 함께 보여 주며, 설명은 `glab`·`gh` 가 있을 때 나옵니다. 에이전트가 변경을 하는 일 단위로 나눠 답했으면(번호를 단 `덩어리` 표와 파일 이름·줄 번호 — `/mr-slice` 같은 스킬) 왼쪽에 `덩어리` 칸이 먼저 떠서, 고른 덩어리의 코드만 보며 `←`/`→` 로 1번부터 차례로 넘깁니다. 표에 없는 변경은 `나머지`로 모여 빠뜨리지 않습니다. 에이전트가 브랜치를 바꾸지 않고 다른 MR·PR 을 리뷰하는 중이면 — 번호를 주고 리뷰 스킬을 불렀거나(`/code-review 12`) 에이전트가 그 코드를 받아 읽었으면(`glab mr diff 12`, `gh pr diff 12`) — 폴더의 브랜치 대신 그 MR 의 변경을 받아 둔 커밋에서 읽어 보여 주고, 단추 하나로 폴더의 변경과 오갑니다. 응답·플랜·MR 설명에 적힌 이 저장소의 MR·PR(주소, `MR !12`, `PR #12`)을 누르면 그 변경을 바로 엽니다. 커밋이 이 PC 에 없으면 그때 한 번 원격 저장소에서 받아 오며, 브랜치와 작업 폴더는 건드리지 않습니다. 주소는 `Ctrl`+클릭하면 평소처럼 새 탭으로 열립니다.

### 집 짓기, 워크트리 및 요금제 사용량

- **집 짓기 (`B`)** — 폴더, 이름, 워크트리 여부, 에이전트·모델·effort, 첫 지시까지 한 번에 정합니다. Claude Code 는 세션 전용 `Code Mode (실험 기능)` 을 지원하며(얼굴에 어두운 띠와 `>_` 표시), 모델 체급도 캐릭터 크기와 금빛 별(Fable)로 구분됩니다.
- **마을 (`P`)** — 1~N개의 로컬 집(저장소)을 한 마을로 묶어 반장(코디네이터)과 마을 주민들을 조율합니다. 각 주민은 자기 저장소의 로컬 워크트리 별채에서 실행되므로 저장소별 설정·훅·로컬 환경이 깨지지 않으며, Claude Code·Codex·Antigravity·Sakana Code 주민을 자유롭게 합류·편집·추가하고 목록 위 고르기 칸에서 마을을 골라 걸러 볼 수 있습니다. 마을 규칙(`INSTRUCTIONS.md`)·수첩(`MEMORY.md`) 공유와 실제 동작 상태를 보여 주는 완료·막힘 자동 보고 배지를 제공하며, 반장은 경량 CLI(`scripts/project-ctl.ts`)나 세션 전용 MCP(`scripts/project-mcp.ts`)로 스코프 제한 안에서 주민 현황·diff 조회와 병렬 지시를 수행합니다.
- **본채 + 워크트리 별채** — 같은 저장소의 워크트리는 한 집터를 공유해 본체 체크아웃 옆에 작은 별채로 붙습니다. 집 문패를 눌러 `새 주민`, `새 탭`, `워크트리 추가`, 이름 바꾸기, 안전한 철거(함께 꺼지는 에이전트 목록 확인)를 합니다.
- **요금제·한도 사용량** — 상단 막대에 하네스별 로고와 최다 사용 한도 창 비율이 뜹니다(70% 주황, 90% 빨강). 누르면 요금제 이름과 창별 사용량·남은 양·초기화 시각이 나옵니다.

### 휴대폰 PWA 및 푸시 알림 답장

<p align="center">
  <img src="docs/img/phone.webp" alt="휴대폰 폭의 월드 화면" width="300" />
  &nbsp;
  <img src="docs/img/phone-detail.webp" alt="휴대폰에서 연 확인 필요 상태 창. 대화상자 아래에 빠른 키 버튼이 두 줄로 놓여 있다" width="300" />
</p>

- **엄지 중심·배터리 배려 모바일 화면** — 좁은 화면에서는 막대가 아래로 내려오고(사용량·상태별 숫자·`다음 확인`), 숫자를 누르면 목록 서랍과 보조 단추가 열립니다. 필터가 켜져 있으면 목록 상단에 `N/M명 보는 중 · 모두 풀기` 바가 뜨고, 휴대폰 목록 단추는 파란 깔때기 아이콘으로 바뀝니다. 휴대폰에서 큰 읽기 창(변경·플랜·문서·마을)이나 터미널 전체 화면을 보는 동안에는 뒤에 가려진 3D 장면·목록·상태 창 갱신을 멈추고 닫힐 때 한 번에 반영해 배터리를 아낍니다. 읽기 창의 아래 글 칸과 줄 댓글 칸도 한 줄로 줄여 본문을 더 넓게 보여 줍니다. 터치 터미널은 고정(sticky) `Ctrl`/`Alt` 와 특수 키 줄을 제공하고, 세로 화면에서 표 칸을 깨지 않고 줄을 접어 보여 줍니다.
- **홈 화면 앱 설치 (PWA)** — Android Chrome(`앱 설치` / `홈 화면에 추가`)이나 iOS Safari(`홈 화면에 추가`, 푸시는 iOS 16.4+)로 주소창 없는 전체 화면 앱처럼 씁니다. 서버 업데이트 시 열려 있는 화면은 작업 중이 아닐 때 자동으로 새로고침됩니다.
- **Web Push 알림 및 알림에서 바로 답장 (휴대폰 · Wear OS)** — 종 단추를 기기마다 켜면 화면이 꺼져 있어도 종단간 암호화된 알림을 받습니다(중간 푸시 서버는 내용을 읽지 못함):
  - **완료 알림**에는 모바일에서 마지막 응답이 약 1,000자까지 실리며, Android Chrome 과 짝지은 **Wear OS 워치**에서 **`답장`** 으로 다음 지시를 바로 보낼 수 있습니다. 휴대폰이 잠들어 PC 에 닿지 못하면 저절로 몇 번 더 보내고, 그래도 안 되면 알림에 **`다시 보내기`** 를 답니다(두 번 들어가지 않습니다).
  - **플랜·질문 알림**(`desk-plan`, `desk-look 0.83.1+`, Antigravity)에서는 알림의 **`승인` / `승인 또는 고칠 점`** 과 번호 붙은 **`답하기`** 로 폰과 워치에서 바로 응답합니다.
  - **활성 기기 감지** — PC 앞에 앉아 있는 동안에는 PC 로만 알림이 가고 폰·워치는 울리지 않으며, 자리를 뜨면 7분 안에 미확인된 알림을 폰으로 넘겨 줍니다.
  - `/compact` 는 *"대화를 요약했습니다"* 로 알리고, 일하는 도중의 자동 요약은 알리지 않습니다.

### 여러 PC 전체 보기 (`/all`) 및 낮·밤 테마

<img src="docs/img/all.webp" alt="여러 PC 의 월드를 섬 하나씩으로 모아 보여 주는 전체 보기 화면" width="960" />

<img src="docs/img/night.webp" alt="밤 테마의 월드. 어두운 남색 섬 위에 이름표와 말풍선이 떠 있다" width="960" />

- **여러 PC 를 한 화면에 (`/all`)** — PC 마다 띄워 둔 Agent World 를 Tailscale 로 묶어 작은 SVG 섬으로 모아 봅니다(가만히 있을 때 0 FPS, Three.js 미사용). 섬을 누르면 그 PC 의 3D 월드로 들어가며, 모아 보는 서버는 다른 PC 의 접속 열쇠를 저장하지 않고 잠긴 섬의 정보는 아예 보내지 않습니다.
- **낮과 밤 테마** — 기기의 라이트/다크 설정을 자동 추종하며, `T` 로 `기기 따름 → 낮 → 밤` 을 전환합니다.

## 조작과 단축키

**카메라:** 드래그로 회전 · `Space`+드래그(또는 휠/오른쪽 드래그)로 이동 · 휠로 확대/축소 · `H`(`⌂`)로 초기화.

| 키 | 동작 | 키 | 동작 |
| :---: | --- | :---: | --- |
| `N` | 다음 확인 대상 | `B` | 집 짓기 (새 워크스페이스) |
| `C` | 입력창에 말 걸기 | `Enter` | herdr 해당 pane 으로 이동 |
| `` ` `` | 터미널 전체 화면 | `/` | 이름·스페이스·모델 찾기 |
| `D` | 확인 완료 | `H` | 처음 화면으로 카메라 복귀 |
| `R` | `desk-review` 리뷰 읽기 | `T` | 낮/밤 테마 전환 |
| `M` | `desk-look` 문서 읽기 | `Esc` | 창/패널 닫기 |
| `A` | 마지막 응답 크게 보기 | `Alt`+`1`–`9` | 목록의 위에서 N번째 주민 고르기 |
| `J` / `K` | 목록의 아래·위 주민 고르기 | `G` | 변경 읽기 (브랜치 diff·MR 설명) |
| `P` | 마을 관리 창 열기 | `?` | 단축키 안내 열기 |

한글 입력 상태에서도 물리 자판 자리로 동일하게 동작하며, 입력란이나 터미널에 글을 치는 동안에는 단축키가 꺼집니다(글을 쓰는 중에도 `Alt`+`1`–`9` 로 주민을 바꿀 수 있습니다).

## herdr 플러그인으로 쓰기

```sh
herdr plugin install KyongSik-Yoon/agent-world
```

설치하면 herdr 가 시작할 때마다 세션별 서버를 자동으로 띄우고(세션 종료 1분 뒤 자동 종료), 네 가지 동작을 등록합니다.

| 동작 | id | 설명 |
| --- | --- | --- |
| `Agent World: open in browser` | `open` | 서버가 없으면 띄우고 접속 열쇠와 함께 브라우저로 엽니다. |
| `Agent World: show address` | `info` | 다른 기기 첫 접속용 열쇠 포함 주소를 팝업으로 보여 줍니다(`o` 열기 · `r` 재시작 · `s` 끄기). |
| `Agent World: restart` | `restart` | 서버를 껐다가 다시 띄웁니다(업데이트·설정 변경 후). |
| `Agent World: stop` | `stop` | 현재 herdr 세션의 서버를 끕니다. |

자주 쓰는 동작은 `~/.config/herdr/config.toml` 에 키를 묶고 `herdr server reload-config` 를 실행하세요:

```toml
[[keys.command]]
key = "prefix+shift+o"
type = "plugin_action"
command = "kyongsik-yoon.agent-world.open"
description = "Agent World: open in browser"

[[keys.command]]
key = "prefix+i"
type = "plugin_action"
command = "kyongsik-yoon.agent-world.info"
description = "Agent World: show address"
```

묶지 않은 동작은 herdr pane 안에서 바로 부릅니다:

```sh
herdr plugin action invoke restart --plugin kyongsik-yoon.agent-world
```

설정은 `herdr plugin config-dir kyongsik-yoon.agent-world` 경로의 `env` 파일에 `AGENT_WORLD_*` 변수를 적고 `restart` 하면 반영됩니다:

```sh
AGENT_WORLD_LANG=en
AGENT_WORLD_READONLY=1
```

로그: `herdr plugin log list --plugin kyongsik-yoon.agent-world` 및 플러그인 상태 폴더의 `server.log`.

## 직접 실행 및 다른 기기에서 쓰기

```sh
git clone https://github.com/KyongSik-Yoon/agent-world
cd agent-world
bun install
bun start            # Agent World → http://127.0.0.1:4780/#k=<열쇠>
```

출력된 열쇠 포함 주소로 브라우저마다 처음 한 번만 열면 이후에는 `http://127.0.0.1:4780` 만으로 열립니다. 주소를 다시 보려면 `bun run url` 을 실행합니다.

### 다른 기기에서 쓰기 (Tailscale 전용)

공인 인터넷에는 공개하지 않고 tailnet 안에서만 엽니다(`tailscale serve` HTTPS 모드만 지원, `tailscale funnel` 및 `--tcp` 전달은 거절):

```sh
AGENT_WORLD_TRUST_HOSTS=<host>.<tailnet>.ts.net:4780 bun start
tailscale serve --bg --https=4780 http://127.0.0.1:4780
```

### 여러 PC 를 한 화면에 (`/all`)

```sh
# 모아 보여 줄 PC (다른 PC 들은 위 방식대로 tailnet 에 노출된 상태)
AGENT_WORLD_WORLDS="노트북=https://lap.<tailnet>.ts.net:4780,빌드 서버=https://build.<tailnet>.ts.net:4780" bun start

# 다른 PC 들 — 위 막대에 `전체 보기` 버튼 추가
AGENT_WORLD_ALL=https://desk.<tailnet>.ts.net:4780/all bun start
```

### 환경 변수

| 변수 | 설명 |
| --- | --- |
| `AGENT_WORLD_PORT` | 포트(기본 세션 `4780`, 이름 붙은 세션 `4781–4879` 고정 매핑, 사용 중이면 최대 10칸 이동; 직접 지정 시 이동 안 함). 루프백 전용. |
| `AGENT_WORLD_LANG` | 기본 언어(`en` 영어, 그 외 한국어). 상단 `EN`/`한` 버튼이나 `?lang=en` 으로 브라우저별 전환 가능. |
| `AGENT_WORLD_READONLY=1` | 보기 전용(지시·키 입력·생성·닫기·`herdr 에서 열기` 거절, 조회도 열쇠 필요). |
| `AGENT_WORLD_TRUST_HOSTS` | `tailscale serve` 호스트 목록(쉼표 구분). 같은 Tailscale 계정의 요청만 허용. |
| `AGENT_WORLD_WORLDS` | `/all` 전체 보기용 `이름=URL` 목록(쉼표 구분). |
| `AGENT_WORLD_NAME` | `/all` 에서 이 PC 섬에 붙는 이름(기본 호스트 이름). |
| `AGENT_WORLD_ALL` | 상단 `전체 보기` 버튼이 돌아갈 `/all` 허브 주소. |
| `AGENT_WORLD_OUTSIDE=1` | herdr 연결 중에도 herdr 밖의 세션(다른 터미널·데스크톱 앱)을 함께 표시. |
| `AGENT_WORLD_RAISE=0` | `herdr 에서 열기` 클릭 시 터미널 창을 앞으로 가져오지 않음. |
| `AGENT_WORLD_CLAUDE_USAGE_API=0` | Claude Code 사용량 API 직접 조회 비활성화. |
| `HERDR_SOCKET_PATH` | herdr 소켓 경로(기본 `~/.config/herdr/herdr.sock`). |
| `AGENT_WORLD_DEV=1` | 화면 코드 수정 시 요청마다 번들 재빌드(`bun run dev`). |

## 보안

터미널 화면을 내보내고 키 입력을 넣을 수 있는 서버이므로 다음 보호 장치를 둡니다.

- **루프백 + 사용자 전용 접속 열쇠** — `127.0.0.1` 에만 묶이고 모든 `/api` 요청에 열쇠(`~/.local/state/agent-world/key`, 본인만 읽기 가능)를 요구합니다. 열쇠를 바꾸려면 파일을 지우고 재시작하세요. 열쇠가 붙은 주소는 비밀번호처럼 다뤄 주세요.
- **같은 출처·실존 대상 제한** — 상태를 바꾸는 요청은 같은 출처의 `POST` 만 받으며, 현재 herdr 에 실제로 존재하는 pane·탭·스페이스로만 한정합니다.
- **콘텐츠 보안 정책 (CSP)** — 에이전트가 출력한 글이 스크립트로 실행될 경로를 차단합니다.
- **Tailscale 계정 검증** — tailnet 요청은 열쇠와 함께 같은 개인 Tailscale 계정 발신 여부를 확인합니다(태그 기기·`tailscale funnel` 거절).

## 동작 원리

하네스에 훅을 걸거나 설정을 건드리지 않고, herdr 소켓과 하네스가 로컬에 남긴 로그 파일만 읽습니다(외부 호출은 선택적 Claude Code 사용량 API 조회뿐).

- **herdr 소켓** — `session.snapshot` 으로 pane·에이전트·상태·세션 ID 를 읽고, 조작도 같은 소켓(`agent.prompt`, `pane.send_input`, `workspace.create`, `agent.start` 등)으로 보냅니다.
- **로컬 세션 로그** — 세션 ID 로 파일 끝부분만 tail 하여 모델·effort·활동을 뽑고, 활동 원문은 줄을 펼칠 때만 읽습니다.

| 하네스 | 로컬 로그 경로 | 요금제·사용량 출처 |
| --- | --- | --- |
| **Claude Code** | `~/.claude/projects/*/<session>.jsonl` | 로그인 토큰으로 3분마다 `api.anthropic.com/api/oauth/usage` 조회(읽기 전용, 오류 시 백오프, `AGENT_WORLD_CLAUDE_USAGE_API=0` 로 끔). statusLine 스크립트가 남긴 같은 API 응답(`$XDG_RUNTIME_DIR/claude-statusline/statusline-usage-cache.json`)이 더 새것이면 그것을 쓰고, API 값이 없을 때만 `~/.herdr/statusline-last.json` 의 값을 씁니다. 요금제는 `~/.claude.json`, 컨텍스트 창 크기는 `~/.herdr/statusline-context/`. |
| **Codex** | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<session>.jsonl` | 가장 최근 세션 로그 `token_count` 행의 `rate_limits`. |
| **Antigravity** | `~/.gemini/antigravity-cli/brain/<session>/.system_generated/logs/transcript_full.jsonl` | statusLine 스크립트가 남긴 `/tmp/agy-statusline-<uid>/last-payload.json` (모델별 컨텍스트 창 크기도 함께 참조). |
| **Sakana Code** | `<project>/.sakana/sessions/<session>.jsonl` (`~/.sakana/sessions.db` 로 색인) | 종량제(세션 로그의 `token_usage` 로 컨텍스트 크기 표시). |

그 밖의 하네스는 herdr 제목과 상태만으로 캐릭터가 서며, `server/adapters/` 에 어댑터를 추가하면 로그까지 읽습니다. herdr 가 꺼져 있을 때는 최근 30분 내 갱신된 로그로 세션을 추정합니다.

<details>
<summary><strong>알아 둘 것 (세부 동작 및 예외)</strong></summary>

- **확인 처리는 월드 자체 기록**(`~/.local/state/agent-world/seen.json`, 이름 붙은 세션은 `seen-<소켓 해시>.json`)입니다. 월드는 herdr 초점을 건드리지 않으므로 herdr 사이드바의 완료 표시는 `herdr 에서 열기`를 누르거나 에이전트가 다시 일할 때 풀립니다.
- **붙인 파일**은 `~/.cache/agent-world/images/`(이미지)와 `~/.cache/agent-world/files/`(그 밖의 파일, 원래 이름을 다듬어 남김)에 저장되어 경로가 pane 으로 전달되며, 7일이 지난 파일은 자동 삭제됩니다. Claude Code 는 이미지 경로를 `[Image #N]` 으로 바꾸고, 그 밖의 경로는 지시 끝에 실려 에이전트가 제 도구로 엽니다.
- **`desk-look`(0.81.5+)·`desk-plan` 카드**가 답을 기다리는 동안에는 표식 파일을 읽어 *확인 필요* 상태로 올립니다.
- **Android Chrome 443 포트 PWA 알림 주의**: 같은 tailnet 호스트 443 포트에 다른 PWA 가 설치돼 있으면 알림이 그 앱 이름으로 뜰 수 있습니다. 다른 포트로 옮기고 폰에서 삭제한 뒤 종 단추를 다시 켜면 해결됩니다.
- **herdr TUI 소관**: pane 배치·크기·이동, 복사 모드, 마우스, 플러그인, 원격 머신, 세션 관리.

</details>

## 개발

```text
server/   Bun 서버 — herdr RPC, 로그 tail, SSE 스냅샷 전송
  control.ts  조작 엔드포인트(지시·키 입력·터미널 미러·만들기·닫기)
  models.ts   하네스별 모델 목록, 실행 인자, 세션 전용 모델 전환
  agymodel.ts 떠 있는 Antigravity 세션의 모델 전환, 설정 되돌리기, herdr 재시작 뒤 쓰던 모델 복원
  usage.ts    하네스별 요금제·한도 사용량(로컬 파일 + Claude Code 사용량 API)
  adapters/   하네스별 로그 리더
  text.ts     서버 메시지(한국어·영어)
  key.ts      접속 열쇠, 사용자 전용 상태 파일
  push.ts     화면을 닫아 둔 동안의 알림(Web Push)
web/      three.js 3D 장면과 HUD
  detail.ts   상태 창(에이전트·셸·집), term.ts 터미널 미러, build.ts 생성·닫기 창
  usage.ts    위 막대 사용량 단추와 사용량 창
  world/      섬·집터(environment), 캐릭터(characters), 배우(actor), 배치(layout), 이름표(labels)
  app/        PWA 매니페스트·아이콘·푸시 서비스 워커(sw.js)
  i18n.ts     t() 와 언어 전환, 영어 번역은 locale/en.ts
shared/   서버·화면 공용 스냅샷 타입
scripts/  plugin.ts(herdr 플러그인 수명주기), 버전 관리 스크립트
dev/      mock-herdr.ts, i18n-check.ts, perf/(화면 성능 린트·GPU 프레임 검사)
docs/     GitHub Pages 홈페이지(index.html)와 이미지 에셋(img/)
```

- `bun run probe` — 서버를 띄우지 않고 현재 스냅샷을 표로 출력합니다.
- `bun run url` — 이 herdr 세션에 떠 있는 서버의 열쇠 포함 주소를 출력합니다.
- `bun run i18n` — 화면 문장마다 영어 번역(`web/locale/en.ts`)이 있는지 검사합니다.
- `bun run perf:lint` · `bun run perf` — 화면 성능 정적 린트와 GPU 헤드리스 크롬 프레임 검사(`--compare` 로 앞 판 비교). `web/` 변경 시 통과 필수.

조작 기능을 안전하게 시험할 때는 쓰던 세션 대신 격리된 테스트 세션을 씁니다:

```sh
env -u HERDR_SOCKET_PATH -u HERDR_CLIENT_SOCKET_PATH -u HERDR_SESSION -u HERDR_ENV herdr --session aw-test server &
HERDR_SOCKET_PATH=~/.config/herdr/sessions/aw-test/herdr.sock AGENT_WORLD_PORT=4782 bun start
herdr session stop aw-test && herdr session delete aw-test
```

가상 사용량 시험 시 `AGENT_WORLD_CLAUDE_LIMITS`, `AGENT_WORLD_CLAUDE_USAGE`, `AGENT_WORLD_AGY_PAYLOAD` 를 지정하고 `CLAUDE_CONFIG_DIR`·`CODEX_HOME`·`AGY_HOME` 을 빈 폴더로 돌리면 실제 사용량을 읽지 않습니다.

## 고지 및 라이선스

Codex·pi·opencode·oh-my-pi·Grok·Muse 의 브랜드 마크와 타일 색은 Collie(MIT)의 아이콘 데이터에서 가져왔습니다. Clawd 와 Antigravity 아치(3D 캐릭터와 목록 애니메이션 로고)는 이 저장소에서 직접 그린 것입니다. 자세한 내용은 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)에 있습니다.

[MIT](LICENSE) 라이선스를 따릅니다.
