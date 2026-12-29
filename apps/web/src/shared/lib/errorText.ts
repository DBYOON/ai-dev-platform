export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '연결을 확인하세요.';
