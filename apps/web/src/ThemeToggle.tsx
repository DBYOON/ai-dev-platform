import { useEffect, useState } from 'react';

const preferenceKey = 'ai-dashboard.theme';
type Theme = 'light' | 'dark';

function readTheme(): Theme {
  try {
    return localStorage.getItem(preferenceKey) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute(
      'content',
      getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim(),
    );
}

// 인증 상태를 복원하는 중에도 저장된 테마로 첫 화면을 그립니다.
export function initializeTheme() {
  applyTheme(readTheme());
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key !== preferenceKey && event.key !== null) return;
      const next = readTheme();
      applyTheme(next);
      setTheme(next);
    }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const dark = theme === 'dark';
  function toggle() {
    const next = dark ? 'light' : 'dark';
    applyTheme(next);
    setTheme(next);
    try {
      localStorage.setItem(preferenceKey, next);
    } catch {
      // 저장소가 차단된 브라우저에서도 현재 화면의 테마 전환은 지원합니다.
    }
  }
  return (
    <button
      type="button"
      className="themeToggle"
      aria-label={dark ? '라이트 모드' : '다크 모드'}
      onClick={toggle}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {dark ? (
          <>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
          </>
        ) : (
          <path d="M20.5 14A8.8 8.8 0 0 1 10 3.5 8.8 8.8 0 1 0 20.5 14Z" />
        )}
      </svg>
    </button>
  );
}
