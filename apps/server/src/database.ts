import type { AgentSession } from '@ai/contracts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

// 배열의 순서가 스키마 버전입니다. 기존 항목은 유지하고 뒤에 추가합니다.
const migrations = [
  `
CREATE TABLE projects(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, repository_path TEXT NOT NULL UNIQUE,
 created_at INTEGER NOT NULL, archived_at INTEGER
) STRICT;
CREATE TABLE tickets(
 number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
 project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('TODO','IN_PROGRESS','REVIEW','DONE')),
 priority TEXT NOT NULL CHECK(priority IN ('LOW','NORMAL','HIGH')), due_at TEXT,
 revision INTEGER NOT NULL DEFAULT 1, deleted_at INTEGER
) STRICT;
CREATE INDEX ticket_list ON tickets(project_id,deleted_at,number);
CREATE TABLE requirements(
 id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
 version INTEGER NOT NULL CHECK(version>0), content TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(ticket_id,version)
) STRICT;
CREATE TABLE agent_sessions(
 id TEXT PRIMARY KEY CHECK(length(trim(id))>0), ticket_id TEXT NOT NULL REFERENCES tickets(id),
 external_thread_id TEXT, status TEXT NOT NULL DEFAULT 'CREATED'
 CHECK(status IN ('CREATED','PREPARING','ACTIVE','RECOVERING','ERROR','CLOSED','ARCHIVED')),
 last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence>=0)
) STRICT;
CREATE TABLE agent_turns(
 id TEXT PRIMARY KEY CHECK(length(trim(id))>0), session_id TEXT NOT NULL REFERENCES agent_sessions(id),
 client_request_id TEXT NOT NULL CHECK(length(trim(client_request_id))>0),
 request_fingerprint TEXT NOT NULL, external_turn_id TEXT,
 status TEXT NOT NULL DEFAULT 'ACCEPTED' CHECK(status IN ('ACCEPTED','RUNNING','INTERRUPTING','COMPLETED','INTERRUPTED','FAILED','UNKNOWN'))
) STRICT;
CREATE UNIQUE INDEX uq_turn_request ON agent_turns(session_id,client_request_id);
CREATE TABLE session_events(
 id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id),
 sequence INTEGER NOT NULL CHECK(sequence>0), event_type TEXT NOT NULL,
 payload TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX uq_session_event_sequence ON session_events(session_id,sequence);
CREATE TABLE approvals(
 id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES agent_turns(id),
 process_instance_id TEXT NOT NULL CHECK(length(trim(process_instance_id))>0),
 request_id ANY NOT NULL CHECK((typeof(request_id) IN ('integer','real') AND request_id=CAST(request_id AS INTEGER)) OR (typeof(request_id)='text' AND length(trim(request_id))>0)),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','SENDING','RESOLVED','EXPIRED','UNKNOWN')),
 target_summary TEXT NOT NULL, expires_at INTEGER NOT NULL, decision TEXT, resolved_at INTEGER
) STRICT;
CREATE UNIQUE INDEX uq_approval_request ON approvals(process_instance_id,request_id);
`,
  `
ALTER TABLE agent_sessions ADD COLUMN base_branch TEXT;
ALTER TABLE agent_sessions ADD COLUMN created_at INTEGER;
ALTER TABLE agent_sessions ADD COLUMN ended_at INTEGER;
ALTER TABLE agent_sessions ADD COLUMN error_code TEXT;
ALTER TABLE agent_sessions ADD COLUMN creation_key TEXT;
ALTER TABLE agent_sessions ADD COLUMN creation_input TEXT;
ALTER TABLE agent_sessions ADD COLUMN requirement_id TEXT REFERENCES requirements(id);
CREATE UNIQUE INDEX uq_session_creation ON agent_sessions(ticket_id,creation_key);
CREATE TABLE worktrees(
 id TEXT PRIMARY KEY,session_id TEXT NOT NULL UNIQUE REFERENCES agent_sessions(id),
 path TEXT NOT NULL UNIQUE,branch TEXT NOT NULL UNIQUE,base_commit TEXT NOT NULL,
 created_at INTEGER NOT NULL,removed_at INTEGER
) STRICT;
`,
  `
ALTER TABLE agent_turns ADD COLUMN prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_turns ADD COLUMN answer TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_turns ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE agent_turns ADD COLUMN ended_at INTEGER;
ALTER TABLE agent_turns ADD COLUMN error_code TEXT;
ALTER TABLE agent_turns ADD COLUMN denied INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX uq_active_turn ON agent_turns((1)) WHERE status IN ('ACCEPTED','RUNNING','INTERRUPTING');
CREATE INDEX ix_session_turns ON agent_turns(session_id,created_at);
`,
  `ALTER TABLE worktrees ADD COLUMN final_commit TEXT;`,
  `
DROP INDEX uq_active_turn;
CREATE UNIQUE INDEX uq_active_turn ON agent_turns(session_id) WHERE status IN ('ACCEPTED','RUNNING','INTERRUPTING');
CREATE TABLE turn_usage(turn_id TEXT PRIMARY KEY REFERENCES agent_turns(id), input INTEGER NOT NULL, output INTEGER NOT NULL) STRICT;
CREATE TABLE account_limits(id INTEGER PRIMARY KEY CHECK(id=1), primary_pct REAL, secondary_pct REAL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE command_history(turn_id TEXT NOT NULL REFERENCES agent_turns(id), item TEXT NOT NULL, label TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(turn_id,item,state)) STRICT;
CREATE TABLE documents(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE captures(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id), url TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, image BLOB NOT NULL) STRICT;
CREATE TABLE milestones(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL) STRICT;
`,
  `ALTER TABLE turn_usage ADD COLUMN cached INTEGER;
ALTER TABLE account_limits ADD COLUMN primary_reset INTEGER;
ALTER TABLE account_limits ADD COLUMN secondary_reset INTEGER;`,
  `ALTER TABLE tickets ADD COLUMN start_at TEXT;`,
  `CREATE TABLE verification_runs(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id), at INTEGER NOT NULL, plan TEXT NOT NULL, report TEXT NOT NULL) STRICT;
  CREATE INDEX verification_session ON verification_runs(session_id,at);
  CREATE TABLE verification_images(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES verification_runs(id),image BLOB NOT NULL) STRICT;`,
  // 사이트별 이슈 ID로 중복 연결을 막고, 화면에는 사람이 읽는 이슈 키를 표시합니다.
  `CREATE TABLE jira_ticket_links(
    ticket_id TEXT PRIMARY KEY REFERENCES tickets(id),
    site_url TEXT NOT NULL, issue_id TEXT NOT NULL, issue_key TEXT NOT NULL,
    UNIQUE(site_url,issue_id)
  ) STRICT;`,
  `CREATE TABLE jira_create_requests(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id)) STRICT;`,
  // Jira 사이트별 우선순위 이름을 원문으로 보관합니다.
  `ALTER TABLE tickets ADD COLUMN jira_priority_name TEXT;`,
  `ALTER TABLE agent_turns ADD COLUMN denial_reason TEXT;`,
  // 기존 프로젝트와 연결 데이터는 유지하고 목록을 분리하던 표지만 제거합니다.
  `ALTER TABLE projects DROP COLUMN archived_at;`,
];

export function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openDatabase(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');
    transaction(db, () => {
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
      if (version > migrations.length) throw new Error('현재 앱보다 새로운 DB입니다.');
      for (const [index, sql] of migrations.entries()) {
        if (index < version) continue;
        db.exec(sql);
        db.exec('PRAGMA user_version=' + (index + 1));
      }
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type State = AgentSession['status'];
const transitions: Record<State, State[]> = {
  CREATED: ['PREPARING', 'RECOVERING'],
  PREPARING: ['ACTIVE', 'ERROR', 'RECOVERING'],
  ACTIVE: ['RECOVERING', 'CLOSED'],
  RECOVERING: ['ACTIVE', 'ERROR'],
  ERROR: ['RECOVERING', 'CLOSED'],
  CLOSED: ['ARCHIVED'],
  ARCHIVED: [],
};

// 상태와 순번을 갱신한 뒤 이벤트 저장에 실패하면 모두 되돌립니다.
export function recordSessionState(
  db: DatabaseSync,
  id: string,
  status: State,
  errorCode: string | null = null,
) {
  function save() {
    const previous = db.prepare('SELECT status FROM agent_sessions WHERE id=?').get(id)?.status as
      State | undefined;
    if (!previous || !transitions[previous].includes(status))
      throw new Error('허용되지 않은 세션 상태 변경입니다.');
    db.prepare(
      "UPDATE agent_sessions SET error_code=?, ended_at=CASE WHEN ?='CLOSED' THEN ? ELSE ended_at END WHERE id=?",
    ).run(errorCode, status, Date.now(), id);
    const row = db
      .prepare(
        'UPDATE agent_sessions SET status=?,last_event_sequence=last_event_sequence+1 WHERE id=? RETURNING last_event_sequence',
      )
      .get(status, id);
    if (!row) throw new Error('세션이 없습니다.');
    const sequence = Number(row.last_event_sequence);
    db.prepare('INSERT INTO session_events VALUES(?,?,?,?,?,?)').run(
      randomUUID(),
      id,
      sequence,
      'session.state',
      JSON.stringify({ status }),
      Date.now(),
    );
    return sequence;
  }
  return db.isTransaction ? save() : transaction(db, save);
}
