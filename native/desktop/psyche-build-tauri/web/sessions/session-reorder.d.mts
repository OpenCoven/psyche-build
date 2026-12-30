export interface ReorderRow {
  key: string;
  classList: { toggle(name: string, force: boolean): unknown };
  getBoundingClientRect(): { top: number; height: number };
}

export interface SessionReorder {
  /** Put the drag marks back after the list re-rendered. */
  paint(): void;
  press(
    event: {
      pointerId: number;
      button: number;
      pointerType?: string;
      clientX: number;
      clientY: number;
    },
    row: { projectId: string; key: string },
  ): void;
}

export function createSessionReorder(options: {
  list: unknown;
  view: unknown;
  rowsOf(projectId: string): ReorderRow[];
  move(projectId: string, key: string, targetKey: string, after: boolean): void;
}): SessionReorder;
