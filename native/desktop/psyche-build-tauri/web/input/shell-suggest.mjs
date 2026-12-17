// Ghost text for a shell at its prompt: what you ran here before, files and
// folders, package scripts, and common subcommands. Everything here is pure; the
// page reads the screen, lists folders and draws the suggestion.

// Lines the app never offers to run again: they delete, overwrite or force.
const RISKY_COMMAND = /^\s*(?:(?:sudo|doas|rm|rmdir|dd|mkfs\S*|shred|truncate|shutdown|reboot|halt|kill|killall|pkill)\b|git\s+(?:reset\s+--hard|clean|checkout\s+--?(?:\s|$)|restore|branch\s+-D|stash\s+(?:drop|clear)|push\b.*(?:\s-f\b|--force))|(?:chmod|chown)\s+-R)/;
// `> file` replaces the file; `>>`, `2>&1` and `2>/dev/null` don't lose anything.
const OVERWRITE = /(?:^|[^>&0-9])>(?![>&])/;
// What a terminal sends without a key being pressed: focus changes, mouse
// reports, and answers to the program's questions. Each part can match only
// one way, so a long paste is read in one pass.
const TERMINAL_REPORT = /^(?:\x1b\[(?:I|O|<[\d;]+[Mm]|M[\s\S]{3}|\??[\d;]*[Rcny]|\d+(?:;\d+){1,2}t)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;
// Lines that look like they carry a credential are not remembered at all.
const SECRET = /pass(?:word|wd)?\b|secret|token|api[_-]?key|bearer|authorization|private[_-]?key|credential|\b(?:AKIA|ASIA)[A-Z0-9]{8}|\b(?:ghp|gho|ghs|github_pat|glpat|xox[abp])[-_][A-Za-z0-9]|\bsk-[A-Za-z0-9]{8}|=\S{24,}/i;
// Keys a shell acts on, such as moving the cursor, cutting or running the line,
// and characters that hide or reorder text on screen. A name holding any of
// them could type more than it shows, so it is never offered.
const UNPLAIN = /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2069\ufeff]/;
const SPECIAL = /[\s'"\\$`&;|<>()!*?[\]{}#~=%^,]/g;
const NOISE = new Set(['node_modules', 'target', 'dist', 'build', '.git', '.next', '.turbo', 'coverage', '__pycache__', '.venv']);
const DIRECTORY_COMMANDS = new Set(['cd', 'pushd', 'z']);
const PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn', 'bun']);

// The first word, at least two letters in. Common and harmless ones only.
export const COMMANDS = Object.freeze([
  'git', 'cd', 'ls', 'pnpm', 'npm', 'npx', 'cargo', 'claude', 'codex', 'coven', 'code', 'cat',
  'make', 'docker', 'python3', 'node', 'open', 'mkdir', 'grep', 'rg', 'touch', 'tmux', 'brew',
  'gh', 'curl', 'echo', 'clear', 'yarn', 'bun', 'go', 'uv', 'just', 'less', 'head', 'tail',
  'opencode', 'gemini', 'copilot', 'grok', 'agy', 'hermes', 'openclaw', 'vim', 'nvim', 'which',
]);
export const SUBCOMMANDS = Object.freeze({
  git: ['status', 'switch', 'checkout', 'commit', 'pull', 'push', 'fetch', 'diff', 'log', 'add',
    'branch', 'stash', 'rebase', 'merge', 'worktree', 'show', 'remote', 'clone', 'init', 'tag',
    'cherry-pick', 'blame', 'grep'],
  cargo: ['build', 'check', 'test', 'run', 'fmt', 'clippy', 'add', 'update', 'doc', 'bench', 'tree'],
  pnpm: ['install', 'run', 'add', 'test', 'build', 'dev', 'exec', 'dlx', 'update', 'typecheck', 'lint'],
  npm: ['install', 'run', 'test', 'ci', 'exec', 'init', 'update', 'outdated', 'publish'],
  yarn: ['install', 'run', 'add', 'test', 'build', 'dev'],
  bun: ['install', 'run', 'add', 'test', 'build', 'dev', 'x'],
  gh: ['pr', 'issue', 'run', 'repo', 'auth', 'api', 'release', 'workflow'],
  docker: ['ps', 'compose', 'build', 'run', 'exec', 'logs', 'images', 'pull'],
});

export function isRiskyLine(line) {
  const text = String(line);
  return OVERWRITE.test(text) || text.split(/[;&|]+/).some((command) => RISKY_COMMAND.test(command));
}

export function isTerminalReport(data) {
  return TERMINAL_REPORT.test(String(data));
}

export function looksSecret(line) {
  return SECRET.test(String(line));
}

/** Lines run in this app, newest first. Kept in memory only, never saved. */
export function createShellHistory(limit = 300) {
  const entries = [];
  return {
    entries,
    add(line, cwd) {
      const text = String(line || '');
      // A leading space is the shell's own way to keep a line out of history.
      if (!text.trim() || /^\s/.test(text) || text.length > 500 || looksSecret(text)) return false;
      const index = entries.findIndex((entry) => entry.line === text);
      if (index !== -1) entries.splice(index, 1);
      entries.unshift({ line: text, cwd: cwd || '' });
      entries.length = Math.min(entries.length, limit);
      return true;
    },
  };
}

/** The rest of the newest earlier line that starts with what is typed, from here first. */
export function historySuggestion(entries, typed, cwd) {
  if (!typed.trim()) return '';
  let elsewhere = '';
  for (const entry of entries) {
    if (entry.line.length <= typed.length || !entry.line.startsWith(typed) || isRiskyLine(entry.line)) continue;
    if (entry.cwd === cwd) return entry.line.slice(typed.length);
    elsewhere ||= entry.line.slice(typed.length);
  }
  return elsewhere;
}

/**
 * The words typed so far, as the shell would read them, and the one being typed.
 * Null inside quotes, where the app leaves completion to the shell.
 */
export function splitTyped(typed) {
  const words = [];
  let word = '';
  let quote = '';
  for (let index = 0; index < typed.length; index += 1) {
    const char = typed[index];
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '\\' && index + 1 < typed.length) {
      index += 1;
      word += typed[index];
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (word) words.push(word);
      word = '';
    } else if (char === ';' || char === '|' || char === '&') {
      // A new command starts after these.
      words.length = 0;
      word = '';
    } else {
      word += char;
    }
  }
  if (quote || typed.endsWith('\\')) return null;
  return { words, current: word };
}

export function escapeShellWord(text) {
  return String(text).replace(SPECIAL, (char) => `\\${char}`);
}

/** `a/./b/../c` is `a/c`; climbing above the start keeps the leading `..`. */
export function joinPath(base, relative) {
  const absolute = relative.startsWith('/');
  const parts = [];
  for (const part of `${absolute ? '' : base}/${relative}`.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** What to complete next, and from where. */
export function completionRequest(typed, cwd) {
  const split = splitTyped(typed);
  if (!split) return null;
  const { words, current } = split;
  // `NODE_ENV=test pnpm …`: the command comes after the settings.
  while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  const command = words[0] || '';
  if (!words.length) {
    if (current.includes('/')) return pathRequest(current, cwd, false);
    return current.length >= 2 ? { kind: 'command', prefix: current } : null;
  }
  if (PACKAGE_MANAGERS.has(command) && (words.length === 1 || (words.length === 2 && words[1] === 'run'))) {
    return { kind: 'script', command, prefix: current, scriptsOnly: words.length === 2 };
  }
  if (SUBCOMMANDS[command] && words.length === 1) {
    return current ? { kind: 'subcommand', command, prefix: current } : null;
  }
  if (!current || current.startsWith('-') || current.startsWith('~') || current.includes('=')) return null;
  return pathRequest(current, cwd, DIRECTORY_COMMANDS.has(command));
}

function pathRequest(current, cwd, directoriesOnly) {
  if (!cwd) return null;
  const slash = current.lastIndexOf('/');
  const folder = slash === -1 ? '' : current.slice(0, slash + 1);
  return {
    kind: 'path',
    directory: folder ? joinPath(cwd, folder) : cwd,
    prefix: current.slice(slash + 1),
    directoriesOnly,
  };
}

/**
 * The rest of the first entry the prefix names, escaped for the shell, a folder
 * with its slash. `count` says how many fit, which decides what Tab does.
 */
/** Whether text reaches a shell as exactly what it shows. */
export function isPlainText(text) {
  return typeof text === 'string' && !UNPLAIN.test(text);
}

export function completeFromEntries(entries, request) {
  const { prefix } = request;
  const fits = entries.filter((entry) => (
    isPlainText(entry.name) &&
    entry.name.length > prefix.length &&
    entry.name.startsWith(prefix) &&
    (prefix.startsWith('.') || !entry.name.startsWith('.')) &&
    (!request.directoriesOnly || entry.isDir)
  ));
  if (!fits.length) return { text: '', count: 0 };
  const ordered = [...fits].sort((a, b) => Number(NOISE.has(a.name)) - Number(NOISE.has(b.name)));
  const first = ordered[0];
  return {
    text: escapeShellWord(first.name.slice(prefix.length)) + (first.isDir ? '/' : ''),
    count: fits.length,
  };
}

export function completeFromWords(words, prefix) {
  const fits = words.filter((word) => word.length > prefix.length && word.startsWith(prefix));
  return { text: fits.length ? fits[0].slice(prefix.length) : '', count: fits.length };
}

/** Script names from a package.json, or none if it can't be read. */
export function packageScripts(text) {
  try {
    const scripts = JSON.parse(text).scripts;
    if (!scripts || typeof scripts !== 'object') return [];
    return Object.keys(scripts).filter((name) => /^[\w:.@/-]{1,80}$/.test(name)).slice(0, 200);
  } catch (_) {
    return [];
  }
}

/** One word of a suggestion, with the space or slash that ends it. */
export function nextWord(text) {
  const match = /^\s*[^\s/]*[\s/]?/.exec(text);
  return match ? match[0] : '';
}

/**
 * What is typed at the prompt: the screen between where the prompt ended and the
 * cursor. Null when there's no telling, as when the line wrapped or the shell
 * draws something after the cursor (its own suggestion, say).
 */
export function typedAtPrompt({ anchor, cursorX, cursorY, line, cols }) {
  if (!anchor || anchor.y !== cursorY || cursorX < anchor.x || !line) return null;
  const after = line.translateToString(false, cursorX, Math.min(cols, cursorX + 2));
  if (after.trim()) return null;
  return line.translateToString(false, anchor.x, cursorX);
}

/** Room for the suggestion: up to anything drawn further right, like a right prompt. */
export function roomAfterCursor(line, cursorX, cols) {
  const rest = line.translateToString(false, cursorX, cols);
  const ink = rest.search(/\S/);
  return ink === -1 ? cols - cursorX : Math.max(0, ink - 1);
}
