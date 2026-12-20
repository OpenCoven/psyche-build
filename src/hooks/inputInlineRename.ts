import type { Key } from "ink"
import path from "path"
import type { PsychePane } from "../types.js"
import { StateManager } from "../shared/StateManager.js"
import { TmuxService } from "../services/TmuxService.js"
import { STATUS_MESSAGE_DURATION_SHORT } from "../constants/timing.js"
import { getPaneProjectRoot } from "../utils/paneProject.js"
import { getPaneDisplayName, getPaneTmuxTitle, sanitizePaneDisplayName } from "../utils/paneTitle.js"
import { setSidebarProjectName, sameSidebarProjectRoot } from "../utils/sidebarProjects.js"
import { MAX_INLINE_NAME_LENGTH, type InlineRenameState } from "../utils/inlineRename.js"
import { readWorktreeMetadata, writeWorktreeMetadata } from "../utils/worktreeMetadata.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "selectedIndex"
  | "setStatusMessage"
  | "savePanes"
  | "sidebarProjects"
  | "saveSidebarProjects"
  | "projectRoot"
  | "inlineRename"
  | "setInlineRename"
>

export function createInlineRenameActions(
  params: Inputs,
  getProjectDisplayName: (root: string) => string,
  getActiveProjectRoot: () => string,
) {
  const {
    panes,
    selectedIndex,
    setStatusMessage,
    savePanes,
    sidebarProjects,
    saveSidebarProjects,
    projectRoot,
    inlineRename,
    setInlineRename,
  } = params

  const startPaneInlineRename = (pane: PsychePane) => {
    if (!setInlineRename) {
      return
    }

    const value = getPaneDisplayName(pane)
    setInlineRename({
      target: { kind: "pane", paneId: pane.id },
      value,
      cursor: value.length,
    })
    setStatusMessage(`Editing ${value}`)
  }

  const startProjectInlineRename = (targetProjectRoot: string) => {
    if (!setInlineRename) {
      return
    }

    const value = getProjectDisplayName(targetProjectRoot)
    setInlineRename({
      target: { kind: "project", projectRoot: targetProjectRoot },
      value,
      cursor: value.length,
    })
    setStatusMessage(`Editing ${value}`)
  }

  const startInlineRenameForSelection = () => {
    const selectedPane = selectedIndex < panes.length ? panes[selectedIndex] : undefined
    if (selectedPane) {
      startPaneInlineRename(selectedPane)
      return
    }

    startProjectInlineRename(getActiveProjectRoot())
  }

  const persistWorktreeDisplayName = (pane: PsychePane, displayName?: string) => {
    if (!pane.worktreePath) {
      return
    }

    const existingMetadata = readWorktreeMetadata(pane.worktreePath) || {}
    writeWorktreeMetadata(pane.worktreePath, {
      ...existingMetadata,
      displayName,
    })
  }

  const commitInlineRename = async (state: InlineRenameState) => {
    const normalizedName = sanitizePaneDisplayName(state.value)
    if (normalizedName.length > MAX_INLINE_NAME_LENGTH) {
      setStatusMessage(`Names must be ${MAX_INLINE_NAME_LENGTH} characters or fewer`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    if (state.target.kind === "pane") {
      const paneId = state.target.paneId
      const pane = panes.find((candidate) => candidate.id === paneId)
      if (!pane) {
        setInlineRename?.(null)
        return
      }

      const nextDisplayName = normalizedName && normalizedName !== pane.slug
        ? normalizedName
        : undefined
      const currentDisplayName = sanitizePaneDisplayName(pane.displayName || "") || undefined
      if (currentDisplayName === nextDisplayName) {
        setInlineRename?.(null)
        setStatusMessage(`Pane name unchanged: ${getPaneDisplayName(pane)}`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        return
      }

      const updatedPane: PsychePane = { ...pane, displayName: nextDisplayName }
      const updatedPanes = panes.map((candidate) =>
        candidate.id === pane.id ? updatedPane : candidate
      )

      persistWorktreeDisplayName(pane, nextDisplayName)
      await savePanes(updatedPanes, panes)
      try {
        const sessionProjectRoot = StateManager.getInstance().getState().projectRoot
        await TmuxService.getInstance().setPaneTitle(
          pane.paneId,
          getPaneTmuxTitle(updatedPane, sessionProjectRoot || projectRoot)
        )
      } catch {
        // Periodic title enforcement will reconcile transient tmux failures.
      }

      setInlineRename?.(null)
      const savedName = getPaneDisplayName(updatedPane)
      setStatusMessage(nextDisplayName
        ? `Renamed pane to "${savedName}"`
        : `Reset pane name to "${savedName}"`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const targetProjectRoot = state.target.projectRoot
    const nextProjectName = normalizedName || path.basename(targetProjectRoot) || "project"
    const updatedProjects = setSidebarProjectName(
      sidebarProjects,
      targetProjectRoot,
      nextProjectName
    )
    const updatedPanes = panes.map((pane) =>
      sameSidebarProjectRoot(getPaneProjectRoot(pane, projectRoot), targetProjectRoot)
        ? { ...pane, projectName: nextProjectName }
        : pane
    )
    const panesChanged = updatedPanes.some((pane, index) =>
      pane.projectName !== panes[index]?.projectName
    )
    const projectsChanged = updatedProjects !== sidebarProjects

    if (!panesChanged && !projectsChanged) {
      setInlineRename?.(null)
      setStatusMessage(`Project name unchanged: ${nextProjectName}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    if (projectsChanged) {
      await saveSidebarProjects(updatedProjects)
    }
    if (panesChanged) {
      await savePanes(updatedPanes, panes)
    }

    setInlineRename?.(null)
    setStatusMessage(`Renamed project to "${nextProjectName}"`)
    setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
  }

  const updateInlineRename = (updater: (state: InlineRenameState) => InlineRenameState) => {
    setInlineRename?.((current) => current ? updater(current) : current)
  }

  const insertInlineRenameText = (value: string) => {
    const cleaned = value.replace(/[\x00-\x1f\x7f]/g, " ")
    if (!cleaned) {
      return
    }

    updateInlineRename((state) => {
      const before = state.value.slice(0, state.cursor)
      const after = state.value.slice(state.cursor)
      const nextValue = `${before}${cleaned}${after}`.slice(0, MAX_INLINE_NAME_LENGTH)
      const nextCursor = Math.min(
        MAX_INLINE_NAME_LENGTH,
        state.cursor + cleaned.length
      )
      return { ...state, value: nextValue, cursor: nextCursor }
    })
  }

  const handleInlineRenameInput = async (input: string, key: Key): Promise<boolean> => {
    if (!inlineRename) {
      return false
    }

    if (key.escape || (key.ctrl && input === "c")) {
      setInlineRename?.(null)
      setStatusMessage("Rename cancelled")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return true
    }

    if (key.return) {
      await commitInlineRename(inlineRename)
      return true
    }

    if (key.leftArrow) {
      updateInlineRename((state) => ({
        ...state,
        cursor: Math.max(0, state.cursor - 1),
      }))
      return true
    }

    if (key.rightArrow) {
      updateInlineRename((state) => ({
        ...state,
        cursor: Math.min(state.value.length, state.cursor + 1),
      }))
      return true
    }

    if (key.ctrl && input === "a") {
      updateInlineRename((state) => ({ ...state, cursor: 0 }))
      return true
    }

    if (key.ctrl && input === "e") {
      updateInlineRename((state) => ({ ...state, cursor: state.value.length }))
      return true
    }

    if (key.backspace || key.delete || input === "\x7f" || input === "\x08") {
      updateInlineRename((state) => {
        if (state.cursor <= 0) {
          return state
        }

        return {
          ...state,
          value: state.value.slice(0, state.cursor - 1) + state.value.slice(state.cursor),
          cursor: state.cursor - 1,
        }
      })
      return true
    }

    if (input && !key.ctrl && !key.meta && !input.startsWith("\x1b")) {
      insertInlineRenameText(input)
      return true
    }

    return true
  }

  return {
    startPaneInlineRename,
    startProjectInlineRename,
    startInlineRenameForSelection,
    handleInlineRenameInput,
  }
}
