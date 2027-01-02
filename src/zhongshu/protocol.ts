/** Portable CLI contract. Conversation IDs are Zhongshu IDs. Native IDs never address a search target. */
export const HISTORY_PROTOCOL = 1;
export const HISTORY_PATH = '/history/v1';
export type Caller = { harness: 'codex' | 'dsh'; session: string };
export type Role = 'user' | 'assistant';
export type Query =
  | { action: 'list'; days: number; limit: number; title?: string; archived: boolean }
  | { action: 'find'; days: number; limit: number; terms: string[]; conversation?: string; role?: Role; archived: boolean }
  | { action: 'read'; conversation: string; mode: 'around' | 'before' | 'after' | 'latest'; anchor?: string; role?: Role;
      before: number; after: number; limit: number; offset?: number; archived: boolean };
export type Continue = { action: Query['action']; cursor: string };
export type Source = {
  id: string; title: string; harness: Caller['harness']; lastActivity: string; forkOf?: string;
};
export type Passage = {
  anchor: string; role: Role; at?: string; confirmedAt?: string; text: string;
  /** In a search only: human messages already seen between this hit and the native tip. */
  laterUsers?: number;
  /** A last mention may merely repeat the question. Older pages have not necessarily been read. */
  mayHaveEarlierUsers?: boolean;
  /** Unicode code points within this message, end exclusive. */
  start: number; end: number; length: number;
};
export type Result = {
  action: Query['action'];
  scope: { archived: boolean; activeSince?: string; role?: Role };
  sources: (Source & { messages?: Passage[] })[];
  coverage: {
    checked: number; pages: number; unavailable: string[]; partial: string[];
    /** True only when a requested window extended beyond the bounded scan. */
    windowIncomplete?: boolean;
  };
  next?: string;
};
