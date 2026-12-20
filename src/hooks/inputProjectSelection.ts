import path from "path"
import type { SidebarProject } from "../types.js"
import { STATUS_MESSAGE_DURATION_SHORT, STATUS_MESSAGE_DURATION_LONG } from "../constants/timing.js"
import { getPaneProjectName, getPaneProjectRoot } from "../utils/paneProject.js"
import { buildProjectActionLayout, getProjectActionByIndex } from "../utils/projectActions.js"
import {
  addSidebarProject,
  getAutoSidebarProjectColorTheme,
  getSidebarProjectColorTheme,
  hasSidebarProject,
  removeSidebarProject,
  sameSidebarProjectRoot,
} from "../utils/sidebarProjects.js"
import { SettingsManager } from "../utils/settingsManager.js"
import type { UseInputHandlingParams } from "./useInputHandling.js"

type Inputs = Pick<UseInputHandlingParams,
  | "panes"
  | "selectedIndex"
  | "setSelectedIndex"
  | "popupManager"
  | "setStatusMessage"
  | "sidebarProjects"
  | "saveSidebarProjects"
  | "projectRoot"
  | "projectActionItems"
>

export function createProjectSelectionActions(
  params: Inputs,
) {
  const {
    panes,
    selectedIndex,
    setSelectedIndex,
    popupManager,
    setStatusMessage,
    sidebarProjects,
    saveSidebarProjects,
    projectRoot,
    projectActionItems,
  } = params

  const selectProjectAction = (
    targetProjectRoot: string,
    projectsToRender: SidebarProject[] = sidebarProjects
  ) => {
    const actionLayout = buildProjectActionLayout(
      panes,
      projectsToRender,
      projectRoot,
      path.basename(projectRoot)
    )
    const selectedAction = actionLayout.actionItems.find(
      (action) =>
        action.kind === "new-agent" &&
        sameSidebarProjectRoot(action.projectRoot, targetProjectRoot)
    )
    if (selectedAction) {
      setSelectedIndex(selectedAction.index)
    }
  }

  const handleAddProjectToSidebar = async () => {
    const selectedAction = getProjectActionByIndex(projectActionItems, selectedIndex)
    const selectedPane = selectedIndex < panes.length ? panes[selectedIndex] : undefined
    const defaultProjectPath = selectedPane
      ? getPaneProjectRoot(selectedPane, projectRoot)
      : (selectedAction?.projectRoot || projectRoot)

    const requestedProjectPath = await popupManager.launchProjectSelectPopup(
      defaultProjectPath,
      defaultProjectPath
    )

    if (!requestedProjectPath) {
      return
    }

    const resolveProjectTheme = (targetProjectRoot: string) =>
      getSidebarProjectColorTheme(sidebarProjects, targetProjectRoot)
      || new SettingsManager(targetProjectRoot).getSettings().colorTheme

    try {
      const { resolveProjectRootFromPath } = await import("../utils/projectRoot.js")
      const resolved = resolveProjectRootFromPath(requestedProjectPath, projectRoot)
      const nextProjects = addSidebarProject(sidebarProjects, {
        ...resolved,
        colorTheme: getAutoSidebarProjectColorTheme(
          sidebarProjects,
          resolved,
          resolveProjectTheme
        ),
        colorThemeSource: 'auto',
      })

      if (nextProjects === sidebarProjects) {
        selectProjectAction(resolved.projectRoot)
        setStatusMessage(`${resolved.projectName} is already in the sidebar`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
        return
      }

      const savedProjects = await saveSidebarProjects(nextProjects)
      selectProjectAction(resolved.projectRoot, savedProjects)
      setStatusMessage(`Added ${resolved.projectName} to the sidebar`)
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
    } catch (error: any) {
      const {
        createEmptyGitProject,
        inspectProjectCreationTarget,
      } = await import("../utils/projectRoot.js")
      const target = inspectProjectCreationTarget(requestedProjectPath, projectRoot)

      if (target.state !== "missing" && target.state !== "empty_directory") {
        const message = target.state === "directory_not_empty"
          ? `Directory is not a git repository and is not empty: ${target.absolutePath}. New projects can only be created in a missing or empty directory.`
          : (error?.message || "Invalid project path")
        setStatusMessage(message)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
        return
      }

      const confirmMessage = target.state === "missing"
        ? `This project does not exist yet:\n${target.absolutePath}\n\nCreate a new empty git repository here?`
        : `This directory is not a git repository:\n${target.absolutePath}\n\nInitialize a new empty git repository here?`
      const shouldCreateProject = await popupManager.launchConfirmPopup(
        "Create Project",
        confirmMessage,
        "Create Project",
        "Cancel",
        projectRoot
      )

      if (!shouldCreateProject) {
        return
      }

      try {
        setStatusMessage(`Creating ${path.basename(target.absolutePath) || "project"}...`)
        const createdProject = createEmptyGitProject(requestedProjectPath, projectRoot)
        const nextProjects = addSidebarProject(sidebarProjects, {
          ...createdProject,
          colorTheme: getAutoSidebarProjectColorTheme(
            sidebarProjects,
            createdProject,
            resolveProjectTheme
          ),
          colorThemeSource: 'auto',
        })

        if (nextProjects === sidebarProjects) {
          selectProjectAction(createdProject.projectRoot)
          setStatusMessage(`${createdProject.projectName} is already in the sidebar`)
          setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
          return
        }

        const savedProjects = await saveSidebarProjects(nextProjects)
        selectProjectAction(createdProject.projectRoot, savedProjects)
        setStatusMessage(`Created ${createdProject.projectName} and added it to the sidebar`)
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      } catch (creationError: any) {
        setStatusMessage(creationError?.message || "Failed to create project")
        setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      }
    }
  }

  const handleRemoveProjectFromSidebar = async (targetProjectRoot: string) => {
    if (sameSidebarProjectRoot(targetProjectRoot, projectRoot)) {
      setStatusMessage("The session project cannot be removed from the sidebar")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const projectHasPanes = panes.some((pane) =>
      sameSidebarProjectRoot(getPaneProjectRoot(pane, projectRoot), targetProjectRoot)
    )
    if (projectHasPanes) {
      setStatusMessage("Close this project's panes before removing it from the sidebar")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_LONG)
      return
    }

    if (!hasSidebarProject(sidebarProjects, targetProjectRoot)) {
      setStatusMessage("Project is not in the sidebar")
      setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
      return
    }

    const updatedProjects = removeSidebarProject(sidebarProjects, targetProjectRoot)
    const savedProjects = await saveSidebarProjects(updatedProjects)
    selectProjectAction(projectRoot, savedProjects)
    setStatusMessage(`Removed ${path.basename(targetProjectRoot)} from the sidebar`)
    setTimeout(() => setStatusMessage(""), STATUS_MESSAGE_DURATION_SHORT)
  }

  const getActiveProjectRoot = (): string => {
    const selectedPane = selectedIndex < panes.length ? panes[selectedIndex] : undefined
    if (selectedPane) {
      return getPaneProjectRoot(selectedPane, projectRoot)
    }

    const selectedAction = getProjectActionByIndex(projectActionItems, selectedIndex)
    return selectedAction?.projectRoot || projectRoot
  }

  const getProjectDisplayName = (targetProjectRoot: string): string => {
    const sidebarProject = sidebarProjects.find((project) =>
      sameSidebarProjectRoot(project.projectRoot, targetProjectRoot)
    )
    if (sidebarProject?.projectName) {
      return sidebarProject.projectName
    }

    const pane = panes.find((candidate) =>
      sameSidebarProjectRoot(getPaneProjectRoot(candidate, projectRoot), targetProjectRoot)
    )
    if (pane) {
      return getPaneProjectName(pane, projectRoot)
    }

    const action = projectActionItems.find((candidate) =>
      sameSidebarProjectRoot(candidate.projectRoot, targetProjectRoot)
    )
    return action?.projectName || path.basename(targetProjectRoot) || "project"
  }

  return {
    handleAddProjectToSidebar,
    handleRemoveProjectFromSidebar,
    getActiveProjectRoot,
    getProjectDisplayName,
  }
}
