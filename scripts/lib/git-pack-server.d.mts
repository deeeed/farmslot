export interface GitPackServer {
  /** `https://localhost:<port>`; repositories are addressed as `<url>/<owner>/<name>.git`. */
  url: string;
  /** Makes Git trust the throwaway certificate. */
  env: { GIT_SSL_CAINFO: string };
  requests(): string[];
  stop(): Promise<void>;
}

export function startGitPackServer(root: string, scratch: string): Promise<GitPackServer>;
