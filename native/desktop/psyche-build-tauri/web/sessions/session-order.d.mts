export interface LocalOrderEntry {
  key: string;
  covenKey?: string | null;
}

export function sanitizeSessionOrder(value: unknown): string[];
export function reconcileSessionOrder(order: string[], sessions?: {
  local?: LocalOrderEntry[];
  coven?: string[];
  keepMissingLocal?: boolean;
  keepMissingCoven?: boolean;
}): string[];
export function moveSessionKey(
  order: string[],
  key: string,
  targetKey: string,
  after: boolean,
): string[];
export function orderSessionRows<T extends { key: string }>(rows: T[], order?: string[]): T[];
