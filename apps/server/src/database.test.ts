import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, recordSessionState } from './database.ts';

function seed() {
  const db = openDatabase(':memory:');
  db.exec(`INSERT INTO projects VALUES('p','테스트','/tmp',0);
 INSERT INTO tickets(id,project_id,title,status,priority) VALUES('t','p','업무','TODO','NORMAL');
 INSERT INTO agent_sessions(id,ticket_id) VALUES('a','t'),('b','t');`);
  return db;
}
it('DB 재연결 후 기존 데이터와 스키마 버전을 유지한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase4-db-'));
  try {
    const file = join(dir, 'test.sqlite');
    const first = openDatabase(file);
    // 이전 버전에서 보관한 프로젝트와 연결된 티켓을 다시 열어 마이그레이션을 확인합니다.
    first.exec(`ALTER TABLE projects ADD COLUMN archived_at INTEGER;
      INSERT INTO projects VALUES('p','테스트','/tmp',0,123);
      INSERT INTO tickets(id,project_id,title,status,priority) VALUES('linked','p','기존 티켓','TODO','NORMAL');
      PRAGMA user_version=12;`);
    first.close();
    const second = openDatabase(file);
    expect(second.prepare('PRAGMA user_version').get()?.user_version).toBe(13);
    expect(second.prepare('SELECT name FROM projects').get()?.name).toBe('테스트');
    expect(
      second.prepare("SELECT project_id FROM tickets WHERE id='linked'").get()?.project_id,
    ).toBe('p');
    expect(
      second
        .prepare("SELECT name FROM pragma_table_info('projects') WHERE name='archived_at'")
        .get(),
    ).toBeUndefined();
    expect(() =>
      second.exec("INSERT INTO agent_sessions(id,ticket_id) VALUES('a','missing')"),
    ).toThrow(/FOREIGN KEY/);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it('같은 세션에서만 작업 키 중복을 차단하고 승인 ID의 타입과 프로세스를 구별한다', () => {
  const db = seed();
  try {
    const turn = db.prepare(
      "INSERT INTO agent_turns(id,session_id,client_request_id,request_fingerprint) VALUES(?,?,'key','f')",
    );
    turn.run('one', 'a');
    expect(() => turn.run('two', 'a')).toThrow(/UNIQUE/);
    db.exec("UPDATE agent_turns SET status='COMPLETED' WHERE id='one'");
    turn.run('two', 'b');
    const approval = db.prepare(
      "INSERT INTO approvals(id,turn_id,process_instance_id,request_id,target_summary,expires_at) VALUES(?,'one',?,?,'요약',123)",
    );
    approval.run('1', 'p', 7);
    expect(() => approval.run('2', 'p', 7)).toThrow(/UNIQUE/);
    approval.run('3', 'p', '7');
    approval.run('4', 'q', 7);
    expect(() => approval.run('5', 'p', '')).toThrow(/CHECK/);
    expect(() => approval.run('6', 'p', 7.5)).toThrow(/CHECK/);
  } finally {
    db.close();
  }
});
it('이벤트 순번 충돌 시 상태와 순번이 함께 롤백된다', () => {
  const db = seed();
  try {
    expect(recordSessionState(db, 'a', 'PREPARING')).toBe(1);
    expect(recordSessionState(db, 'b', 'PREPARING')).toBe(1);
    db.exec("INSERT INTO session_events VALUES('id','a',2,'test','{}',0)");
    expect(() => recordSessionState(db, 'a', 'ACTIVE')).toThrow(/UNIQUE/);
    expect(
      db.prepare("SELECT status,last_event_sequence FROM agent_sessions WHERE id='a'").get(),
    ).toEqual({ status: 'PREPARING', last_event_sequence: 1 });
  } finally {
    db.close();
  }
});
it('준비 단계를 건너뛰거나 종료된 세션을 다시 활성화할 수 없다', () => {
  const db = seed();
  try {
    expect(() => recordSessionState(db, 'a', 'ACTIVE')).toThrow(/허용되지/);
    recordSessionState(db, 'a', 'PREPARING');
    recordSessionState(db, 'a', 'ACTIVE');
    recordSessionState(db, 'a', 'CLOSED');
    expect(() => recordSessionState(db, 'a', 'ACTIVE')).toThrow(/허용되지/);
    expect(
      db.prepare("SELECT status,last_event_sequence FROM agent_sessions WHERE id='a'").get(),
    ).toEqual({ status: 'CLOSED', last_event_sequence: 3 });
  } finally {
    db.close();
  }
});

it('같은 Jira 사이트의 이슈를 로컬 티켓 두 개에 연결하지 않는다', () => {
  const db = seed();
  try {
    db.exec(
      "INSERT INTO tickets(id,project_id,title,status,priority) VALUES('other','p','추가','TODO','NORMAL')",
    );
    const link = db.prepare(
      'INSERT INTO jira_ticket_links(ticket_id,site_url,issue_id,issue_key) VALUES(?,?,?,?)',
    );
    link.run('t', 'https://a.example', '123', 'DEV-1');
    expect(() => link.run('other', 'https://a.example', '123', 'DEV-2')).toThrow(/UNIQUE/);
    link.run('other', 'https://b.example', '123', 'DEV-1');
  } finally {
    db.close();
  }
});
