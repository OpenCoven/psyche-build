export interface FilterableProject {
  readonly name: string;
  readonly root: string;
}

export declare function parseProjectFilter(value: unknown): string[];
export declare function filterProjects<T extends FilterableProject>(projects: readonly T[], filter: readonly string[]): readonly T[];
export declare function toggleProjectFilter(projects: readonly FilterableProject[], filter: readonly string[], root: string): string[];
export declare function syncProjectFilter(projects: readonly FilterableProject[], filter: readonly string[], activeRoot?: string | null, options?: { keepClosed?: boolean }): readonly string[];
export declare function describeProjectFilter(projects: readonly FilterableProject[], filter: readonly string[]): { name: string; more: number };
export declare function projectFolderHint(projects: readonly FilterableProject[], project: FilterableProject): string;
