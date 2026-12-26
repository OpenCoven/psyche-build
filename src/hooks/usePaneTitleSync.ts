import { useEffect, useRef } from "react"
import type { PsychePane, SidebarProject } from "../types.js"
import { TmuxService } from "../services/TmuxService.js"
import { getPsycheThemePalette } from "../theme/colors.js"
import { getPaneColorTheme } from "../utils/paneColors.js"
import {
  flushPaneOptionCacheChanges,
  getPaneTitlePrefixValue,
  paneNeedsAnimatedTitlePrefix,
  pruneDeadPaneOptionCacheEntries,
  startPaneOptionSyncEffect,
  type PaneOptionCacheChange,
  PANE_TITLE_BUSY_FRAMES,
  PANE_TITLE_SPINNER_INTERVAL_MS,
} from "../utils/paneTitlePrefix.js"
import { getPaneTmuxDisplayTitle } from "../utils/paneTitle.js"

// Cache lifetime follows the mounted TUI, across selection and theme changes.
export function usePaneTitleCache() {
  const paneTitlePrefixCacheRef = useRef(new Map<string, string>())
  const paneTitleLabelCacheRef = useRef(new Map<string, string>())
  const paneActiveBorderStyleCacheRef = useRef(new Map<string, string>())
  const paneTitleSpinnerFrameRef = useRef(0)
  return {
    paneTitlePrefixCacheRef,
    paneTitleLabelCacheRef,
    paneActiveBorderStyleCacheRef,
    paneTitleSpinnerFrameRef,
  }
}

interface TitleContext {
  panes: PsychePane[]
  sidebarProjects: SidebarProject[]
  sessionProjectRoot: string
  projectName: string
  activeBorderPaneId: string | undefined
  sessionName: string
  controlPaneId: string | undefined
  controlPaneActiveBorderStyle: string
  focusedPane: PsychePane | undefined
}

export function usePaneTitleSync(cache: ReturnType<typeof usePaneTitleCache>, context: TitleContext) {
  const {
    paneTitlePrefixCacheRef,
    paneTitleLabelCacheRef,
    paneActiveBorderStyleCacheRef,
    paneTitleSpinnerFrameRef,
  } = cache
  const {
    panes,
    sidebarProjects,
    sessionProjectRoot,
    projectName,
    activeBorderPaneId,
    sessionName,
    controlPaneId,
    controlPaneActiveBorderStyle,
    focusedPane,
  } = context

  // Depend on individual inputs so unrelated renders don't restart the spinner.
  useEffect(() => {
    if (!process.env.TMUX) {
      return
    }

    const tmuxService = TmuxService.getInstance()
    const syncPaneTitlePrefixes = () => {
      const cachedPrefixes = paneTitlePrefixCacheRef.current
      const cachedLabels = paneTitleLabelCacheRef.current
      const cachedActiveBorderStyles = paneActiveBorderStyleCacheRef.current
      const activePaneIds = new Set(panes.map((pane) => pane.paneId))
      const livePaneIds = new Set(activePaneIds)
      if (controlPaneId) {
        livePaneIds.add(controlPaneId)
      }
      const activeBorderStylePaneIds = livePaneIds

      pruneDeadPaneOptionCacheEntries(cachedPrefixes, livePaneIds)
      pruneDeadPaneOptionCacheEntries(cachedLabels, livePaneIds)
      pruneDeadPaneOptionCacheEntries(cachedActiveBorderStyles, livePaneIds)

      const paneOptionChanges: PaneOptionCacheChange[] = []

      for (const paneId of Array.from(cachedPrefixes.keys())) {
        if (!activePaneIds.has(paneId)) {
          paneOptionChanges.push({
            cache: cachedPrefixes,
            mutation: {
              paneId,
              option: '@psyche_title_prefix',
              unset: true,
            },
          })
        }
      }
      for (const paneId of Array.from(cachedLabels.keys())) {
        if (!activePaneIds.has(paneId)) {
          paneOptionChanges.push({
            cache: cachedLabels,
            mutation: {
              paneId,
              option: '@psyche_title_label',
              unset: true,
            },
          })
        }
      }
      for (const paneId of Array.from(cachedActiveBorderStyles.keys())) {
        if (!activeBorderStylePaneIds.has(paneId)) {
          paneOptionChanges.push({
            cache: cachedActiveBorderStyles,
            mutation: {
              paneId,
              option: '@psyche_active_border_style',
              unset: true,
            },
          })
        }
      }

      for (const pane of panes) {
        const paneThemeName = getPaneColorTheme(
          pane,
          sidebarProjects,
          sessionProjectRoot
        )
        const prefixValue = getPaneTitlePrefixValue(
          pane,
          sidebarProjects,
          sessionProjectRoot,
          paneTitleSpinnerFrameRef.current
        )
        const labelValue = getPaneTmuxDisplayTitle(
          pane,
          sessionProjectRoot,
          projectName
        )
        const activeBorderStyle = `fg=colour${getPsycheThemePalette(paneThemeName).activeBorder}`

        paneOptionChanges.push({
          cache: cachedPrefixes,
          mutation: {
            paneId: pane.paneId,
            option: '@psyche_title_prefix',
            value: prefixValue,
          },
        })

        paneOptionChanges.push({
          cache: cachedLabels,
          mutation: {
            paneId: pane.paneId,
            option: '@psyche_title_label',
            value: labelValue,
          },
        })

        paneOptionChanges.push({
          cache: cachedActiveBorderStyles,
          mutation: {
            paneId: pane.paneId,
            option: '@psyche_active_border_style',
            value: activeBorderStyle,
          },
        })

        if (pane.paneId === activeBorderPaneId) {
          tmuxService.setSessionOptionSync(
            sessionName,
            'pane-active-border-style',
            activeBorderStyle
          )
        }
      }

      if (controlPaneId) {
        paneOptionChanges.push({
          cache: cachedActiveBorderStyles,
          mutation: {
            paneId: controlPaneId,
            option: '@psyche_active_border_style',
            value: controlPaneActiveBorderStyle,
          },
        })
      }

      const paneOptionsFlushed = flushPaneOptionCacheChanges(
        paneOptionChanges,
        (mutations) => tmuxService.updatePaneOptionsSync(mutations)
      )

      if (!focusedPane) {
        tmuxService.setSessionOptionSync(
          sessionName,
          'pane-active-border-style',
          controlPaneActiveBorderStyle
        )
      }

      return paneOptionsFlushed
    }

    const hasAnimatedPrefix = panes.some(paneNeedsAnimatedTitlePrefix)
    if (!hasAnimatedPrefix) {
      paneTitleSpinnerFrameRef.current = 0
    }

    return startPaneOptionSyncEffect({
      hasAnimatedPrefix,
      sync: syncPaneTitlePrefixes,
      advanceFrame: () => {
        paneTitleSpinnerFrameRef.current = (
          paneTitleSpinnerFrameRef.current + 1
        ) % PANE_TITLE_BUSY_FRAMES.length
      },
      intervalMs: PANE_TITLE_SPINNER_INTERVAL_MS,
    })
  }, [
    panes,
    sidebarProjects,
    sessionProjectRoot,
    projectName,
    activeBorderPaneId,
    sessionName,
    controlPaneId,
    controlPaneActiveBorderStyle,
    focusedPane,
  ])
}
