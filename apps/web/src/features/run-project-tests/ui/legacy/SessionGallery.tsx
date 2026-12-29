import { useEffect, useState } from 'react';
import type { VerificationRun } from '@ai/contracts';
import { api } from '@/shared/api';

export function SessionGallery({ session, token }: { session: string; token: string }) {
  const [images, setImages] = useState<{ src: string; label: string }[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const path = '/sessions/' + session;
    // 일반 캡처와 변경 검증 증거를 현재 세션 ID 안에서 함께 조회합니다.
    Promise.all([
      api<{ id: string; device: string; at: number }[]>(path + '/captures', token),
      api<VerificationRun[]>(path + '/verifications', token),
    ])
      .then(([captures, runs]) => {
        const items = captures.map((c) => ({
          src: '/api/v1' + path + '/captures/' + c.id + '/image',
          label: c.device + ' · 화면 캡처',
          at: c.at,
        }));
        for (const run of runs)
          for (const view of run.views)
            if (view.image)
              items.push({
                src: '/api/v1' + path + '/verifications/images/' + view.image,
                label: run.title + ' · ' + view.device + ' · ' + view.side,
                at: run.at,
              });
        if (active) setImages(items.sort((a, b) => b.at - a.at));
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [session, token]);
  if (error) return <p role="alert">{error}</p>;
  if (!images?.length)
    return (
      <p className="railEmpty">
        {images ? '이 세션에 저장된 캡처가 없습니다.' : '캡처를 불러오는 중…'}
      </p>
    );
  return (
    <div className="sessionGallery">
      {images.map((i) => (
        <a key={i.src} href={i.src} target="_blank" rel="noreferrer">
          <img loading="lazy" src={i.src} alt={i.label} />
          {i.label}
        </a>
      ))}
    </div>
  );
}
