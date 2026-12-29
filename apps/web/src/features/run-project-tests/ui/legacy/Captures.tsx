import { useEffect, useState } from 'react';
import { api } from '@/shared/api';
type Capture = { id: string; at: number; url: string; device: string };
export function Captures({ session, token }: { session: string; token: string }) {
  const path = '/sessions/' + session + '/captures';
  const [list, setList] = useState<Capture[]>([]),
    [url, setUrl] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    api<Capture[]>(path, token)
      .then((rows) => {
        if (active) setList(rows);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [path, token, revision]);
  const [comparison, setComparison] = useState('');
  const selected = list.find((c) => c.id === comparison);
  const previous =
    selected &&
    list.find((c) => c.at < selected.at && c.device === selected.device && c.url === selected.url);
  const visible = selected ? (previous ? [previous, selected] : [selected]) : list;
  return (
    <section>
      <h3>화면 캡처</h3>
      <form
        className="capture-controls"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await api(path, token, 'POST', { url });
            refresh((v) => v + 1);
          } catch (e) {
            setError(String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="url"
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-label="캡처 대상 URL"
          placeholder="http://127.0.0.1:3000"
        />
        <button disabled={busy}>{busy ? '캡처 중…' : '데스크톱·모바일 캡처'}</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {list.length > 0 && (
        <label>
          이전 결과와 비교{' '}
          <select value={comparison} onChange={(e) => setComparison(e.target.value)}>
            <option value="">전체 캡처</option>
            {list.map((c) => (
              <option key={c.id} value={c.id}>
                {c.device} · {new Date(c.at).toLocaleString()} · {c.url}
              </option>
            ))}
          </select>
        </label>
      )}
      {selected && !previous && <p>같은 주소와 화면 크기의 이전 캡처가 없습니다.</p>}
      <div className="capture-gallery">
        {visible.map((c) => (
          <figure key={c.id}>
            <a href={'/api/v1' + path + '/' + c.id + '/image'} target="_blank" rel="noreferrer">
              <img
                loading="lazy"
                alt={c.device + ' 화면'}
                src={'/api/v1' + path + '/' + c.id + '/image'}
              />
            </a>
            <figcaption>
              {c.device} · {new Date(c.at).toLocaleString()} · {c.url}
            </figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}
