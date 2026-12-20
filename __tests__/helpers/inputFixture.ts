import { vi } from 'vitest';
import type { PopupManager } from '../../src/services/PopupManager.js';
import type { PsychePane } from '../../src/types.js';
import type { useInputHandling } from '../../src/hooks/useInputHandling.js';

function pane(overrides: Partial<PsychePane> = {}): PsychePane {
  return {
    id: 'psyche-1',
    slug: 'thread-a',
    prompt: '',
    paneId: '%1',
    projectRoot: '/repo',
    projectName: 'Repo',
    ...overrides,
  };
}

type InputParams = Parameters<typeof useInputHandling>[0];

export function inputFixture(overrides: Partial<InputParams> = {}): InputParams {
  return {
    panes: [pane()],
    selectedIndex: 0,
    setSelectedIndex: vi.fn(),
    isCreatingPane: false,
    setIsCreatingPane: vi.fn(),
    runningCommand: false,
    isUpdating: false,
    isLoading: false,
    ignoreInput: false,
    isDevMode: false,
    quitConfirmMode: false,
    setQuitConfirmMode: vi.fn(),
    showCommandPrompt: null,
    setShowCommandPrompt: vi.fn(),
    commandInput: '',
    setCommandInput: vi.fn(),
    showFileCopyPrompt: false,
    setShowFileCopyPrompt: vi.fn(),
    currentCommandType: null,
    setCurrentCommandType: vi.fn(),
    projectSettings: {},
    saveSettings: vi.fn(),
    settingsManager: {},
    // Only the methods this test exercises; PopupManager has ~29 members.
    popupManager: {
      launchKebabMenuPopup: vi.fn(async () => null),
      launchSettingsPopup: vi.fn(async () => null),
    } as unknown as PopupManager,
    actionSystem: {
      actionState: {},
      executeAction: vi.fn(),
      executeCallback: vi.fn(),
      clearDialog: vi.fn(),
      clearStatus: vi.fn(),
      setActionState: vi.fn(),
    },
    controlPaneId: '%0',
    trackProjectActivity: async (work) => await work(),
    setStatusMessage: vi.fn(),
    copyNonGitFiles: vi.fn(),
    runCommandInternal: vi.fn(),
    handlePaneCreationWithAgent: vi.fn(),
    openRitual: vi.fn(),
    handleCreateChildWorktree: vi.fn(),
    handleReopenWorktree: vi.fn(),
    setDevSourceFromPane: vi.fn(),
    refreshPsycheSettings: vi.fn(),
    savePanes: vi.fn(),
    sidebarProjects: [{ projectRoot: '/repo', projectName: 'Repo' }],
    saveSidebarProjects: vi.fn(async (projects) => projects),
    loadPanes: vi.fn(),
    cleanExit: vi.fn(),
    getAvailableAgentsForProject: vi.fn(() => []),
    panesFile: '/tmp/psyche.config.json',
    projectRoot: '/repo',
    projectActionItems: [],
    findCardInDirection: vi.fn(() => null),
    ...overrides,
  };
}
