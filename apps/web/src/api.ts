import { chatErrors, sessionErrors } from '@ai/contracts';
const messages: Record<string, string> = {
  ...sessionErrors,
  ...chatErrors,
  JIRA_CREATE_PENDING:
    '생성 요청 결과를 확인 중입니다. Jira 티켓 목록을 새로고침해 이미 생성됐는지 확인하세요.',
  JIRA_RECHECK: 'Jira에서 티켓이 다시 조회되거나 연결 정보가 달라졌습니다. 목록을 새로고침하세요.',
  JIRA_DELETE_CONFIRM: 'Jira 티켓 삭제 확인이 필요합니다.',
  JIRA_MANAGED: 'Jira 티켓은 읽기 전용입니다. 변경은 Jira에서 진행하세요.',
  JIRA_DATE_FIELD: 'Jira에서 날짜 필드를 읽을 수 없습니다. 프로젝트 필드 설정을 확인하세요.',
  JIRA_DATE_CONFLICT: 'Jira의 날짜가 먼저 변경되었습니다. 새로고침해 시작일과 마감일을 확인하세요.',
  JIRA_STATUS_CONFLICT: 'Jira에서 상태가 먼저 변경됐습니다. 티켓을 새로고침한 뒤 다시 수정하세요.',
  JIRA_TRANSITION:
    '현재 Jira 워크플로에서 해당 상태로 가는 전환을 하나로 정할 수 없습니다. Jira에서 가능한 전환을 확인하세요.',
  JIRA_PARTIAL:
    'Jira 상태 전환은 완료됐지만 나머지 변경 사항 저장을 확인하지 못했습니다. 새로고침해 티켓을 확인하세요.',
  JIRA_TITLE_CONFLICT: 'Jira의 제목이 별도로 변경되었습니다. Jira의 현재 제목을 확인하세요.',
  TICKET_SAVING: '티켓 저장이 진행 중입니다. 잠시 후 다시 시도하세요.',
  JIRA_CONFIG:
    '서버 .env에서 Jira Cloud ID, 프로젝트 키, 이메일, API 토큰을 확인한 후 개발 서버를 다시 시작하세요.',
  JIRA_ASSIGNED: '이미 배정된 Jira 티켓입니다. 목록을 다시 확인하세요.',
  JIRA_FIELDS: 'Jira 날짜 범위, 상태 매핑 또는 제목 길이(200자 이하)를 확인하세요.',
  JIRA_ACCESS: 'Jira 계정, API 토큰 및 Jira 작업 권한을 확인하세요.',
  JIRA_PROJECT: 'Jira 프로젝트 키 또는 프로젝트 조회 권한을 확인하세요.',
  JIRA_UNAVAILABLE: 'Jira 응답을 확인하지 못했습니다. 잠시 후 다시 시도하세요.',
  INVALID_DATES: '시작일은 마감일보다 늦을 수 없습니다.',
  CAPTURE_URL: '별도로 실행한 로컬 앱의 HTTP 주소와 포트를 입력하세요. 쿼리 문자열은 제외하세요.',
  TEST_BUSY: '이 세션에서 테스트를 수집하거나 실행하고 있습니다.',
  TEST_SELECTION: '테스트 목록을 다시 불러온 뒤 선택하세요.',
  CAPTURE_BUSY: '다른 캡처가 진행 중입니다.',
  PREVIEW_FAILED: '미리보기 주소와 앞 단계의 클릭 대상을 확인하세요.',
  CAPTURE_FAILED: '로컬 앱이 실행 중인지, Chrome이 설치되어 있는지 확인하세요.',
  NO_WORKTREE: '작업 폴더가 생성되기 전입니다.',
  NO_FINAL_COMMIT: '정리 시점의 비교 커밋이 기록되지 않은 세션입니다.',
  INVALID_REPOSITORY: '로컬 Git 저장소의 최상위 폴더인지 확인하세요.',
  DUPLICATE_PATH: '이미 등록된 경로입니다.',
  INVALID_REQUEST: '입력값과 경로 형식을 확인하세요.',
  STALE_TICKET: '다른 화면에서 수정한 티켓입니다. 목록을 새로고침하고 다시 열어 주세요.',
  NOT_FOUND: '항목을 찾을 수 없습니다. 새로고침하세요.',
  AUTH_REQUIRED: '로그인이 필요합니다.',
  CSRF_REJECTED: '세션을 확인하고 다시 시도하세요.',
};
export function api(path: string, token: string, method: 'DELETE'): Promise<void>;
export function api<T>(
  path: string,
  token: string,
  method?: 'GET' | 'POST' | 'PATCH',
  data?: unknown,
): Promise<T>;
export async function api(
  path: string,
  token: string,
  method = 'GET',
  data?: unknown,
): Promise<unknown> {
  const response = await fetch('/api/v1' + path, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(
      path.endsWith('/verifications') || path.endsWith('/verifications/preview')
        ? 300000
        : path.endsWith('/playwright/discover') ||
            path.endsWith('/captures') ||
            path.endsWith('/cleanup') ||
            path.endsWith('/check') ||
            path.endsWith('/jira/sync')
          ? 90000
          : (method === 'PATCH' || method === 'DELETE') && path.startsWith('/tickets/')
            ? 35000
            : 8000,
    ),
    headers: {
      ...(method === 'GET' ? {} : { 'X-CSRF-Token': token }),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  if (response.status === 401) window.dispatchEvent(new Event('auth-required'));
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(
      messages[result?.error?.code] ?? '요청을 처리하지 못했습니다. 다시 시도하세요.',
    );
  }
  return response.status === 204 ? undefined : await response.json();
}
