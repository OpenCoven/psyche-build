type FunctionSource = (name: string) => string;

function compileExtractedFunction<T extends (...args: never[]) => unknown>(
  source: string,
  dependencies: Record<string, unknown>,
) {
  return Function(
    ...Object.keys(dependencies),
    `"use strict"; return (${source});`,
  )(...Object.values(dependencies)) as T;
}

export function withFilesScopeSelectionHelper(
  functionSource: FunctionSource,
  dependencies: Record<string, unknown>,
) {
  const syncFilesPanelScope = compileExtractedFunction<() => unknown>(
    functionSource('syncFilesPanelScope'),
    {
      invalidateFilesPanelRender:
        dependencies.invalidateFilesPanelRender ?? (() => 0),
      sidebarView: dependencies.sidebarView ?? 'sessions',
      renderFilesPanel: dependencies.renderFilesPanel ?? (() => false),
    },
  );
  const assignSelectedWorktreePath = compileExtractedFunction<
    (project: Record<string, unknown> | null, worktreePath: string) => boolean
  >(functionSource('assignSelectedWorktreePath'), {
    state: dependencies.state ?? { activeProjectId: null },
    syncFilesPanelScope,
  });

  return {
    ...dependencies,
    assignSelectedWorktreePath,
  };
}

// Legacy shell tests execute selected declarations with injected dependencies.
// This counts braces and only works for balanced function text. New feature
// tests should import the production module directly.
export function readShellFunction(mainJs: string, name: string) {
  const asyncStart = mainJs.indexOf(`async function ${name}(`);
  const syncStart = mainJs.indexOf(`function ${name}(`);
  const start = asyncStart === -1 ? syncStart : asyncStart;
  if (start === -1) throw new Error(`missing function ${name}`);
  const bodyStart = mainJs.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < mainJs.length; index += 1) {
    if (mainJs[index] === '{') depth += 1;
    if (mainJs[index] === '}') depth -= 1;
    if (depth === 0) return mainJs.slice(start, index + 1);
  }
  throw new Error(`unterminated function ${name}`);
}
