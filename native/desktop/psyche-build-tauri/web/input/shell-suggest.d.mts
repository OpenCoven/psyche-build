export interface ShellHistoryEntry {
  line: string;
  cwd: string;
}

export interface ShellHistory {
  entries: ShellHistoryEntry[];
  add(line: string, cwd: string): boolean;
}

export type CompletionRequest =
  | { kind: 'command'; prefix: string }
  | { kind: 'subcommand'; command: string; prefix: string }
  | { kind: 'script'; command: string; prefix: string; scriptsOnly: boolean }
  | { kind: 'path'; directory: string; prefix: string; directoriesOnly: boolean };

export interface Completion {
  text: string;
  count: number;
}

export interface ScreenLine {
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export const COMMANDS: readonly string[];
export const SUBCOMMANDS: Readonly<Record<string, string[]>>;
export function isRiskyLine(line: string): boolean;
export function isTerminalReport(data: string): boolean;
export function looksSecret(line: string): boolean;
export function createShellHistory(limit?: number): ShellHistory;
export function historySuggestion(entries: ShellHistoryEntry[], typed: string, cwd: string): string;
export function splitTyped(typed: string): { words: string[]; current: string } | null;
export function escapeShellWord(text: string): string;
export function joinPath(base: string, relative: string): string;
export function completionRequest(typed: string, cwd: string): CompletionRequest | null;
export function completeFromEntries(
  entries: Array<{ name: string; isDir: boolean }>,
  request: { prefix: string; directoriesOnly?: boolean },
): Completion;
export function completeFromWords(words: readonly string[], prefix: string): Completion;
export function packageScripts(text: string): string[];
export function nextWord(text: string): string;
export function isPlainText(text: string): boolean;
export function typedAtPrompt(options: {
  anchor: { x: number; y: number } | null;
  cursorX: number;
  cursorY: number;
  line: ScreenLine | undefined;
  cols: number;
}): string | null;
export function roomAfterCursor(line: ScreenLine, cursorX: number, cols: number): number;
