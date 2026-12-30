// Automatic session names. What a program or a model calls a session is
// untrusted: it comes out of here as one short line of plain text, or not at all.

export const SESSION_TITLE_MAX = 48;
export const NAME_SOURCES = ['manual', 'auto', 'model'];
/** A model that writes more than this has answered instead of naming. */
const MODEL_REPLY_MAX = 72;

/** Words that say which agent runs or how it is doing, not what it works on. */
const PLACEHOLDER_WORDS = new Set((
  'agent agy amp antigravity claude cli cline code codex copilot coven cursor gemini github goose ' +
  'google grok hermes kimi oc openai openclaw opencode pi π qwen ' +
  'action chat conversation copy done idle new ready required running session starting task ' +
  'terminal thinking tmux untitled waiting working ' +
  'bash fish sh zsh'
).split(' '));

/** Programs a shell's title starts with when it shows the command it runs. */
const COMMAND = new RegExp('^(?:' + [
  'agy', 'amp', 'antigravity', 'claude', 'cline', 'codex', 'copilot', 'coven', 'cursor-agent',
  'gemini', 'goose', 'grok', 'hermes', 'kimi', 'openclaw', 'opencode', 'pi', 'qwen',
  'bash', 'dash', 'fish', 'ksh', 'nu', 'pwsh', 'sh', 'tcsh', 'zsh',
  'bun', 'bunx', 'caffeinate', 'command', 'deno', 'env', 'exec', 'nohup', 'node', 'npm', 'npx',
  'pnpm', 'python', 'python3', 'ssh', 'sudo', 'time', 'tmux', 'uv', 'uvx', 'yarn',
].join('|') + ')(?:\\s|$)', 'u');

const HOST = /^\S+@\S+|^[\w-]+(?:\.[\w-]+)*\.(?:home|internal|lan|local|localdomain)$/iu;
const PATH = /^(?:~|\.{0,2}\/|[A-Za-z]:\\)|^\S*\/\S*$/u;
/** An option, an assignment or a URL: any of them can carry a secret. */
const COMMAND_LINE = /(?:^|\s)--?[\p{L}\p{N}]|[\p{L}\p{N}_]=|:\/\//u;
const SEPARATOR = /(\s+[-–—|·•]\s+)/u;

/** One line without control, formatting or stacked combining characters. */
function plainLine(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, 4096)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '')
    .replace(/[\s\u2028\u2029]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}]/gu, '')
    .normalize('NFC')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ {2,}/gu, ' ')
    .trim();
}

function unquoted(text) {
  const quoted = /^(["'`“‘«])(.+)["'`”’»]$/u.exec(text);
  return quoted && !quoted[2].includes(quoted[1]) ? quoted[2].trim() : text;
}

function shortened(text) {
  const characters = [...text];
  if (characters.length <= SESSION_TITLE_MAX) return text;
  const cut = characters.slice(0, SESSION_TITLE_MAX - 1).join('');
  const space = cut.lastIndexOf(' ');
  return (space > cut.length / 2 ? cut.slice(0, space) : cut).trimEnd() + '…';
}

/** Whether a name says no more than which agent it is, or its number or place. */
export function isPlaceholderName(name, places = []) {
  let rest = String(name || '').toLowerCase();
  for (const place of places) {
    if (place) rest = rest.replaceAll(String(place).toLowerCase(), ' ');
  }
  return rest.split(/[^\p{L}\p{N}\p{M}]+/u)
    .every((word) => !word || /^\p{N}/u.test(word) || PLACEHOLDER_WORDS.has(word));
}

/**
 * The topic in a title an agent set for its terminal, or ''. `names` are the
 * project, folder and branch, which the row already shows.
 */
export function programTitle(raw, { names = [] } = {}) {
  // Agents put a spinner or a mark in front.
  const text = unquoted(plainLine(raw).replace(/^[\p{So}\p{M}·•∙*\s]+/u, ''));
  if (HOST.test(text) || PATH.test(text) || COMMAND.test(text) || COMMAND_LINE.test(text)) return '';
  const parts = text.split(SEPARATOR);
  while (parts.length && isPlaceholderName(parts[0], names)) parts.splice(0, 2);
  while (parts.length && isPlaceholderName(parts.at(-1), names)) parts.splice(-2, 2);
  const topic = parts.join('').trim();
  if (HOST.test(topic) || PATH.test(topic) || /^[\x20-\x7e]{0,2}$/u.test(topic)) return '';
  return shortened(topic);
}

/** The title in a model's reply, or '' when the reply is not a title. */
export function modelTitle(raw) {
  if (typeof raw !== 'string' || /\S[^\S\n]*\n\s*\S/u.test(raw)) return '';
  const text = unquoted(plainLine(raw)
    .replace(/^[#*_`\s]+|[*_`\s]+$/gu, '')
    .replace(/^title:\s*/iu, ''))
    .replace(/[.。]+$/u, '');
  if (!/[\p{L}\p{N}]/u.test(text) || [...text].length > MODEL_REPLY_MAX) return '';
  if (/^(?:I(?:['’]\w+)? |Sorry\b|Sure\b|Here(?:['’]s| is| are| you go)\b)/u.test(text)) return '';
  return shortened(text);
}

/** Who chose a saved name. Names from before this was saved count as typed. */
export function savedNameSource(saved) {
  if (NAME_SOURCES.includes(saved?.nameSource)) return saved.nameSource;
  return !saved?.name || /^session \d+$/u.test(saved.name) ? 'auto' : 'manual';
}
