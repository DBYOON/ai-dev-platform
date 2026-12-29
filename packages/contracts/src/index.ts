import { z } from 'zod';

// API와 웹 클라이언트가 같은 데이터 형식과 경로를 사용합니다.
export const healthPath = '/api/v1/health';
export const healthSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('ai-dashboard'),
  version: z.literal('v1'),
});
export type Health = z.infer<typeof healthSchema>;

// 외부 접속은 허용하지 않습니다. 설정으로 변경 가능한 값은 포트뿐입니다.
export const localHost = '127.0.0.1';
const port = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().min(1024).max(65535));
export const portsSchema = z
  .object({
    WEB_PORT: port.prefault('5173'),
    API_PORT: port.prefault('4000'),
  })
  .refine((p) => p.WEB_PORT !== p.API_PORT, 'WEB_PORT와 API_PORT는 서로 달라야 합니다.');

export const authPaths = {
  exchange: '/api/v1/auth/exchange',
  session: '/api/v1/auth/session',
  logout: '/api/v1/auth/logout',
} as const;
export const exchangeSchema = z.strictObject({ code: z.string().min(1).max(128) });
export const sessionSchema = z.object({
  csrfToken: z.string().min(1),
  expiresAt: z.number().int(),
});
export type Session = z.infer<typeof sessionSchema>;

export const projectInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  repositoryPath: z.string().trim().startsWith('/').max(4096),
});
export const projectSchema = projectInput.extend({
  id: z.string(),
});
export const projectPatch = projectInput.partial().refine((v) => Object.keys(v).length > 0);
export const statuses = {
  TODO: '해야 할 일',
  IN_PROGRESS: '진행 중',
  REVIEW: '검토 중',
  DONE: '완료',
} as const;
export const priorities = { LOW: '낮음', NORMAL: '보통', HIGH: '높음' } as const;
const content = z.string().max(30000);
export const requirementInput = z.strictObject({ content });
export const requirementSchema = requirementInput.extend({
  version: z.number(),
  createdAt: z.number(),
});
export const ticketInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  status: z.enum(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE']).default('TODO'),
  priority: z.enum(['LOW', 'NORMAL', 'HIGH']).default('NORMAL'),
  startAt: z.iso.date().nullable().default(null),
  dueAt: z.iso.date().nullable().default(null),
  content: content.default(''),
});
// PATCH에서는 전달하지 않은 필드를 기본값으로 덮어쓰지 않습니다.
export const ticketPatch = z
  .strictObject({
    title: ticketInput.shape.title.optional(),
    status: ticketInput.shape.status.unwrap().optional(),
    priority: ticketInput.shape.priority.unwrap().optional(),
    startAt: ticketInput.shape.startAt.unwrap().optional(),
    dueAt: ticketInput.shape.dueAt.unwrap().optional(),
    content: content.optional(),
    revision: z.number().int().positive().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'revision'));
export const ticketSchema = ticketInput.extend({
  jiraPriorityName: z.string().nullable().optional(),
  jiraIssueKey: z.string().nullable().optional(),
  id: z.string(),
  projectId: z.string(),
  revision: z.number(),
  number: z.number(),
});
export type Project = z.infer<typeof projectSchema>;
export type Ticket = z.infer<typeof ticketSchema>;
export type Requirement = z.infer<typeof requirementSchema>;

export const sessionLabels = {
  CREATED: '생성됨',
  PREPARING: '준비 중',
  ACTIVE: '작업 공간 준비 완료',
  RECOVERING: '확인 중',
  ERROR: '확인 필요',
  CLOSED: '종료됨',
  ARCHIVED: '보관됨',
} as const;
export const startSession = z.strictObject({
  agent: z.literal('codex').default('codex'),
  baseBranch: z.string().min(1).max(255),
  clientRequestId: z.uuid().optional(),
  requirementIds: z.array(z.string().min(1)).max(1).optional(),
  revision: z.number().int().positive().optional(),
});
export const cleanupInput = z.strictObject({ confirm: z.literal(true), branch: z.string().min(1) });
export const sessionErrors: Record<string, string> = {
  INVALID_REPOSITORY: '등록된 저장소 경로와 Git 설정을 확인하세요.',
  NO_BRANCH: '커밋이 있는 로컬 브랜치가 필요합니다. 먼저 저장소에 커밋을 만들어 주세요.',
  INVALID_BRANCH: '기준 브랜치가 없거나 이름이 올바르지 않습니다.',
  GIT_FILTER: '외부 Git 필터가 설정된 저장소는 자동 체크아웃을 지원하지 않습니다.',
  WORKTREE_MISMATCH:
    '작업 폴더, 연결된 저장소 또는 브랜치가 달라졌습니다. 원래 상태로 복구한 후 다시 확인하세요.',
  UNSAFE_PATH: '관리 폴더 경로가 변경됐거나 저장소와 겹칩니다.',
  WORKTREE_DIRTY: '변경 파일이나 추적되지 않은 파일이 있습니다. 무시된 파일도 확인하세요.',
  WORKTREE_FAILED: 'Git 작업에 실패했습니다. 저장소 권한과 작업 폴더를 확인하세요.',
  SESSION_BUSY: '처리 중인 요청이 있습니다. 잠시 후 새로고침하세요.',
  INVALID_STATE: '현재 세션 상태에서는 처리할 수 없습니다. 다시 조회하세요.',
  SESSION_EXISTS: '연결된 세션을 종료하고 작업 공간을 정리한 뒤 다시 시도하세요.',
  REQUEST_ID_CONFLICT: '이미 다른 요청에 사용된 ID입니다.',
};
export const agentSessionSchema = z.object({
  id: z.string(),
  ticketId: z.string(),
  agent: z.literal('codex'),
  status: z.enum(['CREATED', 'PREPARING', 'ACTIVE', 'RECOVERING', 'ERROR', 'CLOSED', 'ARCHIVED']),
  baseBranch: z.string(),
  createdAt: z.number(),
  endedAt: z.number().nullable(),
  requirementVersion: z.number().nullable(),
  errorCode: z.string().nullable(),
  worktree: z
    .object({
      id: z.string(),
      path: z.string(),
      branch: z.string(),
      baseCommit: z.string(),
      removedAt: z.number().nullable(),
    })
    .nullable(),
});
export type AgentSession = z.infer<typeof agentSessionSchema>;

export const chatRequest = z.strictObject({
  documentId: z.uuid().optional(),
  clientRequestId: z.uuid(),
  prompt: z.string().trim().min(1).max(16000),
});
export const turnSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  clientRequestId: z.string(),
  prompt: z.string(),
  answer: z.string(),
  status: z.enum([
    'ACCEPTED',
    'RUNNING',
    'COMPLETED',
    'INTERRUPTED',
    'FAILED',
    'UNKNOWN',
    'INTERRUPTING',
  ]),
  createdAt: z.number(),
  error: z.string().nullable(),
  denied: z.boolean(),
  denialReason: z.string().nullish(),
  canInterrupt: z.boolean().optional(),
  approval: z
    .object({
      kind: z.enum(['add', 'update']).optional(),
      id: z.string(),
      path: z.string(),
      text: z.string(),
      expiresAt: z.number(),
    })
    .optional(),
});
export type ChatTurn = z.infer<typeof turnSchema>;
export const chatSubscribe = z.strictObject({
  type: z.literal('session.subscribe'),
  sessionId: z.uuid(),
  lastSequence: z.number().int().nonnegative().optional(),
});
export type ChatEvent =
  | {
      type: 'session.replay';
      sessionId: string;
      events: { sequence: number; type: string; payload: unknown }[];
    }
  | { type: 'session.snapshot'; sessionId: string; sequence: number; turns: ChatTurn[] }
  | { type: 'turn.changed'; sessionId: string; sequence: number; turn: ChatTurn }
  | {
      type: 'agent.message.delta';
      sessionId: string;
      turnId: string;
      chunkIndex: number;
      payload: { text: string };
    };
export const chatErrors: Record<string, string> = {
  THREAD_BUSY: '다른 앱이 대화를 사용 중이며 이어받을 완료 이력이 없습니다.',
  STALE_PATCH:
    '검토 중 원본이 변경되어 승인을 만료했습니다. 최신 내용으로 변경안을 다시 요청하세요.',
  CODEX_AUTH: '터미널에서 codex login으로 ChatGPT 계정에 로그인하세요.',
  CODEX_LIMIT: 'Codex 계정의 사용 가능 한도를 확인하세요.',
  CODEX_POLICY: '읽기 전용 실행 정책이나 대화 정보를 확인할 수 없습니다.',
  CODEX_START: 'Codex App Server를 시작할 수 없습니다. 설치와 로그인을 확인하세요.',
  CODEX_FAILED: 'Codex가 요청을 완료하지 못했습니다.',
  UNKNOWN:
    '실행 결과를 확인할 수 없습니다. 자동 재전송하지 않았습니다. 기존 작업을 확인한 후 새 세션을 사용하세요.',
  WORKTREE_MISMATCH: sessionErrors.WORKTREE_MISMATCH!,
};

export interface ChangedFile {
  path: string;
  status: '추가' | '수정' | '삭제' | '미추적';
  added: number | null;
  removed: number | null;
  binary: boolean;
  limited: boolean;
}
export interface ChangeList {
  base: string;
  branch: string;
  source: 'worktree' | 'commit';
  files: ChangedFile[];
}
export interface HistoryEntry {
  time: number;
  label: string;
  detail: string;
}

// 각 단계는 사용자에게 보여 준 조작 또는 판정 하나를 나타냅니다.
export const verificationStep = z.strictObject({
  action: z.enum(['visible', 'absent', 'click']),
  target: z.string().trim().min(1).max(300),
  label: z.string().trim().max(160).optional(),
  value: z.literal('').default(''),
});
export type VerificationStep = z.infer<typeof verificationStep>;
export type VerificationRow = {
  stage: string;
  expected: string;
  actual: string;
  status: '통과' | '실패' | '검증 불가' | '검토 필요';
};
export type VerificationView = {
  side: 'AS-IS' | 'TO-BE';
  device: string;
  status: VerificationRow['status'];
  rows: VerificationRow[];
  image?: string;
};
export type VerificationRun = {
  playwright?: ProjectTestReport;
  id: string;
  at: number;
  title: string;
  base: string;
  url: string;
  baseline?: string;
  referenceImage?: string;
  views: VerificationView[];
};

export interface VerificationPreview {
  image: string;
  offset: number;
  more: boolean;
  elements: {
    selector: string;
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
}

export type JiraNode = {
  type: string;
  text?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
  content?: JiraNode[] | undefined;
  marks?: { type: string; attrs?: Record<string, unknown> | undefined }[] | undefined;
};

export type PendingApproval = {
  id: string;
  sessionId: string;
  projectId: string;
  projectName: string;
  ticketId: string;
  ticketLabel: string;
  title: string;
  file: string;
  expiresAt: number;
};

export type ProjectTest = { id: string; file: string; title: string; project: string };
export type ProjectTestOutcome = {
  title: string;
  file: string;
  project: string;
  status: '통과' | '실패' | '건너뜀' | '재시도 통과' | '실행 불가';
  detail: string;
  images: { id: string; name: string }[];
};
export type ProjectTestReport = {
  selected: ProjectTest[];
  status: '실행 중' | '완료' | '실행 불가';
  detail: string;
  outcomes: ProjectTestOutcome[];
};
