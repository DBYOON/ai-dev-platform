import { useState } from 'react';
import type { VerificationPreview } from '@ai/contracts';
import { api } from '@/shared/api';

export function VerificationPicker({
  url,
  path,
  token,
  clicks,
  onPick,
  caption,
}: {
  url: string;
  path: string;
  token: string;
  clicks: string[];
  caption?: string;
  onPick: (selector: string, label: string) => void;
}) {
  const [preview, setPreview] = useState<VerificationPreview | null>(null);
  const [choices, setChoices] = useState<VerificationPreview['elements']>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load(offset: number) {
    setBusy(true);
    setError('');
    setChoices([]);
    try {
      setPreview(
        await api<VerificationPreview>(path + '/preview', token, 'POST', { url, offset, clicks }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <button
        type="button"
        disabled={!url || busy}
        onClick={() => (preview ? setPreview(null) : void load(0))}
      >
        {busy ? '불러오는 중…' : preview ? '미리보기 닫기' : (caption ?? '미리보기에서 대상 선택')}
      </button>
      {error && <p role="alert">{error}</p>}
      {preview && (
        <div>
          <p>화면을 클릭한 뒤 검사할 요소 또는 그 요소를 포함한 영역을 선택하세요.</p>
          <img
            alt="검증 대상 선택용 미리보기"
            style={{ width: '100%', cursor: 'crosshair' }}
            src={'data:image/jpeg;base64,' + preview.image}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const x = ((e.clientX - rect.left) * 1440) / rect.width,
                y = ((e.clientY - rect.top) * 900) / rect.height;
              setChoices(
                preview.elements
                  .filter((b) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height)
                  .sort((a, b) => a.width * a.height - b.width * b.height),
              );
            }}
          />
          {choices.map((b) => (
            <button
              key={b.selector}
              type="button"
              onClick={() => {
                onPick(b.selector, b.label);
                setPreview(null);
                setChoices([]);
              }}
            >
              {b.label}
            </button>
          ))}
          <button
            type="button"
            disabled={busy || preview.offset === 0}
            onClick={() => void load(Math.max(0, preview.offset - 800))}
          >
            위 영역
          </button>
          <button
            type="button"
            disabled={busy || !preview.more}
            onClick={() => void load(preview.offset + 800)}
          >
            아래 영역
          </button>
        </div>
      )}
    </div>
  );
}
