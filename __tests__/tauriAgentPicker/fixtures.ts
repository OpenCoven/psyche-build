import { readShellFunction } from '../tauriMainHarness.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = process.cwd();
export const mainJs = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/main.js'),
  'utf8',
);
export const indexHtml = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/index.html'),
  'utf8',
);
export const stylesCss = readFileSync(
  join(repoRoot, 'native/desktop/psyche-build-tauri/web/styles.css'),
  'utf8',
);

export function functionSource(name: string) {
  return readShellFunction(mainJs, name);
}

export function compileFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown>,
) {
  const invoke = dependencies.invoke as
    | ((command: string, args: Record<string, unknown>) => Promise<unknown>)
    | undefined;
  const resolvedDependencies = {
    createNativeSessionForThread: (thread: Record<string, any>) => (
      invoke
        ? invoke('native_session_create', {
          request: {
            id: thread.id,
            launchKind: thread.launch?.launchKind,
            covenSessionId: thread.launch?.covenSessionId,
          },
        })
        : Promise.resolve()
    ),
    ...dependencies,
  };
  const names = Object.keys(resolvedDependencies);
  const values = Object.values(resolvedDependencies);
  return Function(...names, `"use strict"; return (${source});`)(...values) as T;
}

export type LaunchProject = {
  id: string;
  root: string;
  name?: string;
  closing?: boolean;
};
