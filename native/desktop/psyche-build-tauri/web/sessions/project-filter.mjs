// Which projects the sidebar lists. A filter is the list of chosen project
// folders; an empty one means every open project.

const MAX_ROOTS = 64;
const MAX_ROOT_LENGTH = 4096;

const roots = (projects) => projects.map((project) => project.root);

/** A stored filter, reduced to a bounded list of distinct paths. */
export function parseProjectFilter(value) {
  if (!Array.isArray(value)) return [];
  const paths = value.filter((root) => (
    typeof root === 'string' && root !== '' && root.length <= MAX_ROOT_LENGTH
  ));
  return [...new Set(paths)].slice(0, MAX_ROOTS);
}

/** Choosing nothing, or everything there is, is the same as not filtering. */
function settle(projects, chosen) {
  const open = roots(projects).filter((root) => chosen.includes(root));
  return open.length === projects.length ? [] : open;
}

export function filterProjects(projects, filter) {
  const chosen = projects.filter((project) => filter.includes(project.root));
  return chosen.length ? chosen : projects;
}

/** Adds the project to the chosen ones, or takes it out again. */
export function toggleProjectFilter(projects, filter, root) {
  return settle(projects, filter.includes(root)
    ? filter.filter((chosen) => chosen !== root)
    : [...filter, root]);
}

/**
 * The filter once projects closed or another one came on screen. The project on
 * the canvas is always listed. Returns the same list when nothing changed.
 */
export function syncProjectFilter(projects, filter, activeRoot, { keepClosed = false } = {}) {
  if (!filter.length) return filter;
  // A workspace that did not reopen in full may get its missing projects back
  // on the next start, so they stay chosen and only the one on screen is added.
  if (keepClosed) {
    return activeRoot && !filter.includes(activeRoot)
      ? [...filter, activeRoot].slice(-MAX_ROOTS)
      : filter;
  }
  const open = settle(projects, filter);
  const next = open.length && activeRoot && !open.includes(activeRoot)
    ? settle(projects, [...open, activeRoot])
    : open;
  return next.length === filter.length && next.every((root) => filter.includes(root)) ? filter : next;
}

/** The folder a project is in, when another open project shares its name; else ''. */
export function projectFolderHint(projects, project) {
  const sharesName = projects.some((other) => other !== project && other.name === project.name);
  return sharesName ? String(project.root).split('/').slice(-2, -1)[0] || '' : '';
}

/** What the selector says: all, or the first name and how many come with it. */
export function describeProjectFilter(projects, filter) {
  const chosen = filterProjects(projects, filter);
  if (!chosen.length) return { name: 'Add project', more: 0 };
  if (chosen.length > 1 && chosen.length === projects.length) return { name: 'All projects', more: 0 };
  return { name: chosen[0].name, more: chosen.length - 1 };
}
