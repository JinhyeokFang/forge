# Forge

내 Mac 에서 도는 **Claude Code 세션을 한 화면에서 보고, 지시하고, 팀처럼 부리는** 개인용 데스크톱 앱입니다.
Claude 데스크톱 앱을 켜 두지 않아도, 따로 설치한 `claude` CLI 의 백그라운드 세션으로 동작합니다.


## 할 수 있는 일

- **세션 관제** — 최근 7일의 세션을 상태별(입력 필요·작업 중·대기·종료됨)로 모아 보고, 답을 기다리는 세션을 먼저 보여 줍니다. 메뉴 막대와 알림으로도 알려 줘요.
- **지시 보내기** — 세션을 골라 바로 메시지를 보내고, 새 작업을 시작하거나 멈추고, 터미널로 붙을 수 있습니다.
- **대화 타임라인** — 사용자 지시, 응답, 도구 호출을 시간순으로 보여 주고 이전 메시지를 고쳐 다시 보낼 수 있어요.
- **팀** — 팀과 역할(팀장·개발자·디자이너 …)을 만들고 세션을 맡깁니다. 팀장 세션은 `forge-team` 명령으로 팀원 세션을 띄우고 살핍니다.
- **이미지·동영상** — 붙여넣기나 끌어다 놓기로 첨부하고, 대화 속 이미지를 그대로 봅니다.
- **토큰 사용량** — 오늘·최근 7일·날짜별·모델별·세션별 토큰 사용량을 보여 줍니다(금액은 표시하지 않음).
- **남은 사용량** — 요금제의 5시간·주간 한도가 얼마나 남았는지와 초기화 시각을 5분마다 갱신해 보여 줍니다.


## 설치

필요한 것

- macOS (Apple Silicon)
- Node.js 20 이상
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI — `~/.local/bin/claude` 또는 Homebrew 경로에 설치되어 있고 로그인된 상태

```bash
git clone https://github.com/JinhyeokFang/forge.git
cd forge
npm install
npm run install:app   # 검사 → 패키징 → /Applications 에 설치하고 실행
```

개발 중에는 패키징 없이 바로 띄울 수 있습니다.

```bash
npm start        # electron . 으로 실행
npm run check    # 문법 검사와 selftest
npm run deploy   # 설치된 앱에 화면 코드만 핫 리로드로 반영
```

앱 데이터(팀, 첨부 파일, 팀 명령)는 홈 폴더의 앱 전용 폴더에 저장되고, 세션 기록은 Claude Code 의 `~/.claude/projects` 를 읽기만 합니다.

## 구조

| 파일 | 하는 일 |
| --- | --- |
| `main.js` | Electron 메인 프로세스: 창, 메뉴 막대, 알림, 주기적 갱신, IPC |
| `sessions.js` | `~/.claude/projects` 의 대화 기록을 읽어 세션 목록·상태·타임라인을 만듦 |
| `runner.js` | `claude` CLI 로 백그라운드 세션을 띄우고 지시를 보내고 멈춤 |
| `teams.js`, `cli.js` | 팀·역할 저장과 팀장용 `forge-team` 명령 |
| `usage.js` | 대화 기록의 usage 로 토큰 사용량 계산 |
| `limits.js` | `claude` CLI 에 요금제 한도(5시간·주간)를 물어 남은 사용량 계산 |
| `renderer/` | 화면(HTML·CSS·JS) |

## 라이선스

개인 프로젝트입니다. 별도 라이선스를 정하기 전까지 모든 권리는 저작자에게 있습니다.
