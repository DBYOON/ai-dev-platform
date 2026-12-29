import { useEffect, useState, useRef, type FormEvent } from 'react';
import { statuses, priorities, type Project, type Ticket, type Requirement } from '@ai/contracts';
import { api } from '@/shared/api';
import { errorText } from '@/shared/lib';
export type Editor = { kind: 'project'; item?: Project } | { kind: 'ticket'; item: Ticket };
export function EditDialog({
  editor,
  projectId,
  token,
  close,
  done,
}: {
  editor: Editor;
  projectId: string;
  token: string;
  close: () => void;
  done: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<Requirement[]>([]);
  const [confirm, setConfirm] = useState(false);
  const project = editor.kind === 'project';
  const item = editor.item;
  const ticketId = !project ? item?.id : undefined;
  useEffect(() => {
    dialog.current?.showModal();
    if (ticketId)
      api<Requirement[]>('/tickets/' + ticketId + '/requirements', token)
        .then(setHistory)
        .catch((e) => setError(errorText(e)));
  }, [ticketId, token]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const path = project ? '/projects' : '/tickets';
      const fields = project
        ? values
        : {
            ...values,
            startAt: values.startAt || null,
            dueAt: values.dueAt || null,
            revision: editor.item.revision,
          };
      const endpoint = path + (item ? '/' + item.id : '');
      if (!project && confirm) {
        await api(endpoint, token, 'DELETE');
        done(projectId);
        return;
      }
      const result = await api<{ id: string }>(endpoint, token, item ? 'PATCH' : 'POST', fields);
      done(project ? result.id : projectId);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const title = project
    ? item
      ? '프로젝트 설정'
      : '프로젝트 등록'
    : item
      ? '티켓 수정'
      : '티켓 생성';
  return (
    <dialog
      ref={dialog}
      className="editor"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <form onSubmit={save} noValidate={confirm}>
        <div className="line">
          <h2>{confirm ? '티켓 삭제' : title}</h2>
          <button type="button" aria-label="닫기" disabled={busy} onClick={close}>
            ×
          </button>
        </div>
        {confirm && (
          <p>이 티켓을 목록에서 삭제할까요? 삭제한 티켓은 화면에서 복원할 수 없습니다.</p>
        )}
        <div hidden={confirm}>
          {project ? (
            <>
              <label>
                프로젝트 이름
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={editor.item?.name}
                  placeholder="예) 쇼핑몰 웹"
                />
              </label>
              <label>
                Git 저장소 경로
                <input
                  name="repositoryPath"
                  required
                  defaultValue={editor.item?.repositoryPath}
                  placeholder="/Users/.../my-project"
                />
              </label>
              <small>Git 저장소 최상위 폴더의 절대 경로를 입력하세요.</small>
            </>
          ) : (
            <>
              <label>
                티켓 제목
                <input name="title" required maxLength={200} defaultValue={editor.item?.title} />
              </label>
              <div className="fields">
                <label>
                  상태
                  <select name="status" defaultValue={editor.item?.status ?? 'TODO'}>
                    {Object.entries(statuses).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  우선순위
                  <select name="priority" defaultValue={editor.item?.priority ?? 'NORMAL'}>
                    {Object.entries(priorities).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  시작일
                  <input type="date" name="startAt" defaultValue={editor.item?.startAt ?? ''} />
                </label>
                <label>
                  마감일
                  <input type="date" name="dueAt" defaultValue={editor.item?.dueAt ?? ''} />
                </label>
              </div>
              <label>
                요구사항
                <textarea
                  name="content"
                  rows={6}
                  maxLength={30000}
                  placeholder="텍스트 또는 Markdown으로 작성하세요."
                  defaultValue={editor.item?.content}
                />
              </label>
              {!!history.length && (
                <details>
                  <summary>요구사항 변경 이력 ({history.length})</summary>
                  {history.map((h) => (
                    <div key={h.version}>
                      <small>
                        v{h.version} · {new Date(h.createdAt).toLocaleString('ko-KR')}
                      </small>
                      <pre>{h.content || '(비움)'}</pre>
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          {!project && item && !confirm && (
            <button
              className="danger"
              type="button"
              disabled={busy}
              onClick={() => {
                setError('');
                setConfirm(true);
              }}
            >
              티켓 삭제
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => (confirm ? setConfirm(false) : close())}
          >
            취소
          </button>
          <button className={confirm ? 'danger' : 'primary'} disabled={busy} type="submit">
            {busy ? '처리 중…' : confirm ? '확인' : item ? '저장' : project ? '등록' : '생성'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
