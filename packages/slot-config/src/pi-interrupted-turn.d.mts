export const LOCAL_PI_PROVIDERS: string[];
export const UNMETERED_TURNS_ONLY: string;
export function piInterruptedTurn(
  message: object,
  provider: string | null,
): 'empty' | 'partial' | null;
