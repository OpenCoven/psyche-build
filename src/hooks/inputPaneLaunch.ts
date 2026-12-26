import path from "path"
import type { PsychePane } from "../types.js"
import { TmuxService } from "../services/TmuxService.js"
import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import { getPaneProjectRoot } from "../utils/paneProject.js"
import { buildManagedPaneTitle, getPaneDisplayName, getPaneTmuxTitle } from "../utils/paneTitle.js"
import { createShellPane, getNextPsycheId } from "../utils/shellPaneDetection.js"
import { createPsychePaneId } from "../utils/paneIdentity.js"
import { buildFilesOnlyCommand } from "../utils/psycheCommand.js"
import { getSidebarProjectDisplayName } from "../utils/sidebarProjects.js"
import { getCurrentTmuxSessionName } from "../utils/remotePaneActions.js"
import { resolveProjectColorTheme } from "../utils/paneColors.js"
import {
  buildCovenAttachCommand,
  createCovenClient,
  type CovenClient,
  launchProjectCovenSession,
  openProjectCovenSession,
} from "../daemon/bridge.js"
import type { CovenSessionSummary } from "../daemon/protocol.js"
import { pickCovenSessionToOpen, type CovenSessionsLoadState } from "../utils/covenSessions.js"
import {
  buildDesktopUseQuickInput,
  buildInitialDesktopUsePrompt,
  getDesktopUseSessionId,
  type DesktopUseQuickAction,
} from "../utils/covenDesktopUse.js"
import { createTransactionalPane } from "../utils/transactionalPaneCreation.js"
import { withWorktreePaneCreationReservation } from "../utils/worktreePaneCreationReservation.js"
import { summarizeDurableEffectWarnings } from "../utils/durableEffectWarnings.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "setIsCreatingPane"
  | "popupManager"
  | "setStatusMessage"
  | "handlePaneCreationWithAgent"
  | "savePanes"
  | "sidebarProjects"
  | "loadPanes"
  | "projectRoot"
  | "covenSessionsState"
>

export function createPaneLaunchActions(
  params: Inputs,
  getProjectDisplayName: (root: string) => string,
) {
  const {
    panes,
    setIsCreatingPane,
    popupManager,
    setStatusMessage,
    handlePaneCreationWithAgent,
    savePanes,
    sidebarProjects,
    loadPanes,
    projectRoot,
    covenSessionsState,
  } = params

  const handleCreateAgentPane = async (targetProjectRoot: string) => {
    const promptValue = await popupManager.launchNewPanePopup(targetProjectRoot)
    if (promptValue) {
      await handlePaneCreationWithAgent(promptValue, targetProjectRoot)
    }
  }

  const handleCreateTerminalPane = async (targetProjectRoot: string) => {
    try {
      setIsCreatingPane(true)
      setStatusMessage("Creating terminal pane...")

      const tmuxService = TmuxService.getInstance()
      const nextId = getNextPsycheId(panes)
      const createdPane = await createTransactionalPane({
        projectRoot: targetProjectRoot,
        sessionProjectRoot: projectRoot,
        operation: "terminal-pane",
        slugBase: `shell-${nextId}`,
        tmuxService,
        allocate: () => tmuxService.splitPane({ cwd: targetProjectRoot }),
        createPane: async ({ paneId, tmuxServerIdentity }) => {
          const pane = await createShellPane(
            paneId,
            nextId,
            undefined,
            { tmuxServerIdentity, setPaneTitle: false },
          )
          pane.projectRoot = targetProjectRoot
          pane.projectName = getSidebarProjectDisplayName(
            sidebarProjects,
            targetProjectRoot,
          )
          pane.colorTheme = resolveProjectColorTheme(targetProjectRoot, sidebarProjects)
          return pane
        },
        persist: (pane) => savePanes([...panes, pane], panes),
        activate: async (pane) => {
          try {
            await tmuxService.setPaneTitle(pane.paneId, pane.slug)
          } catch {
            // The durable record remains available for later title repair.
          }
        },
      })

      setIsCreatingPane(false)
      setStatusMessage(
        summarizeDurableEffectWarnings(createdPane.recoveryWarnings)
          || "Terminal pane created"
      )
      setTimeout(
        () => setStatusMessage(""),
        createdPane.recoveryWarnings?.length
          ? STATUS_MESSAGE_DURATION_LONG
          : STATUS_MESSAGE_DURATION_SHORT
      )

      // Force a reload to ensure tmux metadata and pane IDs are in sync
      await loadPanes()
    } catch (error: any) {
      setIsCreatingPane(false)
      setStatusMessage(`Failed to create terminal pane: ${error.message}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    }
  }

  const handleCreateDesktopUsePane = async (targetProjectRoot: string) => {
    const projectDisplayName = getProjectDisplayName(targetProjectRoot)
    const prompt = buildInitialDesktopUsePrompt(projectDisplayName)
    const title = "desktop-use"

    try {
      setIsCreatingPane(true)
      setStatusMessage("Launching Coven desktop-use session...")

      const client = createCovenClient()
      const session = await launchProjectCovenSession(targetProjectRoot, {
        harness: "codex",
        prompt,
        title,
        cwd: targetProjectRoot,
      }, client)

      const tmuxService = TmuxService.getInstance()
      const nextId = getNextPsycheId(panes)
      const createdPane = await createTransactionalPane({
        projectRoot: targetProjectRoot,
        sessionProjectRoot: projectRoot,
        operation: "desktop-use-pane",
        slugBase: `desktop-use-${nextId}`,
        tmuxService,
        allocate: () => tmuxService.splitPane({ cwd: targetProjectRoot }),
        createPane: ({ paneId, tmuxServerIdentity, slug }) => ({
          id: createPsychePaneId(),
          slug,
          displayName: buildManagedPaneTitle(title, slug),
          prompt,
          paneId,
          ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
          projectRoot: targetProjectRoot,
          projectName: projectDisplayName,
          colorTheme: resolveProjectColorTheme(targetProjectRoot, sidebarProjects),
          type: "desktop-use",
          shellType: "computer-control",
          covenSession: {
            id: session.id,
            harness: session.harness,
            status: session.status,
            projectRoot: session.projectRoot,
          },
          desktopUse: {
            sessionId: session.id,
            status: session.status,
            currentAction: "inspect",
            updatedAt: new Date().toISOString(),
          },
        }),
        persist: (pane) => savePanes([...panes, pane], panes),
        activate: async (pane) => {
          await tmuxService.setPaneTitle(
            pane.paneId,
            getPaneTmuxTitle(pane, projectRoot),
          )
          await tmuxService.sendShellCommand(
            pane.paneId,
            buildCovenAttachCommand(session.id),
          )
          await tmuxService.sendTmuxKeys(pane.paneId, "Enter")
          await client.sendInput?.(session.id, buildDesktopUseQuickInput("test"))
        },
      })
      await loadPanes()

      setStatusMessage(
        summarizeDurableEffectWarnings((createdPane as PsychePane).recoveryWarnings)
          || "Desktop-use pane connected to Coven"
      )
      setTimeout(
        () => setStatusMessage(""),
        (createdPane as PsychePane).recoveryWarnings?.length
          ? STATUS_MESSAGE_DURATION_LONG
          : STATUS_MESSAGE_DURATION_SHORT
      )
    } catch (error: any) {
      setStatusMessage(`Failed to create desktop-use pane: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  const handleOpenCovenSession = async (targetProjectRoot: string) => {
    if (!covenSessionsState) {
      setStatusMessage("Coven sessions are not loaded yet")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    if (covenSessionsState.status === "unavailable") {
      setStatusMessage("Coven not running — start it with: coven start")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      return
    }

    const session = pickCovenSessionToOpen(targetProjectRoot, covenSessionsState.sessions)
    if (!session) {
      setStatusMessage("No Coven sessions for this project")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const sessionName = getCurrentTmuxSessionName()
    if (!sessionName) {
      setStatusMessage("Cannot open Coven session: tmux session unknown")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      return
    }

    try {
      setIsCreatingPane(true)
      setStatusMessage(`Opening Coven session ${session.title || session.id}...`)
      const opened = await openProjectCovenSession(
        {
          sessionProjectRoot: projectRoot,
          targetProjectRoot,
          sessionName,
          sessionId: session.id,
        },
        createKnownCovenSessionClient(covenSessionsState)
      )
      await loadPanes()
      setStatusMessage(
        summarizeDurableEffectWarnings(opened.warnings)
          || `Opened Coven session ${session.title || session.id}`
      )
      setTimeout(
        () => setStatusMessage(""),
        opened.warnings?.length
          ? STATUS_MESSAGE_DURATION_LONG
          : STATUS_MESSAGE_DURATION_SHORT
      )
    } catch (error: any) {
      setStatusMessage(`Failed to open Coven session: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  const createKnownCovenSessionClient = (
    state: Exclude<CovenSessionsLoadState, { status: "unavailable" }>
  ): CovenClient => ({
    listSessions: async () => state.sessions.map((candidate) => ({
      id: candidate.id,
      projectRoot: candidate.projectRoot,
      harness: candidate.harness || "coven",
      title: candidate.title || candidate.id,
      status: (candidate.status || "created") as CovenSessionSummary["status"],
      createdAt: candidate.createdAt || "",
      updatedAt: candidate.updatedAt || candidate.archivedAt || candidate.createdAt || "",
      archivedAt: candidate.archivedAt,
    })),
  })

  const sendDesktopUseQuickAction = async (pane: PsychePane, action: DesktopUseQuickAction) => {
    const sessionId = getDesktopUseSessionId(pane)
    if (!sessionId) {
      setStatusMessage("Desktop-use pane has no Coven session")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    try {
      await createCovenClient().sendInput?.(sessionId, buildDesktopUseQuickInput(action))
      setStatusMessage(`Sent desktop-use ${action}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      setStatusMessage(`Failed to send desktop-use ${action}: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    }
  }

  const openTerminalInWorktree = async (selectedPane: PsychePane) => {
    if (!selectedPane.worktreePath) {
      setStatusMessage("Cannot open terminal: this pane has no worktree")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const targetProjectRoot = getPaneProjectRoot(selectedPane, projectRoot)

    try {
      setIsCreatingPane(true)
      setStatusMessage(`Opening terminal in ${getPaneDisplayName(selectedPane)}...`)

      const tmuxService = TmuxService.getInstance()
      const nextId = getNextPsycheId(panes)
      const createdPane = await withWorktreePaneCreationReservation({
        worktreePath: selectedPane.worktreePath,
        projectRoot: targetProjectRoot,
        operation: (canonicalWorktreePath, reservation) => createTransactionalPane({
          projectRoot: targetProjectRoot,
          sessionProjectRoot: projectRoot,
          operation: "worktree-terminal-pane",
          slugBase: `shell-${nextId}`,
          worktreePath: canonicalWorktreePath,
          tmuxService,
          reservation,
          allocate: () => tmuxService.splitPane({ cwd: canonicalWorktreePath }),
          createPane: async ({ paneId, tmuxServerIdentity }) => {
            const pane = await createShellPane(
              paneId,
              nextId,
              undefined,
              { tmuxServerIdentity, setPaneTitle: false },
            )
            pane.projectRoot = targetProjectRoot
            pane.projectName = getSidebarProjectDisplayName(
              sidebarProjects,
              targetProjectRoot,
            )
            pane.colorTheme = resolveProjectColorTheme(targetProjectRoot, sidebarProjects)
            return pane
          },
          persist: (pane) => savePanes([...panes, pane], panes),
          activate: async (pane) => {
            try {
              await tmuxService.setPaneTitle(pane.paneId, pane.slug)
            } catch {
              // The durable record remains available for later title repair.
            }
          },
        }),
      })

      setStatusMessage(
        summarizeDurableEffectWarnings(createdPane.recoveryWarnings)
          || `Opened terminal in ${getPaneDisplayName(selectedPane)}`
      )
      setTimeout(
        () => setStatusMessage(""),
        createdPane.recoveryWarnings?.length
          ? STATUS_MESSAGE_DURATION_LONG
          : STATUS_MESSAGE_DURATION_SHORT
      )

      // Force a reload to ensure tmux metadata and pane IDs are in sync
      await loadPanes()
    } catch (error: any) {
      setStatusMessage(`Failed to open terminal in worktree: ${error.message}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  const openFileBrowserInWorktree = async (selectedPane: PsychePane) => {
    if (!selectedPane.worktreePath) {
      setStatusMessage("Cannot open file browser: this pane has no worktree")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const existingBrowserPane = panes.find((pane) =>
      pane.browserPath === selectedPane.worktreePath && !pane.hidden
    )

    if (existingBrowserPane) {
      try {
        await TmuxService.getInstance().selectPane(existingBrowserPane.paneId)
        setStatusMessage(`File browser already open for ${getPaneDisplayName(selectedPane)}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      } catch (error: any) {
        setStatusMessage(`Failed to focus file browser: ${error?.message || String(error)}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      }
      return
    }

    const targetProjectRoot = getPaneProjectRoot(selectedPane, projectRoot)
    const targetProjectName = path.basename(targetProjectRoot)

    try {
      setIsCreatingPane(true)
      setStatusMessage(`Opening file browser for ${getPaneDisplayName(selectedPane)}...`)

      const tmuxService = TmuxService.getInstance()
      const slugBase = `files-${path.basename(selectedPane.worktreePath)}`

      const createdPane = await withWorktreePaneCreationReservation({
        worktreePath: selectedPane.worktreePath,
        projectRoot: targetProjectRoot,
        operation: (canonicalWorktreePath, reservation) => createTransactionalPane({
          projectRoot: targetProjectRoot,
          sessionProjectRoot: projectRoot,
          operation: "file-browser-pane",
          slugBase,
          worktreePath: canonicalWorktreePath,
          tmuxService,
          reservation,
          // Do not pass a command to split-window: the browser must not start
          // until its exact record and generation are durable.
          allocate: () => tmuxService.splitPane({
            cwd: canonicalWorktreePath,
          }),
          createPane: ({ paneId, tmuxServerIdentity }) => ({
            id: createPsychePaneId(),
            slug: slugBase,
            prompt: "",
            paneId,
            ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
            projectRoot: targetProjectRoot,
            projectName: targetProjectName,
            colorTheme: resolveProjectColorTheme(targetProjectRoot, sidebarProjects),
            type: "shell",
            shellType: "fb",
            browserPath: canonicalWorktreePath,
          }),
          persist: (pane) => savePanes([...panes, pane], panes),
          activate: async (pane) => {
            await tmuxService.setPaneTitle(pane.paneId, pane.slug)
            await tmuxService.sendShellCommand(pane.paneId, buildFilesOnlyCommand())
            await tmuxService.sendTmuxKeys(pane.paneId, "Enter")
          },
        }),
      })
      await loadPanes()

      setStatusMessage(
        summarizeDurableEffectWarnings((createdPane as PsychePane).recoveryWarnings)
          || `Opened file browser for ${getPaneDisplayName(selectedPane)}`
      )
      setTimeout(
        () => setStatusMessage(""),
        (createdPane as PsychePane).recoveryWarnings?.length
          ? STATUS_MESSAGE_DURATION_LONG
          : STATUS_MESSAGE_DURATION_SHORT
      )
    } catch (error: any) {
      setStatusMessage(`Failed to open file browser: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  return {
    handleCreateAgentPane,
    handleCreateTerminalPane,
    handleCreateDesktopUsePane,
    handleOpenCovenSession,
    sendDesktopUseQuickAction,
    openTerminalInWorktree,
    openFileBrowserInWorktree,
  }
}
