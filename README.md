# session-search

프로젝트별 로컬 세션 검색 도구입니다. 하나의 npm 패키지에 하네스 독립 CLI와 Pi 어댑터가 들어 있습니다. Pi가 아닌 하네스도 Pi SDK를 설치하지 않고 CLI를 호출할 수 있습니다. OMP, Claude Code, Codex 전용 어댑터는 포함되어 있지 않습니다.

## 설치

Pi에서는 `pi install git:github.com/dudong2/session-search`로 연결합니다. CLI를 소스에서 쓰려면 저장소를 클론한 뒤 `npm ci`와 `npm run build`를 실행하고 `node dist/cli.js`를 사용합니다.

## 사용

```sh
session-search project add my-project /absolute/path/to/project
session-search project list
session-search project link <project-id> /absolute/path/to/another-worktree
session-search ingest --pi /absolute/path/to/session.jsonl
cd /absolute/path/to/project
printf '%s\n' '{"mode":"search","text":"세션 검색"}' | session-search query
```

Pi 어댑터는 등록된 프로젝트의 저장된 세션을 턴 종료 시 인덱싱하고, 과거 맥락이 필요할 때만 `session_query`로 조회합니다. 미등록 작업 위치와 `--no-session`은 자동 저장하지 않습니다. 과거 로그는 `ingest --pi`로 가져옵니다. 소스 체크아웃에서 CLI를 쓸 때는 `npm run build` 후 `node dist/cli.js`를 실행합니다.

## 다른 하네스

어댑터는 공개 메시지만 추출해 UTF-8 JSON을 `session-search ingest`의 표준 입력으로 전달합니다. 부모 발언이 빠졌다면 같은 갈래의 가장 가까운 공개 조상을 연결합니다. ID는 하네스마다 안정적이어야 하며, 부모는 자식보다 먼저 와야 합니다.

```json
{
  "version": 1,
  "harness": "my-harness",
  "sessionId": "run-123",
  "cwd": "/absolute/path/to/project",
  "messages": [
    {
      "id": "user-1",
      "parentId": null,
      "role": "user",
      "at": "2026-12-10T12:00:00.000Z",
      "text": "설치 버전을 고정하지 않기로 했어."
    }
  ]
}
```

`ingest`는 전체 세션 스냅샷을 받습니다. 동일한 스냅샷은 재저장하지 않고, 수정 스냅샷은 추가·변경·삭제된 발언만 인덱스에 반영합니다. 원본 파일 삭제를 자동으로 감시하지는 않습니다. 특정 세션을 인덱스에서 비우려면 같은 하네스·세션 ID로 `messages: []`를 전달합니다. `query`는 실행 위치에서 프로젝트를 선택합니다. 검색 결과의 `ref`를 그대로 `{"mode":"around","ref":…,"before":2,"after":2}`에 전달하면 같은 갈래를 읽습니다. 분기점에서는 갈래를 임의 선택하지 않습니다.

상태 기본 위치는 `$XDG_STATE_HOME/session-search` 또는 `~/.local/state/session-search`이며 `SESSION_SEARCH_STATE_DIR`로 바꿀 수 있습니다. 등록한 작업 루트만 사용하며, 프로젝트별 SQLite 파일은 로컬 사용자 전용입니다. CLI를 같은 사용자 권한으로 실행할 수 있는 프로그램에 대한 OS 수준 샌드박스는 아닙니다. 원본 로그는 수정하지 않습니다. 공개 텍스트는 비밀값의 일반적인 형식을 마스킹하지만 모든 비밀을 탐지하는 보장은 없습니다. 내부 추론, 시스템·확장 메시지, 도구 인자·출력은 어댑터에서 제외합니다.

## 기존 설치에서 넘어오기

`session-search project import-legacy /path/to/scope-catalog.json`으로 먼저 매핑을 확인합니다. 기존에 같은 Project에 속한 Scope들은 이제 함께 검색됩니다. 매핑을 확인한 뒤에만 `--apply`를 붙이세요. `.session-search.json`과 로컬 프로젝트 연결을 검증한 뒤 해당 `.pi-memory-scope.json`만 제거합니다. 누락·불일치 마커는 등록하거나 제거하지 않습니다. 이후 검색할 Pi 원본 로그만 따로 가져옵니다. 예전 카탈로그·서버·기억 데이터는 변경하지 않습니다. 자동 주입이나 외부 메모리 폴백은 없습니다.
