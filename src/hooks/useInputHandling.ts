import { useEffect, useRef, type Dispatch, type SetStateAction } from "react"
import path from "path"
import { cardDirection, editColonCommand } from "./inputModes.js"
import { useInput } from "ink"
import type { PairBannerState } from "../components/ui/PairBanner.js"
import { runPairAction } from "../actions/implementations/pairAction.js"
import { runDevicesAction } from "../actions/implementations/devicesAction.js"
import type { PsychePane, SavePanes, SidebarProject } from "../types.js"
import type { TrackProjectActivity } from "../types/activity.js"
import { StateManager } from "../shared/StateManager.js"
import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import { isPaneAction, PaneAction, TOGGLE_PANE_VISIBILITY_ACTION } from "../actions/index.js"
import { getMainBranch } from "../utils/git.js"
import { getResumableBranches, type ResumableBranchCandidate } from "../utils/resumeBranches.js"
import { enforceControlPaneSize } from "../utils/tmux.js"
import { SIDEBAR_WIDTH } from "../utils/layoutManager.js"
import { suggestCommand } from "../utils/commands.js"
import type { PopupManager } from "../services/PopupManager.js"
import { getPaneProjectRoot } from "../utils/paneProject.js"
import { getPaneDisplayName } from "../utils/paneTitle.js"
import {
  buildProjectActionLayout,
  getProjectActionByIndex,
  type ProjectActionItem,
} from "../utils/projectActions.js"
import type { AgentName } from "../utils/agentLaunch.js"
import {
  setSidebarProjectColorThemeSettingValue,
  sameSidebarProjectRoot,
  SIDEBAR_PROJECT_COLOR_THEME_SETTING_KEY,
} from "../utils/sidebarProjects.js"
import {
  drainRemotePaneActions,
  getCurrentTmuxSessionName,
  type RemotePaneActionShortcut,
} from "../utils/remotePaneActions.js"
import { DEFAULT_COLOR_THEME_SETTING_KEY, SettingsManager } from "../utils/settingsManager.js"
import { type RitualDefinition } from "../utils/rituals.js"
import { syncPaneColorThemes } from "../utils/paneColors.js"
import {
  isPrimaryMousePress,
  parseSgrMouseEvent,
  resolveSidebarMouseTarget,
  type SidebarMouseTarget,
} from "../utils/sidebarMouse.js"
import { SIDE_PANEL_COLLAPSED_WIDTH } from "../utils/sidePanel.js"
import { type InlineRenameState } from "../utils/inlineRename.js"
import { type CovenSessionsLoadState } from "../utils/covenSessions.js"
import { isDesktopUsePane, type DesktopUseQuickAction } from "../utils/covenDesktopUse.js"
import { createProjectSelectionActions } from "./inputProjectSelection.js"
import { createPaneLaunchActions } from "./inputPaneLaunch.js"
import { createInlineRenameActions } from "./inputInlineRename.js"
import { createRitualMenuActions } from "./inputRitualMenu.js"
import { createPaneVisibilityActions } from "./inputPaneVisibility.js"
import { createAgentAttachmentActions } from "./inputAgentAttachment.js"

// Type for the action system returned by useActionSystem hook
interface ActionSystem {
  actionState: any
  executeAction: (actionId: any, pane: PsychePane, params?: any) => Promise<void>
  executeCallback: (callback: (() => Promise<any>) | null, options?: { showProgress?: boolean; progressMessage?: string }) => Promise<void>
  clearDialog: (dialogType: any) => void
  clearStatus: () => void
  setActionState: (state: any) => void
}

export interface UseInputHandlingParams {
  // State
  panes: PsychePane[]
  selectedIndex: number
  setSelectedIndex: (index: number) => void
  isCreatingPane: boolean
  setIsCreatingPane: (value: boolean) => void
  runningCommand: boolean
  isUpdating: boolean
  isLoading: boolean
  ignoreInput: boolean
  isDevMode: boolean
  quitConfirmMode: boolean
  setQuitConfirmMode: (value: boolean) => void

  // Dialog state
  showCommandPrompt: "test" | "dev" | null
  setShowCommandPrompt: (value: "test" | "dev" | null) => void
  commandInput: string
  setCommandInput: (value: string) => void
  showFileCopyPrompt: boolean
  setShowFileCopyPrompt: (value: boolean) => void
  currentCommandType: "test" | "dev" | null
  setCurrentCommandType: (value: "test" | "dev" | null) => void

  // Settings
  projectSettings: any
  saveSettings: (settings: any) => Promise<void>
  settingsManager: any
  refreshPsycheSettings: (projectRoot?: string) => void

  // Services
  popupManager: PopupManager
  actionSystem: ActionSystem
  controlPaneId: string | undefined
  trackProjectActivity: TrackProjectActivity

  // Callbacks
  setStatusMessage: (message: string) => void
  copyNonGitFiles: (worktreePath: string, sourceProjectRoot?: string) => Promise<void>
  runCommandInternal: (type: "test" | "dev", pane: PsychePane) => Promise<void>
  handlePaneCreationWithAgent: (prompt: string, targetProjectRoot?: string) => Promise<void>
  openRitual: (ritual: RitualDefinition, activeProjectRoot?: string) => Promise<void>
  handleCreateChildWorktree: (pane: PsychePane) => Promise<void>
  handleReopenWorktree: (
    candidate: ResumableBranchCandidate,
    targetProjectRoot?: string
  ) => Promise<void>
  setDevSourceFromPane: (pane: PsychePane) => Promise<void>
  savePanes: SavePanes
  sidebarProjects: SidebarProject[]
  saveSidebarProjects: (projects: SidebarProject[]) => Promise<SidebarProject[]>
  loadPanes: () => Promise<void>
  cleanExit: () => void

  // Agent info
  getAvailableAgentsForProject: (projectRoot?: string) => AgentName[]
  panesFile: string

  // Project info
  projectRoot: string
  projectActionItems: ProjectActionItem[]
  covenSessionsState?: CovenSessionsLoadState
  completeStartupPrimer?: (outcome: "dismissed" | "completed-first-action") => void
  showStartupPrimer?: boolean
  inlineRename?: InlineRenameState | null
  setInlineRename?: Dispatch<SetStateAction<InlineRenameState | null>>

  // Navigation
  findCardInDirection: (currentIndex: number, direction: "up" | "down" | "left" | "right") => number | null

  // Bridge daemon (optional, progressive enhancement)
  bridgeDaemon?: any
  showPairBanner?: (opts: PairBannerState) => void
  sidePanelCollapsed?: boolean
  sidePanelWidth?: number
  onToggleSidePanel?: () => void
}

const SIDEBAR_DOUBLE_CLICK_INTERVAL_MS = 800

export function useInputHandling(params: UseInputHandlingParams) {
  const {
    panes,
    selectedIndex,
    setSelectedIndex,
    isCreatingPane,
    runningCommand,
    isUpdating,
    isLoading,
    ignoreInput,
    isDevMode,
    quitConfirmMode,
    setQuitConfirmMode,
    showCommandPrompt,
    setShowCommandPrompt,
    commandInput,
    setCommandInput,
    showFileCopyPrompt,
    setShowFileCopyPrompt,
    currentCommandType,
    setCurrentCommandType,
    projectSettings,
    saveSettings,
    refreshPsycheSettings,
    popupManager,
    actionSystem,
    controlPaneId,
    trackProjectActivity,
    setStatusMessage,
    copyNonGitFiles,
    runCommandInternal,
    handlePaneCreationWithAgent,
    handleCreateChildWorktree,
    handleReopenWorktree,
    setDevSourceFromPane,
    savePanes,
    sidebarProjects,
    saveSidebarProjects,
    cleanExit,
    projectRoot,
    projectActionItems,
    completeStartupPrimer,
    showStartupPrimer,
    inlineRename,
    findCardInDirection,
    bridgeDaemon,
    showPairBanner,
    sidePanelCollapsed = false,
    sidePanelWidth = SIDEBAR_WIDTH,
    onToggleSidePanel,
  } = params

  const layoutRefreshDebounceRef = useRef<NodeJS.Timeout | null>(null)
  const lastMousePressRef = useRef<{
    targetKey: string
    timestamp: number
  } | null>(null)
  // Colon-command accumulator for :pair, :devices, etc.
  const colonBufferRef = useRef<string | null>(null)
  const completeStartupPrimerAfterAction = () => {
    if (showStartupPrimer) {
      completeStartupPrimer?.("completed-first-action")
    }
  }

  useEffect(() => {
    return () => {
      if (layoutRefreshDebounceRef.current) {
        clearTimeout(layoutRefreshDebounceRef.current)
        layoutRefreshDebounceRef.current = null
      }
    }
  }, [])

  const queueLayoutRefresh = () => {
    if (!controlPaneId) {
      return
    }

    if (layoutRefreshDebounceRef.current) {
      clearTimeout(layoutRefreshDebounceRef.current)
    }

    layoutRefreshDebounceRef.current = setTimeout(async () => {
      layoutRefreshDebounceRef.current = null
      try {
        await enforceControlPaneSize(controlPaneId, sidePanelWidth, { forceLayout: true })
      } catch (error: any) {
        setStatusMessage(`Setting saved but layout refresh failed: ${error?.message || String(error)}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      }
    }, 250)
  }

  const {
    handleAddProjectToSidebar,
    handleRemoveProjectFromSidebar,
    getActiveProjectRoot,
    getProjectDisplayName,
  } = createProjectSelectionActions(params)
  const {
    handleCreateAgentPane,
    handleCreateTerminalPane,
    handleCreateDesktopUsePane,
    handleOpenCovenSession,
    sendDesktopUseQuickAction,
    openTerminalInWorktree,
    openFileBrowserInWorktree,
  } = createPaneLaunchActions(params, getProjectDisplayName)
  const {
    startPaneInlineRename,
    startProjectInlineRename,
    startInlineRenameForSelection,
    handleInlineRenameInput,
  } = createInlineRenameActions(params, getProjectDisplayName, getActiveProjectRoot)
  const { handleRitualMenu } = createRitualMenuActions(params, completeStartupPrimerAfterAction, getActiveProjectRoot)
  const {
    togglePaneVisibility,
    toggleOtherPanesVisibility,
    toggleProjectPanesVisibility,
  } = createPaneVisibilityActions(params, getActiveProjectRoot)
  const { attachAgentsToPane } = createAgentAttachmentActions(params)

  const getSidebarMouseTargetKey = (target: SidebarMouseTarget): string => {
    if (target.kind === "project-header") {
      return `project:${target.projectRoot}`
    }
    if (target.kind === "pane") {
      return `pane:${target.pane.id}`
    }
    return `action:${target.action.index}`
  }

  const handleSidebarMousePress = async (input: string): Promise<boolean> => {
    const mouseEvent = parseSgrMouseEvent(input)
    if (!mouseEvent || !isPrimaryMousePress(mouseEvent)) {
      return false
    }

    if (sidePanelCollapsed) {
      if (onToggleSidePanel && mouseEvent.column <= SIDE_PANEL_COLLAPSED_WIDTH) {
        onToggleSidePanel()
      }
      return true
    }

    if (
      onToggleSidePanel
      && mouseEvent.row === 1
      && mouseEvent.column === sidePanelWidth
    ) {
      onToggleSidePanel()
      return true
    }

    const layout = buildProjectActionLayout(
      panes,
      sidebarProjects,
      projectRoot,
      path.basename(projectRoot)
    )
    const target = resolveSidebarMouseTarget(
      layout,
      // The expanded panel renders a dedicated chevron row before project
      // headers; sidebarMouse models the project content itself.
      mouseEvent.row - 1,
      mouseEvent.column,
      { isLoading }
    )
    if (!target) {
      return true
    }

    const targetKey = getSidebarMouseTargetKey(target)
    const now = Date.now()
    const isDoubleClick =
      lastMousePressRef.current?.targetKey === targetKey
      && now - lastMousePressRef.current.timestamp <= SIDEBAR_DOUBLE_CLICK_INTERVAL_MS
    lastMousePressRef.current = { targetKey, timestamp: now }

    if (target.kind === "pane") {
      setSelectedIndex(target.index)
      if (isDoubleClick) {
        startPaneInlineRename(target.pane)
      }
      return true
    }

    if (target.kind === "project-header") {
      if (target.selectIndex !== null) {
        setSelectedIndex(target.selectIndex)
      }
      if (isDoubleClick) {
        startProjectInlineRename(target.projectRoot)
      }
      return true
    }

    setSelectedIndex(target.action.index)
    return true
  }

  const handlePair = async () => {
    await runPairAction({
      bridgeDaemon,
      setStatusMessage: (msg) => {
        setStatusMessage(msg)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      },
      showPairBanner,
    })
  }

  const handleDevices = async () => {
    await runDevicesAction({
      bridgeDaemon,
      popup: popupManager,
      setStatusMessage: (msg) => {
        setStatusMessage(msg)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      },
    })
  }

  const launchHooksAuthoringSession = async (targetProjectRoot?: string) => {
    const hooksProjectRoot = targetProjectRoot || getActiveProjectRoot()
    const { initializeHooksDirectory } = await import("../utils/hooks.js")
    initializeHooksDirectory(hooksProjectRoot)

    const prompt =
      "I would like to create or edit my psyche hooks in .psyche-hooks. Please read AGENTS.md or CLAUDE.md first, then ask me what I want to create or modify."
    await handlePaneCreationWithAgent(prompt, hooksProjectRoot)
  }

  const openPaneMenu = async (
    pane: PsychePane,
    options: { anchorToPane?: boolean } = {}
  ) => {
    const actionId = await popupManager.launchKebabMenuPopup(
      pane,
      panes,
      options
    )
    if (!actionId) {
      return
    }

    if (actionId === TOGGLE_PANE_VISIBILITY_ACTION) {
      await togglePaneVisibility(pane)
      return
    }

    if (actionId === "hide-others" || actionId === "show-others") {
      await toggleOtherPanesVisibility(pane)
      return
    }

    if (actionId === "focus-project" || actionId === "show-all") {
      await toggleProjectPanesVisibility(getPaneProjectRoot(pane, projectRoot))
      return
    }

    if (actionId === PaneAction.SET_SOURCE) {
      await setDevSourceFromPane(pane)
      return
    }

    if (actionId === PaneAction.ATTACH_AGENT) {
      await attachAgentsToPane(pane)
      return
    }

    if (actionId === PaneAction.CREATE_CHILD_WORKTREE) {
      await handleCreateChildWorktree(pane)
      return
    }

    if (actionId === PaneAction.OPEN_TERMINAL_IN_WORKTREE) {
      await openTerminalInWorktree(pane)
      return
    }

    if (actionId === PaneAction.OPEN_FILE_BROWSER) {
      await openFileBrowserInWorktree(pane)
      return
    }

    if (!isPaneAction(actionId)) {
      setStatusMessage(`Unknown menu action: ${actionId}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      return
    }

    await actionSystem.executeAction(actionId, pane, {
      mainBranch: getMainBranch(),
    })
  }

  const isInteractionBlocked = () =>
    ignoreInput
    || isCreatingPane
    || runningCommand
    || isUpdating
    || isLoading
    || showFileCopyPrompt
    || showCommandPrompt !== null
    || inlineRename !== null

  const reopenClosedWorktreesInProject = async (targetProjectRoot: string) => {
    const activeSlugs = panes
      .filter((pane) => sameSidebarProjectRoot(getPaneProjectRoot(pane, projectRoot), targetProjectRoot))
      .map((pane) => pane.slug)
    const popupState = {
      includeWorktrees: true,
      includeLocalBranches: true,
      includeRemoteBranches: true,
      remoteLoaded: false,
      filterQuery: "",
    }
    const resumableBranches = await trackProjectActivity(
      async () => getResumableBranches(targetProjectRoot, activeSlugs, {
        includeRemoteBranches: false,
      }),
      targetProjectRoot
    )

    const result = await popupManager.launchReopenWorktreePopup(
      resumableBranches,
      targetProjectRoot,
      popupState,
      activeSlugs
    )
    if (!result) {
      return
    }

    await handleReopenWorktree({
      branchName: result.candidate.branchName,
      slug: result.candidate.slug,
      path: result.candidate.path,
      lastModified: result.candidate.lastModified
        ? new Date(result.candidate.lastModified)
        : undefined,
      hasUncommittedChanges: result.candidate.hasUncommittedChanges,
      hasWorktree: result.candidate.hasWorktree,
      hasLocalBranch: result.candidate.hasLocalBranch,
      hasRemoteBranch: result.candidate.hasRemoteBranch,
      isRemote: result.candidate.isRemote,
    }, targetProjectRoot)
  }

  const executePaneShortcut = async (
    shortcut: RemotePaneActionShortcut,
    selectedPane: PsychePane,
    options: { anchorMenuToPane?: boolean } = {}
  ) => {
    switch (shortcut) {
      case "a":
        await attachAgentsToPane(selectedPane)
        return
      case "b":
        await handleCreateChildWorktree(selectedPane)
        return
      case "f":
        await openFileBrowserInWorktree(selectedPane)
        return
      case "A":
        await openTerminalInWorktree(selectedPane)
        return
      case "m":
        await openPaneMenu(selectedPane, {
          anchorToPane: options.anchorMenuToPane,
        })
        return
      case "h":
        await togglePaneVisibility(selectedPane)
        return
      case "H":
        await toggleOtherPanesVisibility(selectedPane)
        return
      case "P":
        await toggleProjectPanesVisibility(getPaneProjectRoot(selectedPane, projectRoot))
        return
      case "r":
        await reopenClosedWorktreesInProject(getPaneProjectRoot(selectedPane, projectRoot))
        return
      case "S":
        if (!isDevMode) {
          setStatusMessage("Source switching is only available in DEV mode")
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
          return
        }
        await setDevSourceFromPane(selectedPane)
        return
      case "e":
        startPaneInlineRename(selectedPane)
        return
      case "j":
        StateManager.getInstance().setDebugMessage(
          `Jumping to pane: ${getPaneDisplayName(selectedPane)}`
        )
        setTimeout(() => StateManager.getInstance().setDebugMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        await actionSystem.executeAction(PaneAction.VIEW, selectedPane)
        return
      case "x":
        StateManager.getInstance().setDebugMessage(
          `Closing pane: ${getPaneDisplayName(selectedPane)}`
        )
        setTimeout(() => StateManager.getInstance().setDebugMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        await actionSystem.executeAction(PaneAction.CLOSE, selectedPane)
        return
    }
  }

  const remoteDrainRef = useRef<Promise<void>>(Promise.resolve())

  useEffect(() => {
    const drainQueuedRemoteActions = async () => {
      const sessionName = getCurrentTmuxSessionName()
      if (!sessionName) {
        return
      }

      const queuedActions = await drainRemotePaneActions(sessionName)
      if (queuedActions.length === 0) {
        return
      }

      for (const action of queuedActions) {
        if (isInteractionBlocked()) {
          setStatusMessage(`psyche is busy; ignored remote pane action ${action.shortcut}`)
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
          continue
        }

        const paneIndex = panes.findIndex((pane) => pane.paneId === action.targetPaneId)
        if (paneIndex === -1) {
          setStatusMessage(`Focused pane is not managed by psyche: ${action.targetPaneId}`)
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
          continue
        }

        setSelectedIndex(paneIndex)
        await executePaneShortcut(action.shortcut, panes[paneIndex], {
          anchorMenuToPane: true,
        })
      }
    }

    const queueDrain = () => {
      remoteDrainRef.current = remoteDrainRef.current
        .then(drainQueuedRemoteActions)
        .catch((error: any) => {
          setStatusMessage(`Failed to process remote pane action: ${error?.message || String(error)}`)
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
        })
      return remoteDrainRef.current
    }

    const handleRemoteSignal = () => {
      void queueDrain()
    }

    void queueDrain()
    process.on("psyche-external-command-signal" as any, handleRemoteSignal)

    return () => {
      process.off("psyche-external-command-signal" as any, handleRemoteSignal)
    }
  }, [
    actionSystem,
    handleCreateChildWorktree,
    handleReopenWorktree,
    ignoreInput,
    inlineRename,
    isCreatingPane,
    isDevMode,
    isLoading,
    isUpdating,
    panes,
    popupManager,
    projectRoot,
    runCommandInternal,
    runningCommand,
    setDevSourceFromPane,
    setSelectedIndex,
    setStatusMessage,
    showCommandPrompt,
    showFileCopyPrompt,
  ])

  // Dispatch order matters. Popup suppression → mouse → rename → colon command →
  // quit → busy guard → panel toggle → prompts → navigation → pane/project shortcuts.
  useInput(async (input, key) => {
    // Ignore input temporarily after popup operations (prevents buffered keys from being processed)
    if (ignoreInput) {
      return
    }

    // SGR mouse events (\x1b[<button;col;rowM/m) must be fully consumed here
    // — `handleSidebarMousePress` only acts on primary *press* events, so
    // releases / motion / non-primary buttons would otherwise fall through
    // and arrive at the inline-rename handler as garbage characters
    // (visible as random "M" / "m" / digits typed into the rename input).
    if (/(?:\x1b)?\[<\d+;\d+;\d+[Mm]/.test(input)) {
      await handleSidebarMousePress(input)
      return
    }

    if (await handleInlineRenameInput(input, key)) {
      return
    }

    // Colon-command accumulator: `:pair` and `:devices`
    if (colonBufferRef.current !== null) {
      const edit = editColonCommand(colonBufferRef.current, input, key)
      if (edit.kind === "edit") {
        colonBufferRef.current = edit.buffer
        return
      }
      colonBufferRef.current = null
      setStatusMessage("")
      if (edit.kind === "cancel") return
      if (edit.command === "pair") {
        await handlePair()
      } else if (edit.command === "devices") {
        await handleDevices()
      } else if (edit.command.length > 0) {
        setStatusMessage(`Unknown command: :${edit.command}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      }
      return
    }

    // Enter colon-command mode
    if (input === ":") {
      colonBufferRef.current = ""
      return
    }

    // Rename and colon mode consume Ctrl+C. Otherwise quit wins even while busy.
    if (key.ctrl && input === "c") {
      if (quitConfirmMode) {
        // Second Ctrl+C - actually quit
        cleanExit()
      } else {
        // First Ctrl+C - show confirmation
        setQuitConfirmMode(true)
        // Reset after 3 seconds if user doesn't press Ctrl+C again
        setTimeout(() => {
          setQuitConfirmMode(false)
        }, 3000)
      }
      return
    }

    if (isCreatingPane || runningCommand || isUpdating || isLoading) {
      // Disable input while performing operations or loading
      return
    }

    if (input === "z" && onToggleSidePanel) {
      onToggleSidePanel()
      return
    }

    // Handle quit confirm mode - ESC cancels it
    if (quitConfirmMode) {
      if (key.escape) {
        setQuitConfirmMode(false)
        return
      }
      // Allow other inputs to continue (don't return early)
    }

    if (showFileCopyPrompt) {
      if (input === "y" || input === "Y") {
        setShowFileCopyPrompt(false)
        const selectedPane = panes[selectedIndex]
        if (selectedPane && selectedPane.worktreePath && currentCommandType) {
          const paneProjectRoot = getPaneProjectRoot(selectedPane, projectRoot)
          await copyNonGitFiles(selectedPane.worktreePath, paneProjectRoot)

          // Mark as not first run and continue with command
          const newSettings = {
            ...projectSettings,
            [currentCommandType === "test" ? "firstTestRun" : "firstDevRun"]:
              true,
          }
          await saveSettings(newSettings)

          // Now run the actual command
          await runCommandInternal(currentCommandType, selectedPane)
        }
        setCurrentCommandType(null)
      } else if (input === "n" || input === "N" || key.escape) {
        setShowFileCopyPrompt(false)
        const selectedPane = panes[selectedIndex]
        if (selectedPane && currentCommandType) {
          // Mark as not first run and continue without copying
          const newSettings = {
            ...projectSettings,
            [currentCommandType === "test" ? "firstTestRun" : "firstDevRun"]:
              true,
          }
          await saveSettings(newSettings)

          // Now run the actual command
          await runCommandInternal(currentCommandType, selectedPane)
        }
        setCurrentCommandType(null)
      }
      return
    }

    if (showCommandPrompt) {
      if (key.escape) {
        setShowCommandPrompt(null)
        setCommandInput("")
      } else if (key.return) {
        if (commandInput.trim() === "") {
          // If empty, suggest a default command based on package manager
          const suggested = await suggestCommand(showCommandPrompt)
          if (suggested) {
            setCommandInput(suggested)
          }
        } else {
          // User provided manual command
          const newSettings = {
            ...projectSettings,
            [showCommandPrompt === "test" ? "testCommand" : "devCommand"]:
              commandInput.trim(),
          }
          await saveSettings(newSettings)
          const selectedPane = panes[selectedIndex]
          if (selectedPane) {
            // Check if first run
            const isFirstRun =
              showCommandPrompt === "test"
                ? !projectSettings.firstTestRun
                : !projectSettings.firstDevRun
            if (isFirstRun) {
              setCurrentCommandType(showCommandPrompt)
              setShowCommandPrompt(null)
              setShowFileCopyPrompt(true)
            } else {
              await runCommandInternal(showCommandPrompt, selectedPane)
              setShowCommandPrompt(null)
              setCommandInput("")
            }
          } else {
            setShowCommandPrompt(null)
            setCommandInput("")
          }
        }
      }
      return
    }

    if (input === "D" && showStartupPrimer) {
      completeStartupPrimer?.("dismissed")
      return
    }

    const direction = cardDirection(key)
    if (direction) {
      const targetIndex = findCardInDirection(selectedIndex, direction)
      if (targetIndex !== null) {
        setSelectedIndex(targetIndex)
      }
      return
    }

    const selectedPane = selectedIndex < panes.length ? panes[selectedIndex] : undefined
    if (selectedPane && isDesktopUsePane(selectedPane) && ["g", "o", "v", "y", "X"].includes(input)) {
      const quickAction: DesktopUseQuickAction = input === "g"
        ? "screenshot"
        : input === "o"
          ? "inspect"
          : input === "v"
            ? "permissions"
            : input === "y"
              ? "approve"
              : "deny"
      await sendDesktopUseQuickAction(selectedPane, quickAction)
      return
    }

    if (
      selectedIndex < panes.length
      && ["a", "b", "f", "A", "m"].includes(input)
    ) {
      await executePaneShortcut(input as RemotePaneActionShortcut, panes[selectedIndex])
      return
    } else if (input === "s") {
      // Open settings popup
      const result = await popupManager.launchSettingsPopup(async () => {
        // Launch hooks popup
        await popupManager.launchHooksPopup(async () => {
          await launchHooksAuthoringSession()
        }, getActiveProjectRoot())
      }, getActiveProjectRoot(), sidebarProjects)
      if (result) {
        try {
          const activeProjectRoot = getActiveProjectRoot()
          const projectSettingsManager = new SettingsManager(activeProjectRoot)
          const updates = Array.isArray((result as any).updates)
            ? (result as any).updates
            : [result]

          let savedCount = 0
          let layoutBoundsUpdated = false
          let lastScope: "global" | "project" | "session" | null = null
          let themeSettingsChanged = false
          let effectiveSidebarProjects = sidebarProjects
          const resolveSavedProjectTheme = (targetProjectRoot: string) =>
            new SettingsManager(targetProjectRoot).getSettings().colorTheme

          for (const update of updates) {
            if (
              !update
              || typeof update.key !== "string"
            ) {
              continue
            }

            if (update.scope === "session") {
              if (update.key !== SIDEBAR_PROJECT_COLOR_THEME_SETTING_KEY) {
                continue
              }

              const updatedProjects = setSidebarProjectColorThemeSettingValue(
                effectiveSidebarProjects,
                activeProjectRoot,
                update.value,
                resolveSavedProjectTheme
              )
              await saveSidebarProjects(updatedProjects)
              effectiveSidebarProjects = updatedProjects
              refreshPsycheSettings(activeProjectRoot)
              savedCount += 1
              lastScope = update.scope
              themeSettingsChanged = true
              continue
            }

            if (update.scope !== "global" && update.scope !== "project") {
              continue
            }

            const resolvedUpdateKey = update.key === DEFAULT_COLOR_THEME_SETTING_KEY
              ? "colorTheme"
              : update.key
            projectSettingsManager.updateSetting(
              resolvedUpdateKey as keyof import("../types.js").PsycheSettings,
              update.value,
              update.scope
            )
            refreshPsycheSettings(activeProjectRoot)
            savedCount += 1
            lastScope = update.scope
            if (resolvedUpdateKey === "colorTheme") {
              themeSettingsChanged = true
            }

            if (resolvedUpdateKey === "minPaneWidth" || resolvedUpdateKey === "maxPaneWidth") {
              layoutBoundsUpdated = true
            }
          }

          if (themeSettingsChanged) {
            const syncedPanes = syncPaneColorThemes(
              panes,
              effectiveSidebarProjects,
              projectRoot
            )
            if (syncedPanes !== panes) {
              await savePanes(syncedPanes, panes)
            }
          }

          if (layoutBoundsUpdated) {
            queueLayoutRefresh()
          }

          if (savedCount > 0) {
            const statusMessage =
              savedCount === 1
                ? `Setting saved (${lastScope})`
                : `${savedCount} settings saved`
            setStatusMessage(statusMessage)
            setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
          }
        } catch (error: any) {
          setStatusMessage(`Failed to save setting: ${error?.message || String(error)}`)
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
        }
      }
    } else if (input === "l") {
      // Open logs popup
      await popupManager.launchLogsPopup(getActiveProjectRoot())
    } else if (input === "u") {
      await handleRitualMenu()
    } else if (input === "h") {
      if (selectedIndex < panes.length) {
        await executePaneShortcut("h", panes[selectedIndex])
      } else {
        setStatusMessage("Select a pane to toggle visibility")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      }
    } else if (input === "H") {
      if (selectedIndex < panes.length) {
        await executePaneShortcut("H", panes[selectedIndex])
      } else {
        setStatusMessage("Select a pane to toggle the others")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      }
    } else if (input === "P") {
      if (selectedIndex < panes.length) {
        await executePaneShortcut("P", panes[selectedIndex])
      } else {
        await toggleProjectPanesVisibility()
      }
    } else if (input === "e") {
      startInlineRenameForSelection()
      return
    } else if (input === "?") {
      completeStartupPrimerAfterAction()
      // Open keyboard shortcuts popup
      const shortcutsAction = await popupManager.launchShortcutsPopup(
        !!controlPaneId,
        getActiveProjectRoot()
      )
      if (shortcutsAction === "hooks") {
        await launchHooksAuthoringSession()
      }
    } else if (input === "L" && controlPaneId) {
      // Reset layout to sidebar configuration (Shift+L)
      try {
        await enforceControlPaneSize(controlPaneId, sidePanelWidth, { forceLayout: true })
        setStatusMessage("Layout reset")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      } catch (error: any) {
        setStatusMessage(`Failed to reset layout: ${error?.message || String(error)}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      }
    } else if (input === "T") {
      // Demo toasts (Shift+T) - cycles through different types
      const stateManager = StateManager.getInstance()
      const demos = [
        { msg: "Pane created successfully", severity: "success" as const },
        { msg: "Failed to merge: conflicts detected", severity: "error" as const },
        { msg: "Warning: API key not configured", severity: "warning" as const },
        { msg: "This is a longer informational message that will wrap to multiple lines if needed to demonstrate how toasts handle longer content", severity: "info" as const },
      ]
      // Queue all demo toasts
      demos.forEach(demo => stateManager.showToast(demo.msg, demo.severity))
    } else if (input === "q") {
      cleanExit()
    } else if (isDevMode && input === "S" && selectedIndex < panes.length) {
      await executePaneShortcut("S", panes[selectedIndex])
      return
    } else if (input === "r") {
      await reopenClosedWorktreesInProject(getActiveProjectRoot())
      return
    } else if (
      !isLoading &&
      (
        input === "p" ||
        input === "N"
      )
    ) {
      // Add a project to the sidebar ([p], with Shift+N fallback)
      await handleAddProjectToSidebar()
      return
    } else if (!isLoading && input === "R") {
      await handleRemoveProjectFromSidebar(getActiveProjectRoot())
      return
    } else if (!isLoading && input === "n") {
      completeStartupPrimerAfterAction()
      await handleCreateAgentPane(getActiveProjectRoot())
      return
    } else if (!isLoading && input === "t") {
      completeStartupPrimerAfterAction()
      await handleCreateTerminalPane(getActiveProjectRoot())
      return
    } else if (!isLoading && input === "d") {
      completeStartupPrimerAfterAction()
      await handleCreateDesktopUsePane(getActiveProjectRoot())
      return
    } else if (!isLoading && input === "o") {
      completeStartupPrimerAfterAction()
      await handleOpenCovenSession(getActiveProjectRoot())
      return
    } else if (
      !isLoading &&
      key.return &&
      !!getProjectActionByIndex(projectActionItems, selectedIndex)
    ) {
      const selectedAction = getProjectActionByIndex(projectActionItems, selectedIndex)!
      completeStartupPrimerAfterAction()
      if (selectedAction.kind === "new-agent") {
        await handleCreateAgentPane(selectedAction.projectRoot)
      } else if (selectedAction.kind === "terminal") {
        await handleCreateTerminalPane(selectedAction.projectRoot)
      } else if (selectedAction.kind === "remove-project") {
        await handleRemoveProjectFromSidebar(selectedAction.projectRoot)
      }
      return
    } else if (
      selectedIndex < panes.length
      && (input === "j" || input === "x")
    ) {
      await executePaneShortcut(input as RemotePaneActionShortcut, panes[selectedIndex])
      return
    } else if (key.return && selectedIndex < panes.length) {
      // Open pane menu for selected pane
      await openPaneMenu(panes[selectedIndex])
      return
    }
  })
}
