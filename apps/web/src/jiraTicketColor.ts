import type { CSSProperties } from 'react';

// 티켓 키로 색상을 재현하므로 배정 전후, 다른 브라우저, 새로고침 뒤에도 같은 색입니다.
export function jiraTicketColor(
  key?: string | null,
): (CSSProperties & { '--ticket-color': string }) | undefined {
  if (!key) return undefined;
  let seed = 0;
  for (const char of key) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  // 테마별로 같은 계열의 색을 사용하고 카드·탭·달력에 같은 값을 전달합니다.
  const colors = [
    'light-dark(#6745AD, #c6a8ff)',
    'light-dark(#008578, #6edcca)',
    'light-dark(#405BC3, #9eb4ff)',
    'light-dark(#A53E77, #f0a3cc)',
    'light-dark(#147293, #78d4f3)',
    'light-dark(#524BBB, #b6adff)',
  ];
  return { '--ticket-color': colors[seed % colors.length]! };
}
