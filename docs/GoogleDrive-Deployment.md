# Google Drive 배포와 Gmail 완료 알림 설정

AutomationMonitor는 Windows에서 엔진 빌드를 압축하고 rclone으로 Google Drive에 업로드합니다. 업로드가 성공하면 인증한 Gmail 계정에서 수신자 한 명에게 완료 메일을 보냅니다. 메일에는 빌드 번호, 파일명, 한국 시간 기준 완료 시각이 들어갑니다. 파일을 첨부하거나 Drive 공유 권한을 변경하지 않습니다.

| 상황 | 시작할 곳 |
|---|---|
| 처음 설정하는 서버 | 1단계부터 진행 |
| 같은 PC에서 UE 저장소만 추가 | 4단계에서 대상 폴더와 수신 주소를 다시 지정 |
| 이미 성공한 빌드를 지금 배포 | 5단계의 수동 배포 |
| 인증 오류 또는 메일 누락 | 6단계에서 업로드와 발송 결과를 각각 확인한 후 7단계 참고 |

## 1. 서버 계정과 도구 확인

모니터 서버를 실행할 **같은 Windows 사용자**로 PowerShell을 엽니다. 아래 명령에서 저장소 경로는 실제 클론 위치에 맞춥니다. 이후 명령의 작업 폴더는 `AutomationMonitor`입니다.

```powershell
Set-Location 'F:\MazelineGit\UE-AutomationTool\AutomationMonitor'
whoami
node --version
npm.cmd --version
rclone version
```

- Node.js 22.19.0 이상과 7-Zip, rclone이 필요합니다. 서버 시작 시 설치를 시도하지만 권한이 부족하면 아래에서 누락된 항목만 설치하고 PowerShell을 다시 엽니다.
- 첫 실행은 `.\Start-Prod.cmd`, 업데이트 후에는 실행 중인 빌드나 배포가 끝난 뒤 `.\Restart-Server.cmd`를 사용합니다. [서버 PC의 모니터](http://127.0.0.1:4174/)에서 배포할 UE 저장소를 선택합니다. 포트를 바꿨다면 `UE6_MONITOR_PORT` 값을 사용합니다.
- 수신자 설정은 서버 PC의 로컬 화면에서만 가능합니다. 초기 점검 중 의도치 않은 발송을 피하려면 **Deploy → Distribution Targets → 빌드 성공 시 자동 배포** 상태를 먼저 확인합니다.

```powershell
winget install --id 7zip.7zip --exact
winget install --id Rclone.Rclone --exact
```

## 2. Google Cloud 프로젝트와 OAuth 앱 준비

기존 Mazeline 운영 환경에서는 [Mazeline Drive Deploy 프로젝트](https://console.cloud.google.com/welcome?project=mazeline-drive-deploy)를 선택합니다. 프로젝트가 목록에 없으면 관리자로부터 해당 프로젝트 접근 권한 또는 승인된 데스크톱 클라이언트 JSON을 받습니다.

**Gmail 설정 도구는 JSON의 `installed.project_id`가 `mazeline-drive-deploy`인지 확인합니다.** 표시 이름만 같은 새 프로젝트로는 이 검사를 통과할 수 없습니다. 다른 프로젝트에서 독립 운영할 때는 [설정 도구](../AutomationMonitor/server/setup-gmail.js)의 프로젝트 검사를 해당 환경에 맞춰 검토해야 합니다.

### API 사용 설정

콘솔 상단의 프로젝트 선택기가 OAuth 클라이언트를 만든 프로젝트를 가리키는지 확인합니다. 두 API는 각각 활성화해야 합니다.

| 기능 | 콘솔에서 열기 | 필요한 상태 |
|---|---|---|
| rclone 업로드 | [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com?project=mazeline-drive-deploy) | **사용 설정**을 누른 후 관리 화면에서 **사용 설정됨** 확인 |
| 완료 메일 | [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=mazeline-drive-deploy) | 메일을 사용할 때 **사용 설정됨** 확인 |

### 데스크톱 클라이언트가 아직 없는 경우

1. [Google 인증 플랫폼](https://console.cloud.google.com/auth/overview?project=mazeline-drive-deploy)에서 **시작하기**를 누릅니다. 이미 구성되어 있다면 기존 브랜딩을 유지합니다.
2. 앱 이름, 지원 이메일, 개발자 연락처를 입력합니다. 개인 Gmail 계정은 **외부**를 선택합니다. 사용자 데이터 정책을 검토하고 앱 등록을 마칩니다.
3. **대상 → 테스트 사용자 → 사용자 추가**에서 Drive 업로드 및 Gmail 발송에 사용할 계정을 등록하고 저장합니다. 메일 수신자는 로그인하지 않으므로 테스트 사용자로 추가할 필요가 없습니다.
4. **데이터 액세스**에서 실제 사용할 범위를 확인합니다. 기존 Drive 폴더 업로드용 `https://www.googleapis.com/auth/drive`는 파일 관리 권한이 넓습니다. 배포 전용 계정을 권장합니다. 메일에는 [발송 전용 권한](https://developers.google.com/workspace/gmail/api/auth/scopes)인 `https://www.googleapis.com/auth/gmail.send`를 사용합니다.
5. [클라이언트](https://console.cloud.google.com/auth/clients?project=mazeline-drive-deploy)에서 **클라이언트 만들기 → 데스크톱 앱**을 선택합니다. 생성 직후 JSON을 내려받아 서버 계정만 접근 가능한 저장소 밖의 폴더에 보관합니다. [Google의 클라이언트 생성 가이드](https://developers.google.com/workspace/guides/create-credentials)를 참고하세요.

> **장기 운영 주의** — 외부 앱이 테스트 상태이면 위 범위의 갱신 토큰은 [Google 정책에 따라 7일 후 만료](https://developers.google.com/identity/protocols/oauth2#expiration)됩니다. 계속 테스트 상태로 운영한다면 Drive와 Gmail 재인증 일정을 잡으세요. 장기 무인 운영 전에는 앱 게시 및 권한 검증 요건을 검토하세요. 발신 계정은 OAuth 로그인으로 결정되며 앱의 지원 이메일이나 수신 주소로 결정되지 않습니다.

## 3. rclone을 Google Drive에 연결

먼저 기존 설정을 확인합니다. `gdrive:`가 이미 올바른 계정으로 연결돼 있으면 새로 만들지 않습니다.

```powershell
rclone config file
rclone listremotes --long
```

1. `rclone config`를 실행하고 **New remote**를 선택합니다. 이름은 소문자 `gdrive`로 입력합니다. 콜론은 명령에서만 붙입니다.
2. 유형은 **Google Drive**(`drive`)를 선택합니다. 버전별로 번호가 달라질 수 있으므로 이름을 확인합니다.
3. `client_id`와 `client_secret`에는 데스크톱 JSON의 `installed.client_id`와 `installed.client_secret`을 입력합니다. 공용 클라이언트의 로그인 한도를 피하려면 두 값을 비워 두지 마세요.
4. 기존 폴더에 올리는 이 구성에서는 `drive` 범위를 사용합니다. 서비스 계정 파일과 고급 옵션은 기본값으로 두고 브라우저 인증을 선택합니다.
5. 배포 폴더에 쓰기 권한이 있는 계정으로 로그인합니다. 일반 내 드라이브 폴더는 공유 드라이브 설정에 **No**를 선택합니다. 조직 공유 드라이브라면 해당 드라이브를 선택합니다. 설정을 저장하고 종료합니다.

[공식 rclone Drive 설정 안내](https://rclone.org/drive/#making-your-own-client-id)도 참고하세요. 아래 읽기 전용 점검은 폴더 링크에서 `/folders/` 뒤, `?` 앞의 ID만 사용합니다. 모니터 입력란에는 다음 단계에서 전체 링크를 넣습니다.

```powershell
rclone listremotes --long
rclone about gdrive:
$folderId = Read-Host 'Google Drive folder ID'
rclone lsf gdrive: --drive-root-folder-id $folderId --max-depth 1
$LASTEXITCODE
```

`gdrive: drive`가 표시되고 마지막 종료 코드가 `0`이면 폴더 조회에 성공했습니다. 빈 폴더에는 목록이 표시되지 않습니다. 쓰기 권한은 실제 배포로 확인합니다.

## 4. 발신 계정 인증과 수신자 지정

메일이 필요 없으면 Gmail 인증을 건너뛰고 수신 주소를 비워 둡니다. Drive 인증과 Gmail 인증은 별개입니다.

```powershell
$clientJson = Read-Host 'Desktop OAuth JSON full path'
node .\server\setup-gmail.js $clientJson
```

1. 경로 입력 시 따옴표 없이 JSON 파일의 절대 경로를 입력합니다. 인증 창이 열리면 **발신에 사용할 계정**을 선택합니다.
2. 앱 이름과 **나를 대신하여 이메일 전송** 권한을 확인하고 허용합니다. 10분 안에 같은 PC의 브라우저에서 인증을 마칩니다.
3. 터미널에서 `Gmail send authorized and refresh tested`를 확인합니다. 이 단계는 인증과 토큰 갱신만 확인하며 테스트 메일을 보내지 않습니다.
4. **Deploy → Distribution Targets → Google Drive 배포 완료 메일**에 수신 주소 하나를 입력하고 **저장**합니다. 빈 값으로 저장하면 알림이 꺼집니다. 저장소를 옮기거나 새 클론을 선택하면 수신 주소도 다시 확인합니다.
5. **Google Drive → 경로 지정** 또는 **경로 변경**에서 대상 폴더의 전체 링크(예: `https://drive.google.com/drive/folders/FOLDER_ID`)를 저장합니다. 로컬 동기화 경로나 ID만 입력하면 배포할 수 없습니다.

## 5. 첫 배포와 자동 배포

**첫 배포는 수동으로 검증**하는 편이 좋습니다. 알림이 켜져 있으면 수동 배포도 실제 메일을 발송합니다.

1. **Deploy**에서 `CURRENT` 빌드가 올바른지 확인합니다. 노트가 없으면 **릴리스노트 생성**을 누르고 완료를 기다립니다.
2. **Distribution Targets**에서 대상 **Google Drive**와 압축 형식 `7z` 또는 `zip`을 선택합니다. 설정된 엔진 출력 폴더와 별도로 UE 저장소의 `LocalBuilds\AutomationMonitor`가 있는 드라이브에 압축 파일을 만들 여유 공간이 필요합니다.
3. `CURRENT` 빌드의 **Deploy**를 누릅니다. 압축 중에는 파일 목록 수집 때문에 진행률이나 파일 크기가 한동안 변하지 않을 수 있습니다. 업로드가 끝날 때까지 서버를 유지합니다.
4. 아래 검증을 마친 뒤 **빌드 성공 시 자동 배포**를 켭니다. 켜는 시점의 현재 빌드는 기준점으로 기록되므로 즉시 재배포되지 않습니다.
5. 서버는 약 1분 간격으로 새 성공 빌드를 확인합니다. Google Drive는 릴리스 노트가 준비돼야 시작합니다. 동일한 빌드 타임스탬프에는 자동 배포를 한 번만 시도합니다. 실패 원인을 해결한 뒤 기존 빌드는 수동 배포하세요.

## 6. 성공 여부 확인

| 확인 위치 | 성공 기준 |
|---|---|
| Distribution Targets | Google Drive 항목에서 **Uploaded**와 해당 빌드 번호 확인 |
| Drive 대상 폴더 | `Engine-YYYYMMDD-HHmmss.7z` 또는 `.zip`과 같은 시각의 `releasseNote_YYYYMMDD-HHmmss.md`가 존재. 이전 빌드는 `.txt`도 지원 |
| 메일 | **메일 발송 완료** 표시와 발신 Gmail의 보낸편지함에서 빌드 번호 확인. 수신함 도착은 수신 측에서 별도 확인 |

`releasseNote`는 실제 파일명 철자입니다. 업로드 후 임시 압축 파일은 실패한 경우에도 정리됩니다. 아래 명령으로 서버의 현재 배포 상태와 최근 이력을 조회할 수 있습니다.

```powershell
$deploy = Invoke-RestMethod 'http://127.0.0.1:4174/api/deploy'
$deploy.active | Format-List artifactId, phase, progress
$deploy.history | Select-Object -First 5 action, targetId, at, ok, mail, error
```

메일 상태 `sent`는 Gmail API 발송 성공, `disabled`는 수신자 미설정, `failed`는 메일 처리 실패, `duplicate`는 같은 배포 기록의 중복 처리 방지를 뜻합니다. 메일 실패가 업로드 성공을 취소하지 않습니다. 메일만 누락됐다면 재배포 전에 보낸편지함부터 확인하세요. 수동 재배포는 새 이벤트이므로 메일이 다시 갈 수 있습니다.

## 7. 문제 해결과 재인증

| 증상 | 확인 및 조치 |
|---|---|
| `gdrive` 원격 없음 | 서버 Windows 계정에서 `rclone config file`과 `rclone listremotes --long`을 확인합니다. 이름과 유형을 3단계와 맞춥니다. |
| `403 rate_limit_exceeded` 로그인 차단 | rclone 공용 앱 사용 여부를 확인합니다. 전용 데스크톱 클라이언트 ID와 보안 비밀번호를 원격에 설정한 뒤 재인증합니다. |
| `SERVICE_DISABLED` 또는 `accessNotConfigured` | 계정이 아닌 **OAuth 클라이언트 소속 프로젝트**를 확인합니다. 업로드는 Drive API, 메일은 Gmail API를 활성화하고 설정 전파 후 다시 확인합니다. |
| `access_denied` 또는 테스트 사용자 제한 | OAuth 앱의 대상과 실제 로그인 계정을 비교합니다. 외부 테스트 상태라면 승인할 계정을 테스트 사용자로 등록합니다. |
| `invalid_grant` 또는 토큰 만료 | Drive는 `rclone config reconnect gdrive:`를 실행합니다. Gmail은 4단계의 설정 명령을 다시 실행합니다. |
| `Expected Mazeline Drive Deploy desktop credentials` | 웹 앱 JSON인지, 다른 프로젝트 파일인지 확인하고 올바른 데스크톱 JSON을 다시 지정합니다. |
| 배포 버튼이 비활성화됨 | 현재 빌드, 설치 출력, 릴리스 노트, 진행 중인 다른 배포를 확인합니다. |
| 수신 주소를 저장할 수 없음 | 최신 서버를 재시작하고 서버 PC의 `127.0.0.1` 또는 `localhost`로 접속합니다. 브라우저 새로고침 후 단일 주소를 입력합니다. |
| 업로드 성공 후 메일 실패 | 수신 주소, Gmail API 활성화, OAuth 갱신 상태를 확인합니다. 메일은 자동 재시도하지 않습니다. |

### 설정과 로그 위치

| 항목 | 위치 |
|---|---|
| rclone 인증 | `rclone config file`이 표시하는 파일 |
| Gmail 인증 | `%LOCALAPPDATA%\UE-AutomationTool\gmail-send.dpapi`. Windows 사용자별로 보호되며 같은 계정의 저장소들이 공유 |
| 수신자 및 중복 발송 방지 기록 | `%LOCALAPPDATA%\UE-AutomationTool\deploy-mail\<저장소 경로 해시>\` |
| 배포 대상, 이력, 실행 로그 | UE 저장소의 `LocalBuilds\AutomationMonitor\` 아래 `workspace.json`, `monitor-state.json`, `deploy-*.log` |

인증 JSON, rclone 설정 파일, 갱신 토큰은 Git에 올리거나 채팅으로 공유하지 마세요. 서버나 Windows 실행 계정을 변경한 경우 새 환경에서 인증과 폴더 접근을 다시 확인하세요.
