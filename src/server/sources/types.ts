import type { Filter } from '../../shared/filters.ts';
import type { LinkedinBlock, LinkedinState } from '../../shared/types.ts';

export interface RawPublication {
  externalId: string;
  url: string;
  title: string;
  company: string | null;
  description: string;
  publishedAt: string | null;
  hints?: Record<string, unknown> | null;
}

export interface TitleCard {
  externalId: string;
  title: string;
  company: string | null;
  url: string | null;
}

export interface FetchContext {
  isKnown(externalId: string): boolean;
  isSeen(externalId: string): boolean;
  markSeen(externalIds: string[]): void;
  firstRun: boolean;
  screenTitles(cards: TitleCard[], limit: number): Promise<TitleCard[]>;
  restoredCards(): TitleCard[];
}

export type FilterPreview =
  | { cards: TitleCard[]; truncated: boolean }
  | { error: string };

export interface SourceModule {
  id: string;
  name: string;
  fetch(context: FetchContext): Promise<RawPublication[]>;
  prefilter?: boolean;
  blocked?(): LinkedinBlock | null;
  warning?(): string | null;
  state?(): LinkedinState;
  openLoginWindow?(onLoggedIn: () => void): Promise<void>;
  probe?(): Promise<string>;
  preview?(filters: Filter[], emit: (filterId: string, preview: FilterPreview) => void): Promise<void>;
}
