export interface GitHubRepository { owner: string; name: string; ssh: boolean }
export interface ProjectSelection { root: string; needsGit: boolean; holdsProjects: boolean }
export interface CloneResult { status: 'cloned' | 'existing' | 'cancelled'; root: string | null }

export function parseRepository(text: unknown): GitHubRepository | null;
export function looksLikePath(text: unknown): boolean;
export function folderName(path: string): string;
export function displayPath(path: string, home?: string | null): string;
export function createAddProjectController(options: {
  elements: Record<string, any>;
  actions: {
    openFolder(path?: string): Promise<ProjectSelection | null>;
    setUpGit(root: string): Promise<string>;
    pickLocation(): Promise<string | null>;
    clone(repository: GitHubRepository): Promise<CloneResult>;
    cancelClone(): Promise<unknown>;
    admit(root: string): Promise<unknown>;
    blocked(): string;
    notify(message: string): void;
    display(path: string): string;
  };
  onVisibilityChange?: () => void;
}): { open(source?: string): void; isOpen(): boolean; progress(percent: number): void };
