import type { PsychePane } from "../types.js"
import { TmuxService } from "../services/TmuxService.js"
import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import { enforceControlPaneSize } from "../utils/tmux.js"
import { SIDEBAR_WIDTH } from "../utils/layoutManager.js"
import { getPaneProjectName, getPaneProjectRoot } from "../utils/paneProject.js"
import { getPaneDisplayName } from "../utils/paneTitle.js"
import {
  getBulkVisibilityAction,
  getProjectVisibilityAction,
  partitionPanesByProject,
} from "../utils/paneVisibility.js"
import { resolveProjectColorTheme } from "../utils/paneColors.js"
import { syncWelcomePaneVisibility } from "../utils/welcomePaneManager.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "setIsCreatingPane"
  | "controlPaneId"
  | "setStatusMessage"
  | "savePanes"
  | "sidebarProjects"
  | "loadPanes"
  | "projectRoot"
  | "sidePanelWidth"
>

export function createPaneVisibilityActions(
  params: Inputs,
  getActiveProjectRoot: () => string,
) {
  const {
    panes,
    setIsCreatingPane,
    controlPaneId,
    setStatusMessage,
    savePanes,
    sidebarProjects,
    loadPanes,
    projectRoot,
    sidePanelWidth = SIDEBAR_WIDTH,
  } = params

  const refreshPaneLayout = async () => {
    if (!controlPaneId) {
      return
    }

    await enforceControlPaneSize(controlPaneId, sidePanelWidth, {
      forceLayout: true,
      suppressLayoutLogs: true,
    })
  }

  const syncWelcomePaneForPanes = async (
    nextPanes: PsychePane[],
    targetProjectRoot: string = getActiveProjectRoot()
  ) => {
    if (!controlPaneId) {
      return
    }

    const hasVisiblePanes = nextPanes.some((pane) => !pane.hidden)
    const themeName = resolveProjectColorTheme(targetProjectRoot, sidebarProjects)

    await syncWelcomePaneVisibility(
      projectRoot,
      controlPaneId,
      !hasVisiblePanes,
      themeName
    )
  }

  const getPaneShowTarget = async (excludedPaneId?: string): Promise<string | null> => {
    const visiblePaneId = panes.find(
      (pane) => !pane.hidden && pane.paneId !== excludedPaneId
    )?.paneId
    if (visiblePaneId) {
      return visiblePaneId
    }

    if (controlPaneId) {
      return controlPaneId
    }

    try {
      return await TmuxService.getInstance().getCurrentPaneId()
    } catch {
      return null
    }
  }

  const togglePaneVisibility = async (selectedPane: PsychePane) => {
    const tmuxService = TmuxService.getInstance()

    try {
      setIsCreatingPane(true)
      setStatusMessage(
        selectedPane.hidden
          ? `Showing ${getPaneDisplayName(selectedPane)}...`
          : `Hiding ${getPaneDisplayName(selectedPane)}...`
      )

      if (selectedPane.hidden) {
        const targetPaneId = await getPaneShowTarget(selectedPane.paneId)
        if (!targetPaneId) {
          throw new Error("No target pane is available to show this pane")
        }
        await tmuxService.joinPaneToTarget(selectedPane.paneId, targetPaneId)
      } else {
        await tmuxService.breakPaneToWindow(
          selectedPane.paneId,
          `psyche-hidden-${selectedPane.id}`
        )
      }

      const updatedPanes = panes.map((pane) =>
        pane.id === selectedPane.id
          ? { ...pane, hidden: !selectedPane.hidden }
          : pane
      )

      await savePanes(updatedPanes, panes)
      await syncWelcomePaneForPanes(
        updatedPanes,
        getPaneProjectRoot(selectedPane, projectRoot)
      )
      await refreshPaneLayout()
      await loadPanes()

      setStatusMessage(
        selectedPane.hidden
          ? `Showing ${getPaneDisplayName(selectedPane)}`
          : `Hid ${getPaneDisplayName(selectedPane)}`
      )
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      setStatusMessage(`Failed to toggle pane visibility: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  const toggleOtherPanesVisibility = async (selectedPane: PsychePane) => {
    const action = getBulkVisibilityAction(panes, selectedPane)
    if (!action) {
      setStatusMessage("No other panes to toggle")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const targetPanes = panes.filter((pane) =>
      pane.id !== selectedPane.id
        && (action === "hide-others" ? !pane.hidden : pane.hidden)
    )

    if (targetPanes.length === 0) {
      setStatusMessage("No other panes to toggle")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const tmuxService = TmuxService.getInstance()
    const hidden = action === "hide-others"

    try {
      setIsCreatingPane(true)
      setStatusMessage(hidden ? "Hiding other panes..." : "Showing other panes...")

      for (const pane of targetPanes) {
        if (hidden) {
          await tmuxService.breakPaneToWindow(
            pane.paneId,
            `psyche-hidden-${pane.id}`
          )
          continue
        }

        const targetPaneId = await getPaneShowTarget(pane.paneId)
        if (!targetPaneId) {
          throw new Error("No target pane is available to show hidden panes")
        }
        await tmuxService.joinPaneToTarget(pane.paneId, targetPaneId)
      }

      const targetPaneIds = new Set(targetPanes.map((pane) => pane.id))
      const updatedPanes = panes.map((pane) =>
        targetPaneIds.has(pane.id) ? { ...pane, hidden } : pane
      )

      await savePanes(updatedPanes, panes)
      await syncWelcomePaneForPanes(
        updatedPanes,
        getPaneProjectRoot(selectedPane, projectRoot)
      )
      await refreshPaneLayout()
      await loadPanes()

      setStatusMessage(
        hidden
          ? `Hid ${targetPanes.length} other pane${targetPanes.length === 1 ? "" : "s"}`
          : `Showed ${targetPanes.length} other pane${targetPanes.length === 1 ? "" : "s"}`
      )
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      setStatusMessage(`Failed to toggle other panes: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  const toggleProjectPanesVisibility = async (
    targetProjectRoot: string = getActiveProjectRoot()
  ) => {
    const action = getProjectVisibilityAction(panes, targetProjectRoot, projectRoot)

    if (!action) {
      setStatusMessage("No project panes to toggle")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const { projectPanes, otherPanes } = partitionPanesByProject(
      panes,
      targetProjectRoot,
      projectRoot
    )

    if (projectPanes.length === 0) {
      setStatusMessage("No project panes to toggle")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const projectName = getPaneProjectName(
      projectPanes[0],
      projectRoot
    )
    const panesToShow = action === "focus-project"
      ? projectPanes.filter((pane) => pane.hidden)
      : panes.filter((pane) => pane.hidden)
    const panesToHide = action === "focus-project"
      ? otherPanes.filter((pane) => !pane.hidden)
      : []

    try {
      setIsCreatingPane(true)
      setStatusMessage(
        action === "focus-project"
          ? `Showing ${projectName} panes...`
          : "Showing all panes..."
      )

      // Show target project panes before hiding others so we always have
      // an attached pane available for tmux join targets.
      for (const pane of panesToShow) {
        const targetPaneId = await getPaneShowTarget(pane.paneId)
        if (!targetPaneId) {
          throw new Error("No target pane is available to show hidden panes")
        }
        await TmuxService.getInstance().joinPaneToTarget(pane.paneId, targetPaneId)
      }

      for (const pane of panesToHide) {
        await TmuxService.getInstance().breakPaneToWindow(
          pane.paneId,
          `psyche-hidden-${pane.id}`
        )
      }

      const shownPaneIds = new Set(panesToShow.map((pane) => pane.id))
      const hiddenPaneIds = new Set(panesToHide.map((pane) => pane.id))

      const updatedPanes = panes.map((pane) => {
        if (shownPaneIds.has(pane.id)) {
          return { ...pane, hidden: false }
        }
        if (hiddenPaneIds.has(pane.id)) {
          return { ...pane, hidden: true }
        }
        return pane
      })

      await savePanes(updatedPanes, panes)
      await syncWelcomePaneForPanes(updatedPanes, targetProjectRoot)
      await refreshPaneLayout()
      await loadPanes()

      setStatusMessage(
        action === "focus-project"
          ? panesToHide.length > 0
            ? `Showing only ${projectName} panes`
            : `Showed ${projectName} panes`
          : "Showed all panes"
      )
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      setStatusMessage(`Failed to toggle project panes: ${error?.message || String(error)}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  return {
    togglePaneVisibility,
    toggleOtherPanesVisibility,
    toggleProjectPanesVisibility,
  }
}
