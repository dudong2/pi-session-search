# session-search

프로젝트별 로컬 세션 검색 도구입니다. Pi, OMP, Codex가 같은 로컬 인덱스를 사용합니다.

## 설치

Pi에서는 `pi install git:github.com/dudong2/session-search`로 설치합니다. 로컬 체크아웃을 바로 사용하려면 `pi -e /absolute/path/to/session-search/index.ts`로 로드합니다.

OMP에서는 태그를 체크아웃한 뒤 `omp -e /absolute/path/to/session-search/omp.ts`로 로드합니다. 기본으로 로드하려면 `~/.omp/agent/extensions/`에 해당 파일의 심볼릭 링크를 둡니다. CLI를 사용하려면 저장소에서 `npm ci`와 `npm run build`를 실행한 뒤 `node dist/cli.js`를 사용합니다. OMP 19.6.1에서 확인했습니다.

## 사용

```sh
session-search project add my-project app /absolute/path/to/app
session-search project add my-project tools /absolute/path/to/tools
session-search project list
session-search ingest --omp /absolute/path/to/session.jsonl
cd /absolute/path/to/app
printf '%s\n' '{"mode":"search","text":"세션 검색"}' | session-search query
```

각 루트의 `.session-search.json`은 `{"project":"my-project","scope":"app"}`처럼 저장합니다. 두 키는 각각 1~64자의 소문자 ASCII·숫자·내부 하이픈으로 구성합니다. Pi와 OMP는 대화형으로 실행할 때 미등록 루트에서 새 프로젝트·scope를 선택하거나 기존 마커의 연결을 확인합니다. 마커를 복사하는 것만으로 연결되지는 않습니다. CLI에서 기존 마커를 승인하려면 `project restore [PATH]`를 사용합니다.

Pi와 OMP는 종료된 턴을 해당 scope에 인덱싱합니다. 미등록 위치와 `--no-session`은 자동 저장하지 않고, OMP 하위 에이전트의 독립 로그도 자동 인덱싱하지 않습니다. Pi와 OMP 모델은 `session_query`로 필요한 과거 대화를 찾아봅니다. 기본 검색은 현재 프로젝트 전체이며, 다른 프로젝트는 CLI의 `query --project KEY` 또는 `/session-search-projects KEY ...`로 명시적으로 추가합니다. 슬래시 명령을 인자 없이 다시 실행하면 추가 프로젝트를 해제합니다. 결과의 `ref`에는 출처 `project`와 `scope`가 포함됩니다.

## Codex 연결

CLI를 빌드한 뒤, Codex에서 사용할 `node`와 `dist/cli.js`의 절대 경로로 검색 도구를 등록합니다.

```sh
codex mcp add session_search -- /absolute/path/to/node /absolute/path/to/session-search/dist/cli.js mcp
```

턴 종료 시 자동으로 인덱싱하려면 `$CODEX_HOME/hooks.json`(기본 `~/.codex/hooks.json`)에 아래 `Stop` 항목을 추가합니다. 기존 훅은 유지하고, Codex를 다시 열어 `/hooks`에서 새 훅을 검토하고 승인하세요.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "'/absolute/path/to/node' '/absolute/path/to/session-search/dist/cli.js' codex-stop"
          }
        ]
      }
    ]
  }
}
```

Codex 모델은 등록된 현재 프로젝트에서 `session_query`로 Pi, OMP, Codex 기록을 검색합니다. 미등록 위치나 `--ephemeral` 실행은 자동으로 인덱싱하지 않습니다. 기본 경로가 아닌 인덱스를 쓰는 경우 MCP 등록에 `--env SESSION_SEARCH_STATE_DIR=/absolute/path/to/state`를 추가하고, `Stop` 훅에도 같은 환경 변수를 전달하세요. Codex CLI 0.178.0에서 확인했습니다.

## 스냅샷 입력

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

상태 기본 위치는 `$XDG_STATE_HOME/session-search` 또는 `~/.local/state/session-search`이며 `SESSION_SEARCH_STATE_DIR`로 바꿀 수 있습니다. scope별 SQLite 파일은 `projects/<project>/scopes/<scope>/sessions.sqlite`에 로컬 사용자 전용으로 저장됩니다. 머신을 옮길 때는 마커를 가져가 새 루트에서 연결하고, 쓰기가 없는 상태에서 같은 경로로 scope DB를 복사하세요. 원본 로그를 새로 인덱싱할 때 옛 절대 경로가 남아 있으면 `ingest --scope PROJECT/SCOPE --omp SESSION.jsonl`로 등록된 대상을 직접 지정할 수 있습니다. CLI를 같은 사용자 권한으로 실행할 수 있는 프로그램에 대한 OS 수준 샌드박스는 아닙니다. 원본 로그는 수정하지 않습니다. 공개 텍스트는 비밀값의 일반적인 형식을 마스킹하지만 모든 비밀을 탐지하는 보장은 없습니다. 내부 추론, 시스템·확장 메시지, 도구 인자·출력은 어댑터에서 제외합니다.

## 기존 설치에서 넘어오기

기존 `session-search` 프로젝트 등록은 `project import-registered`로 먼저 미리 봅니다. 프로젝트 이름과 루트 이름으로 키를 제안하고, 중복·미확인 항목은 건너뜁니다. 검토한 뒤에만 `--apply`를 붙이세요. 이전 형식의 `.session-search.json`이 있으면 백업해 다른 이름으로 옮긴 뒤 등록하세요.

옛 Pi Memory 카탈로그는 `project import-legacy /path/to/scope-catalog.json`으로 미리 봅니다. `--apply`는 새 프로젝트 연결과 마커를 검증한 뒤에 해당 `.pi-memory-scope.json`을 제거합니다.

기존 프로젝트 단위 DB는 그대로 남깁니다. Pi, OMP, Codex 로그는 파일을 하나씩 고르지 않고 세션 디렉터리 전체를 대상으로 이관할 수 있습니다.

```sh
session-search ingest --pi-dir "$HOME/.pi/agent/sessions"
session-search ingest --pi-dir "$HOME/.pi/agent/sessions" --map mappings.json --apply
session-search ingest --omp-dir "$HOME/.omp/agent/sessions"
session-search ingest --omp-dir "$HOME/.omp/agent/sessions" --map mappings.json --apply
session-search ingest --codex-dir "${CODEX_HOME:-$HOME/.codex}/sessions"
session-search ingest --codex-dir "${CODEX_HOME:-$HOME/.codex}/sessions" --map mappings.json --apply
```

OMP 일괄 가져오기는 기본 저장소의 메인 `.jsonl`만 읽고, 세션 아티팩트 아래 하위 에이전트·도구 저널은 제외합니다. Codex는 하위 에이전트와 부모 기록을 복사한 포크를 제외하며, 도중에 작업 디렉터리가 바뀐 로그는 가져오지 않습니다. 개별 로그는 `ingest --pi SESSION.jsonl`, `ingest --omp SESSION.jsonl`, `ingest --codex ROLLOUT.jsonl`로 가져올 수 있습니다. 압축 로그는 먼저 별도 폴더에 해제해야 합니다.

미리보기의 `unmapped`에는 소속을 정해야 할 로그가 원래 `cwd`별로 표시됩니다. `mappings.json`은 `[{"cwd":"/old/checkout","project":"my-project","scope":"old-checkout"}]` 형태입니다. 등록된 연결이 우선이고, 미등록 경로에서 여러 매핑이 일치하면 가장 구체적인 경로를 사용합니다. `pendingRegistration`에 표시된 기존 연결은 `project import-registered --apply`로 먼저 등록합니다.

`--apply`는 매핑과 세션 파일 검증을 통과한 뒤에만 인덱스에 쓰기 시작합니다. 같은 원본은 다시 실행해도 중복 저장하지 않습니다. 이미 인덱싱된 발언을 덮거나 지우게 되는 원본, 읽는 중 바뀐 파일, 쓰기 실패는 결과에 표시합니다. 선택한 하네스의 세션 형식만 가져오며, 원본 로그·예전 DB·카탈로그는 변경하지 않습니다.
