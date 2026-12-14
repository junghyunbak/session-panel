# session-panel

Claude Code 오른쪽 패널에 세션 모델 · effort · 컨텍스트, 사용 한도, 저장소 · 브랜치 · PR, 서브에이전트, MCP 서버 연결 상태를 보여 준다.

## 설치

```
/plugin marketplace add junghyunbak/session-panel
/plugin install session-panel@session-panel
```

설치 후 `/session-panel` 로 패널을 연다. 패널 맨 위에는 세션 정보(모델 · effort · 컨텍스트 · 폴더)가 항상 보이고, 그 아래 탭으로 사용 한도 · agent · git · CLAUDE.md 미리보기 · MCP 서버 연결 상태 · 설치한 스킬을 오간다. CLAUDE.md 탭은 전역과 로컬을 바꿔 가며 `@` 로 불러오는 파일까지 펼쳐 보여 준다.

## 업데이트

```
/plugin marketplace update session-panel
/plugin update session-panel@session-panel
/reload-plugins
```

`/reload-plugins` 로 반영되지 않으면 Claude Code 를 다시 시작한다.

## 삭제

```
/plugin uninstall session-panel@session-panel
/plugin marketplace remove session-panel
```
