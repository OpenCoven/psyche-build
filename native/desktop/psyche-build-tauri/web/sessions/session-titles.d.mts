export type NameSource = 'manual' | 'auto' | 'model';
export const SESSION_TITLE_MAX: number;
export const NAME_SOURCES: NameSource[];
export function isPlaceholderName(name: unknown, places?: Array<string | null | undefined>): boolean;
export function programTitle(raw: unknown, options?: { names?: Array<string | null | undefined> }): string;
export function modelTitle(raw: unknown): string;
export function savedNameSource(saved: { name?: string; nameSource?: unknown } | null | undefined): NameSource;
