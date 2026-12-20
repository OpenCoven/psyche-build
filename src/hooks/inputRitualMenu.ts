import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import {
  captureRitualFromSession,
  getProjectDefaultRitualId,
  listAvailableRituals,
  loadRitual,
  saveProjectRitual,
  setProjectDefaultRitualId,
  type RitualDefinition,
} from "../utils/rituals.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "popupManager"
  | "setStatusMessage"
  | "openRitual"
  | "sidebarProjects"
>

export function createRitualMenuActions(
  params: Inputs,
  completeStartupPrimerAfterAction: () => void,
  getActiveProjectRoot: () => string,
) {
  const {
    panes,
    popupManager,
    setStatusMessage,
    openRitual,
    sidebarProjects,
  } = params

  const formatRitualDescription = (ritual: RitualDefinition): string => {
    const paneCount = ritual.projects.reduce(
      (count, project) => count + project.panes.length,
      0
    )
    const scopeLabel = ritual.scope === "builtin" ? "built-in" : "project"
    const paneLabel = `${paneCount} pane${paneCount === 1 ? "" : "s"}`
    return ritual.description
      ? `${ritual.description} (${scopeLabel}, ${paneLabel})`
      : `${scopeLabel}, ${paneLabel}`
  }

  const chooseRitual = async (
    title: string,
    message: string,
    activeProjectRoot: string,
    defaultRitualId?: string
  ): Promise<RitualDefinition | null> => {
    const rituals = listAvailableRituals(activeProjectRoot)
    if (rituals.length === 0) {
      setStatusMessage("No rituals available")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return null
    }

    const selectedRitualId = await popupManager.launchChoicePopup(
      title,
      message,
      rituals.map((ritual) => ({
        id: ritual.id,
        label: ritual.id === defaultRitualId
          ? `${ritual.name} (default)`
          : ritual.name,
        description: formatRitualDescription(ritual),
        default: ritual.id === defaultRitualId,
      })),
      undefined,
      activeProjectRoot
    )

    if (!selectedRitualId) {
      return null
    }

    return loadRitual(activeProjectRoot, selectedRitualId)
  }

  const handleSaveCurrentSetupAsRitual = async (activeProjectRoot: string) => {
    const ritualName = await popupManager.launchInputPopup(
      "Save Ritual",
      "Name this reusable setup. psyche will save projects, pane kinds, prompts, and agent preferences.",
      "Review Stack",
      "",
      activeProjectRoot
    )

    if (!ritualName?.trim()) {
      return
    }

    try {
      const ritual = captureRitualFromSession({
        name: ritualName,
        projectRoot: activeProjectRoot,
        panes,
        sidebarProjects,
      })
      const saved = saveProjectRitual(activeProjectRoot, ritual)
      setStatusMessage(`Saved ritual: ${saved.name}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      setStatusMessage(error?.message || "Failed to save ritual")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    }
  }

  const handleAttachDefaultRitual = async (activeProjectRoot: string) => {
    const ritual = await chooseRitual(
      "Attach Default Ritual",
      "Choose the ritual this project should offer by default.",
      activeProjectRoot,
      getProjectDefaultRitualId(activeProjectRoot)
    )

    if (!ritual) {
      return
    }

    setProjectDefaultRitualId(activeProjectRoot, ritual.id)
    setStatusMessage(`Default ritual set: ${ritual.name}`)
    setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
  }

  const handleRitualMenu = async () => {
    const activeProjectRoot = getActiveProjectRoot()
    const defaultRitualId = getProjectDefaultRitualId(activeProjectRoot)
    const rituals = listAvailableRituals(activeProjectRoot)
    const selected = await popupManager.launchChoicePopup(
      "Rituals",
      "Open or manage reusable project setups. Rituals create fresh panes and worktrees; they do not restore stale tmux snapshots.",
      [
        ...rituals.map((ritual) => ({
          id: `open:${ritual.id}`,
          label: ritual.id === defaultRitualId
            ? `${ritual.name} (default)`
            : ritual.name,
          description: formatRitualDescription(ritual),
          default: ritual.id === defaultRitualId,
        })),
        {
          id: "save-current",
          label: "Save current setup as ritual",
          description: "Capture the current projects, pane kinds, prompts, and agents.",
        },
        {
          id: "attach-default",
          label: "Attach default ritual to project",
          description: "Set which ritual this project should offer first.",
        },
        {
          id: "clear-default",
          label: "Clear project default ritual",
          description: "Keep rituals saved, but remove this project's default attachment.",
        },
      ],
      undefined,
      activeProjectRoot
    )

    if (!selected) {
      return
    }

    if (selected.startsWith("open:")) {
      const ritualId = selected.slice("open:".length)
      const ritual = loadRitual(activeProjectRoot, ritualId)
      if (!ritual) {
        setStatusMessage("Ritual no longer exists")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        return
      }

      completeStartupPrimerAfterAction()
      await openRitual(ritual, activeProjectRoot)
      return
    }

    if (selected === "save-current") {
      await handleSaveCurrentSetupAsRitual(activeProjectRoot)
      return
    }

    if (selected === "attach-default") {
      await handleAttachDefaultRitual(activeProjectRoot)
      return
    }

    if (selected === "clear-default") {
      setProjectDefaultRitualId(activeProjectRoot)
      setStatusMessage("Project default ritual cleared")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    }
  }

  // ---------------------------------------------------------------------------
  // Bridge daemon handlers (:pair and :devices colon commands)
  // ---------------------------------------------------------------------------

  return { handleRitualMenu }
}
