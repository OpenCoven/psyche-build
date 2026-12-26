import path from "path"
import { randomUUID } from "node:crypto"
import type { PsychePane } from "../types.js"
import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import { getPaneProjectRoot } from "../utils/paneProject.js"
import { getPaneDisplayName } from "../utils/paneTitle.js"
import type { AgentName } from "../utils/agentLaunch.js"
import { summarizeOrchestrationWarnings } from "../orchestration/warnings.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "setIsCreatingPane"
  | "popupManager"
  | "setStatusMessage"
  | "savePanes"
  | "loadPanes"
  | "getAvailableAgentsForProject"
  | "panesFile"
  | "projectRoot"
>

export function createAgentAttachmentActions(
  params: Inputs,
) {
  const {
    panes,
    setIsCreatingPane,
    popupManager,
    setStatusMessage,
    savePanes,
    loadPanes,
    getAvailableAgentsForProject,
    panesFile,
    projectRoot,
  } = params

  const attachAgentsToPane = async (selectedPane: PsychePane) => {
    if (!selectedPane.worktreePath) {
      setStatusMessage("Cannot attach agent: this pane has no worktree")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const targetProjectRoot = getPaneProjectRoot(selectedPane, projectRoot)

    // Warn if agent is actively working
    if (selectedPane.agentStatus === "working") {
      const confirmed = await popupManager.launchConfirmPopup(
        "Agent Active",
        `Agent in "${getPaneDisplayName(selectedPane)}" is currently working. Attach another agent anyway?`,
        "Attach",
        "Cancel",
        targetProjectRoot
      )
      if (!confirmed) return
    }

    let selectedAgents: AgentName[] = []
    const targetAvailableAgents = getAvailableAgentsForProject(targetProjectRoot)
    if (targetAvailableAgents.length === 0) {
      setStatusMessage("No agents available")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    } else if (targetAvailableAgents.length === 1) {
      selectedAgents = [targetAvailableAgents[0]]
    } else {
      const agents = await popupManager.launchAgentChoicePopup(targetProjectRoot)
      if (agents === null) {
        return
      }
      if (agents.length === 0) {
        setStatusMessage("Select at least one agent")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        return
      }
      selectedAgents = agents
    }

    // Prompt input
    const promptValue = await popupManager.launchNewPanePopup(targetProjectRoot)
    if (!promptValue) return

    try {
      setIsCreatingPane(true)
      setStatusMessage(
        selectedAgents.length > 1
          ? `Attaching ${selectedAgents.length} agents...`
          : "Attaching agent..."
      )

      const { Orchestrator } = await import("../orchestration/orchestrator.js")
      const { createLocalPaneBackend } = await import("../orchestration/localPaneBackend.js")

      const existingWorktreeBase = {
        slug: selectedPane.slug,
        worktreePath: selectedPane.worktreePath!,
        branchName: selectedPane.branchName || selectedPane.slug,
      }

      const lanes = selectedAgents.map((agent) => ({
        id: `${agent}-attach`,
        mode: "shared-worktree" as const,
        agent,
        existingWorktree: existingWorktreeBase,
      }))

      const backend = createLocalPaneBackend({
        projectName: selectedPane.projectName || path.basename(targetProjectRoot),
        sessionProjectRoot: projectRoot,
        sessionConfigPath: panesFile,
        basePanes: panes,
        availableAgents: targetAvailableAgents,
        persistReusedPane: async (_pane, previousPanes, panesToPersist) => {
          await savePanes(panesToPersist, previousPanes)
        },
        persistOrchestrationMetadata: async (originatingPane, nextPane) => {
          await savePanes([nextPane], [originatingPane])
          return nextPane
        },
      })
      const orchestrator = new Orchestrator({ executeLane: backend.execute })

      const result = await orchestrator.execute({
        taskId: `attach-${Date.now()}`,
        operationId: `tui-attach-${randomUUID()}`,
        projectRoot: targetProjectRoot,
        prompt: promptValue,
        lanes,
      })

      const createdPanes = result.lanes.flatMap((lane) =>
        lane.status === "completed" && lane.pane ? [lane.pane] : []
      )
      const failures = result.lanes.filter((lane) => lane.status === "failed")
      const warningMessage = summarizeOrchestrationWarnings(
        result.lanes,
        failures.length > 0
          ? `${failures.length} lane${failures.length === 1 ? "" : "s"} failed`
          : undefined
      )

      if (createdPanes.length > 0 || failures.length > 0) {
        // createPane makes each pane durable while its reuse reservation is
        // held. Reload rather than replaying this stale React snapshot over
        // the cross-process registry.
        await loadPanes()
      }

      if (warningMessage) {
        setStatusMessage(warningMessage)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      } else if (failures.length === 0) {
        setStatusMessage(
          `Attached ${createdPanes.length} agent${createdPanes.length === 1 ? "" : "s"} to ${getPaneDisplayName(selectedPane)}`
        )
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      } else if (createdPanes.length === 0) {
        setStatusMessage(
          `Failed to attach agents: ${failures.map((f) => f.id).join(", ")}`
        )
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      } else {
        setStatusMessage(
          `Attached ${createdPanes.length}/${selectedAgents.length} agents to ${getPaneDisplayName(selectedPane)} (${failures.length} failed)`
        )
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      }
    } catch (error: any) {
      setStatusMessage(`Failed to attach agent: ${error.message}`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
    } finally {
      setIsCreatingPane(false)
    }
  }

  return { attachAgentsToPane }
}
