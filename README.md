# pi-session-search

Pi에서 사용하는 프로젝트별 로컬 세션 검색 도구입니다.

## 설치

macOS에서 Pi를 공용 로컬 MCP 서버에 연결하려면 저장소에서 아래 명령을 실행합니다.

```sh
npm ci && npm run build
node dist/cli.js setup
```

`setup`은 설치된 Pi에 확장을 연결하고, 공용 MCP 서버를 사용자 LaunchAgent로 시작합니다. 서버는 로그인할 때 자동으로 시작되며, Pi 확장은 저장된 URL을 읽습니다. `setup --dry-run`은 설정할 경로를 보여주고, `setup --port 7340`은 공용 서버 포트를 바꿉니다. 같은 설치에서 `setup`을 다시 실행하면 설정을 갱신합니다. [macOS LaunchAgent](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/DesigningDaemons.html)

기존 `session-search` 설치를 업데이트하려면 [이름 변경 안내](#session-search에서-이름-변경)를 먼저 확인하세요. 이전 `session-search` 1.x 이하에서 올릴 때는 [기존 DB도 변환](#기존-설치에서-넘어오기)해야 합니다.

### 수동 설치

Pi에서는 `pi install git:github.com/dudong2/pi-session-search`로 설치합니다. 로컬 체크아웃을 바로 사용하려면 `pi -e /absolute/path/to/pi-session-search/pi-session-search.ts`로 로드합니다.

CLI를 사용하려면 저장소에서 `npm ci`와 `npm run build`를 실행한 뒤 `node dist/cli.js`를 사용합니다.

## 사용

```sh
pi-session-search project add my-project --path /absolute/path/to/app
pi-session-search project add my-project --path /absolute/path/to/tools
pi-session-search project list
pi-session-search ingest --pi /absolute/path/to/session.jsonl
cd /absolute/path/to/app
printf '%s\n' '{"mode":"search","text":"세션 검색"}' | pi-session-search query
```

새 폴더를 등록할 때는 프로젝트를 선택합니다. Pi 확장과 CLI는 폴더 이름을 바탕으로 `scope`를 자동으로 만들고, `.pi-session-search.json`에 `{"project":"my-project","scope":"app"}`처럼 저장합니다. 두 키는 각각 1~64자의 소문자 ASCII·숫자·내부 하이픈으로 구성합니다. 직접 scope를 지정하려면 `project add PROJECT SCOPE [PATH]`를 사용합니다.

Pi 확장과 CLI는 현재 폴더의 `.pi-session-search.json`을 읽어 같은 인덱스를 사용합니다. 중첩 저장소에서는 그 저장소의 마커를 사용합니다. 폴더를 옮기거나 여러 체크아웃에서 같은 scope를 쓰려면 동일한 마커를 가져가세요.

Pi 확장은 종료된 턴을 해당 scope에 인덱싱합니다. 미등록 위치와 `--no-session`은 자동 저장하지 않습니다. 모델은 `session_query`로 필요한 과거 대화를 찾습니다. 기본 검색은 현재 프로젝트 전체이며, 다른 프로젝트는 CLI의 `query --project KEY` 또는 `/pi-session-search-projects KEY ...`로 명시적으로 추가합니다. 슬래시 명령을 인자 없이 다시 실행하면 추가 프로젝트를 해제합니다. 결과의 `ref`에는 출처 `project`와 `scope`가 포함됩니다.

### 도구 실행 타임라인

신규 Pi 세션에서는 공개 대화와 별도로 도구 호출과 결과를 저장합니다. `search`는 이전과 같이 대화만 검색합니다. 검색 결과의 `ref`로 `{"mode":"around","ref":…,"before":2,"after":2,"includeTools":true}`를 요청하면 `timeline`에 같은 갈래의 호출과 결과가 원래 순서로 나옵니다. `before`·`after`는 계속 대화 메시지만 셉니다. 타임라인이 없는 세션은 `timeline: null`을 반환하며, 갈래가 갈리면 임의로 선택하지 않습니다.

호출에는 이름·ID·시각과 안전한 필드(예: `read`의 프로젝트 상대 경로)만 남깁니다. 같은 메시지 안의 호출 위치는 그 공개 텍스트 기준 `textOffset`(UTF-16)입니다. 호출의 `outcome`은 이 조회에 대응 결과가 있으면 `success` 또는 `error`, 없으면 `not-shown`입니다.

턴이 끝나면 Pi 로그에 기록된 저장 가능한 텍스트 결과를 짧은 결과와 오류까지 포함해 마스킹하고, 건당 1 MiB까지 `tool_outputs`에 저장합니다. 타임라인에는 `outputRef`만 연결하며, 같은 결과 엔트리를 다시 읽어도 본문을 중복 저장하지 않습니다. `around`는 4 KiB 및 60줄 이하의 결과는 응답 예산이 허용하면 바로 보여주고, 더 긴 결과는 미리보기를 보여줍니다. 표시를 줄여도 `outputRef`로 전체 저장 본문을 읽을 수 있습니다. 이미 잘린 결과에 검증 가능한 본문 참조가 없거나 크기 한도를 넘으면 전체 본문을 되살릴 수 없습니다. 원본 인자, 내부 추론, 이미지·바이너리, `session_query` 자체의 응답, 알려진 민감 경로의 본문은 저장 대상에서 제외합니다.

기존 세션은 자동으로 백필하지 않습니다. 필요한 Pi 원본 하나만 `pi-session-search ingest --pi SESSION.jsonl --include-tools`로 가져올 수 있습니다. 이전에 캡처한 큰 출력은 호출 연결이 검증되는 경우에만 타임라인에서 참조하며, 기존 `outputRef` 자체는 `output`에서 계속 조회할 수 있습니다. 공용 MCP를 사용한다면 서버를 먼저 업데이트하고 Pi 확장을 다시 로드하세요.

### 실시간 큰 출력 축약

24 KiB 또는 300줄 기준은 Pi가 실시간 결과를 참조로 바꾸는 데만 쓰며, 위 타임라인의 본문 보관 여부와는 별개입니다. 등록된 Pi 세션에서 `session_query`를 사용할 수 있으면, 이 기준을 넘는 성공한 텍스트 결과를 SQLite에 저장한 뒤 다음 모델 요청에는 짧은 발췌와 조회용 참조를 넣습니다. 명령 출력은 Pi가 제공한 전체 텍스트를 우선 사용합니다. 결과 하나가 1 MiB를 넘거나 저장할 수 없으면 기존 응답을 전달합니다. 실패 응답, 중첩 도구 호출, 이미지, 형식을 보존해야 하는 구조화된 응답에는 기존 결과를 사용합니다.

`session_query`의 `search`는 대화 메시지를 검색합니다. 과거 명령의 결과나 정확한 오류 문구가 필요하면 `{"mode":"output","text":"PASS"}`처럼 `output`을 사용합니다. `output`은 같은 SQLite의 `tool_outputs`에서 도구 이름이나 저장된 결과 본문에 검색어가 포함된 항목을 찾습니다. 발췌, 검색 결과 또는 compaction 요약에 `outputRef`가 있으면 그 참조로 바로 읽고, 필요한 경우 반환된 `nextOffset`을 `offset`으로 보냅니다. 출력에는 일반적인 비밀값 형식을 마스킹합니다. 저장한 출력은 만료 기간이나 scope당 용량 한도 없이 보존하며, 자동으로 삭제하지 않습니다.

## 공용 로컬 MCP 서버

Pi와 CLI의 조회·저장을 한 서버에서 처리하려면 서버를 시작합니다.

```sh
pi-session-search mcp --http 7339
export PI_SESSION_SEARCH_MCP_URL=http://127.0.0.1:7339/mcp
```

서버는 루프백 주소에서 실행되며, 서버의 `PI_SESSION_SEARCH_STATE_DIR` 아래에 기록을 저장합니다. `setup`으로 설치하면 Pi 확장과 CLI가 같은 상태 디렉터리의 `mcp.json`을 읽습니다. 수동으로 URL을 지정하려면 `PI_SESSION_SEARCH_MCP_URL`을 전달하세요. Pi 확장은 로컬 마커와 로그를 읽어 프로젝트·scope 키, 공개 메시지, 도구 타임라인과 새로 보관할 마스킹된 본문을 전송합니다. 공용 서버 설정이 없으면 로컬 인덱스를 직접 사용합니다.

stdio 클라이언트는 프로젝트 폴더에서 `pi-session-search mcp`를 실행해 해당 프로젝트를 조회할 수 있습니다. MCP 엔드포인트를 직접 연결할 수도 있습니다. `session_query`에는 마커의 `project`를 전달하고, `session_ingest`에는 `selection`의 `project`·`scope`와 경로를 뺀 `snapshot`을 전달합니다.

## 스냅샷 입력

공개 메시지를 포함한 v2 스냅샷을 UTF-8 JSON으로 `pi-session-search ingest`의 표준 입력에 전달할 수 있습니다. 세션 ID는 같은 scope에서 고유하고 안정적이어야 합니다. 부모 발언이 빠졌다면 같은 갈래의 가장 가까운 공개 조상을 연결하고, 부모는 자식보다 먼저 보냅니다.

```json
{
  "version": 2,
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

`ingest`는 전체 세션 스냅샷을 받습니다. Pi는 타임라인이 있는 세션에 대해 기존 `messages`와 별도의 `toolTimeline`을 담은 v3 스냅샷을 사용합니다. v2 입력은 계속 사용할 수 있고 도구 타임라인을 덮어쓰지 않습니다. 동일한 스냅샷은 재저장하지 않고, 수정 스냅샷은 추가·변경·삭제된 발언만 인덱스에 반영합니다. 원본 파일 삭제를 자동으로 감시하지는 않습니다. 특정 세션의 대화를 인덱스에서 비우려면 같은 scope·세션 ID로 `messages: []`를 전달합니다. 도구 타임라인도 비우려면 v3에서 `toolTimeline: {"entries":[],"truncated":false}`를 함께 전달합니다. `query`는 실행 위치에서 프로젝트를 선택합니다. 검색 결과의 `ref`를 그대로 `{"mode":"around","ref":…,"before":2,"after":2}`에 전달하면 같은 갈래를 읽습니다. 분기점에서는 갈래를 임의 선택하지 않습니다.

상태 기본 위치는 `$XDG_STATE_HOME/pi-session-search` 또는 `~/.local/state/pi-session-search`이며 `PI_SESSION_SEARCH_STATE_DIR`로 바꿀 수 있습니다. scope별 SQLite 파일은 `projects/<project>/scopes/<scope>/sessions.sqlite`에 로컬 사용자 전용으로 저장됩니다. 머신을 옮길 때는 마커를 가져가고, 쓰기가 없는 상태에서 같은 상태 디렉터리 구조로 scope DB를 복사하세요. 원본 로그를 새로 인덱싱할 때 옛 절대 경로가 남아 있으면 `ingest --scope PROJECT/SCOPE --pi SESSION.jsonl`로 등록된 대상을 직접 지정할 수 있습니다. CLI를 같은 사용자 권한으로 실행할 수 있는 프로그램에 대한 OS 수준 샌드박스는 아닙니다. 원본 로그는 수정하지 않습니다. 공개 텍스트는 비밀값의 일반적인 형식을 마스킹하지만 모든 비밀을 탐지하는 보장은 없습니다. 검색용 `messages`에서는 내부 추론, 시스템·확장 메시지, 도구 인자·출력을 제외합니다.

## session-search에서 이름 변경

- 기존 `.session-search.json`은 계속 읽습니다. 새 이름으로 옮길 때는 파일명만 `.pi-session-search.json`으로 바꾸고 `project`·`scope` 값은 그대로 두세요. 두 파일이 있으면 새 이름을 우선합니다.
- 기존 상태 디렉터리는 새 기본 위치가 없을 때 계속 사용합니다. `SESSION_SEARCH_STATE_DIR`와 `SESSION_SEARCH_MCP_URL`도 새 환경 변수가 없으면 적용됩니다. 상태 디렉터리 이름도 바꾸려면 모든 Pi 세션과 MCP 서버를 중지하고 전체 디렉터리를 백업한 뒤, 새 위치가 없는지 확인하고 옮기세요. 별도로 지정한 환경 변수도 새 경로에 맞추세요.
- macOS에서 이전 `setup`을 사용했다면 실행 중인 옛 서비스는 `launchctl bootout "gui/$(id -u)/com.github.dudong2.session-search"`로 중지하세요. 다음 로그인 때 다시 시작되지 않도록 `~/Library/LaunchAgents/com.github.dudong2.session-search.plist`는 백업 위치로 옮긴 뒤 새 `setup`을 실행하세요. 새 `setup`은 Pi의 기존 패키지 항목을 교체합니다. 수동 설치의 경우 기존 패키지 항목을 `pi remove`로 제거한 뒤 새 경로로 설치하세요. 이미 열린 Pi에는 재시작 후 적용됩니다.
- 모델 도구와 MCP 도구 이름(`session_query` 등)은 그대로입니다.

## 기존 설치에서 넘어오기

`harness` 열이 있는 이전 `session-search` scope DB는 사용하기 전에 변환해야 합니다. 이전에 인덱싱한 Pi·OMP·Codex 대화와 도구 출력은 보존하고, 출처 필드만 제거합니다. OMP 확장과 원본 로그 가져오기는 더 이상 지원하지 않습니다.

1. `pi-session-search migrate`로 변환할 scope를 확인합니다. 같은 scope 안에 세션 ID가 중복되면 어떤 DB도 바꾸지 않고 중단합니다.
2. 이전 Pi·OMP 확장과 MCP 서버를 중지하고, 서버가 쓰던 `PI_SESSION_SEARCH_STATE_DIR` 전체를 백업합니다.
3. 같은 상태 디렉터리에 `pi-session-search migrate --apply`를 실행한 뒤 새 Pi 확장과 MCP 서버를 시작합니다. 되돌리려면 백업과 구버전 설치를 함께 복원합니다.

기존 `outputRef`는 그대로 쓸 수 있습니다. `harness`가 들어 있는 옛 `around` 참조는 검색을 다시 실행해 새 참조를 받으세요. 기존 프로젝트 마커와 scope 카탈로그는 변경하지 않습니다.

이전 프로젝트 단위 등록은 `project import-registered`로 먼저 미리 봅니다. 프로젝트 이름과 루트 이름으로 키를 제안하고, 중복·미확인 항목은 건너뜁니다. 검토한 뒤에만 `--apply`를 붙이세요. `projectId`를 사용하는 옛 형식의 `.session-search.json`이 있으면 백업해 다른 이름으로 옮긴 뒤 등록하세요.

옛 Pi Memory 카탈로그는 `project import-legacy /path/to/scope-catalog.json`으로 미리 봅니다. `--apply`는 새 프로젝트 연결과 마커를 검증한 뒤에 해당 `.pi-memory-scope.json`을 제거합니다.

기존 프로젝트 단위 DB는 그대로 남깁니다. Pi 로그는 세션 디렉터리 전체를 대상으로 이관할 수 있습니다.

```sh
pi-session-search ingest --pi-dir "$HOME/.pi/agent/sessions"
pi-session-search ingest --pi-dir "$HOME/.pi/agent/sessions" --map mappings.json --apply
```

개별 로그는 `ingest --pi SESSION.jsonl`로 가져올 수 있습니다. 압축 로그는 먼저 별도 폴더에 해제해야 합니다.

미리보기의 `unmapped`에는 소속을 정해야 할 로그가 원래 `cwd`별로 표시됩니다. `mappings.json`은 `[{"cwd":"/old/checkout","project":"my-project","scope":"old-checkout"}]` 형태입니다. 원래 폴더의 마커가 우선이고, 마커가 없는 경로에서 여러 매핑이 일치하면 가장 구체적인 경로를 사용합니다. `pendingRegistration`에 표시된 기존 연결은 `project import-registered --apply`로 먼저 등록합니다.

`--apply`는 매핑과 세션 파일 검증을 통과한 뒤에만 인덱스에 쓰기 시작합니다. 같은 원본은 다시 실행해도 중복 저장하지 않습니다. 이미 인덱싱된 발언을 덮거나 지우게 되는 원본, 읽는 중 바뀐 파일, 쓰기 실패는 결과에 표시합니다. 원본 로그·예전 DB·카탈로그는 변경하지 않습니다.
