/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

/* global ExtensionAPI, Services, Cc, Ci, ChromeUtils, tabTracker */

function collectOsPids(bc, outSet) {
  if (!bc) {
    return;
  }
  try {
    const pid = bc.currentWindowGlobal?.osPid;
    if (typeof pid === "number" && pid > 0) {
      outSet.add(pid);
    }
  } catch (_e) {
    // Frame may be navigating or torn down.
  }
  try {
    const children = bc.children;
    if (children) {
      for (const child of children) {
        collectOsPids(child, outSet);
      }
    }
  } catch (_e) {
    // Ignore transient teardown errors.
  }
}

function getTabTracker(context) {
  try {
    const { ExtensionParent } = ChromeUtils.importESModule(
      "resource://gre/modules/ExtensionParent.sys.mjs"
    );
    const tracker = ExtensionParent?.apiManager?.global?.tabTracker;
    if (tracker?.getId) {
      return tracker;
    }
  } catch (_e) {}
  try {
    if (typeof tabTracker !== "undefined" && tabTracker?.getId) {
      return tabTracker;
    }
  } catch (_e) {}
  try {
    if (context?.extension?.tabManager?.tabTracker?.getId) {
      return context.extension.tabManager.tabTracker;
    }
  } catch (_e) {}
  return null;
}

this.zenSlimEngine = class extends ExtensionAPI {
  getAPI(context) {
    return {
      zenSlimEngine: {
        async getTabDetails() {
          const tracker = getTabTracker(context);
          const results = [];
          const seenTabs = new Set();
          const wm = Services.wm.getEnumerator("navigator:browser");

          while (wm.hasMoreElements()) {
            const win = wm.getNext();
            if (!win || win.closed) {
              continue;
            }
            let activeWsId = "";
            try {
              activeWsId =
                win.gZenWorkspaces?.activeWorkspace ||
                win.gZenWorkspaces?.activeWorkspaceElement?.getAttribute?.(
                  "id"
                ) ||
                "";
            } catch (_e) {}

            let tabs = [];
            try {
              if (win.gZenWorkspaces?.allStoredTabs) {
                tabs = Array.from(win.gZenWorkspaces.allStoredTabs);
              } else if (win.gBrowser?.tabs) {
                tabs = Array.from(win.gBrowser.tabs);
              }
            } catch (_e) {
              if (win.gBrowser?.tabs) {
                tabs = Array.from(win.gBrowser.tabs);
              }
            }

            for (const tab of tabs) {
              if (!tab || seenTabs.has(tab)) {
                continue;
              }
              seenTabs.add(tab);

              let tabId = -1;
              try {
                if (tracker) {
                  tabId = tracker.getId(tab);
                }
              } catch (_e) {
                continue;
              }
              if (typeof tabId !== "number" || tabId < 0) {
                continue;
              }

              const pidSet = new Set();
              let hasWebRTC = false;
              let hasBeforeUnload = false;
              let isDiscarded = false;
              try {
                const browser = tab.linkedBrowser;
                isDiscarded = !tab.linkedPanel;
                if (browser) {
                  hasBeforeUnload = Boolean(browser.hasBeforeUnload);
                  const bc = browser.browsingContext;
                  if (bc) {
                    collectOsPids(bc, pidSet);
                    hasWebRTC = Boolean(
                      bc.currentWindowGlobal?.hasActivePeerConnections?.()
                    );
                  }
                }
              } catch (_e) {}

              let workspaceId = "";
              let isSplit = false;
              let isEssential = false;
              let isGlance = false;
              let isEmptyTab = false;
              let isPiP = false;
              let title = "";
              try {
                workspaceId = tab.getAttribute?.("zen-workspace-id") || "";
                isSplit = Boolean(tab.hasAttribute?.("zen-split"));
                isEssential = Boolean(tab.hasAttribute?.("zen-essential"));
                isGlance = Boolean(tab.hasAttribute?.("zen-glance-tab"));
                isEmptyTab = Boolean(tab.hasAttribute?.("zen-empty-tab"));
                isPiP = Boolean(tab.pictureinpicture);
                title = String(tab.label || "");
              } catch (_e) {}

              const inActiveWorkspace =
                !workspaceId || !activeWsId || workspaceId === activeWsId;

              results.push({
                id: tabId,
                os_pids: Array.from(pidSet),
                workspace_id: workspaceId,
                in_active_workspace: inActiveWorkspace,
                title,
                is_split: isSplit,
                is_essential: isEssential,
                is_glance: isGlance,
                is_empty_tab: isEmptyTab,
                is_pip: isPiP,
                has_webrtc: hasWebRTC,
                has_before_unload: hasBeforeUnload,
                is_discarded: isDiscarded,
              });
            }
          }

          return results;
        },

        async minimizeMemory() {
          const started = Date.now();
          let droppedPreload = false;
          try {
            const { NewTabPagePreloading } = ChromeUtils.importESModule(
              "resource:///modules/NewTabPagePreloading.sys.mjs"
            );
            const wm = Services.wm.getEnumerator("navigator:browser");
            while (wm.hasMoreElements()) {
              const win = wm.getNext();
              if (win && !win.closed && win.gBrowser?.preloadedBrowser) {
                NewTabPagePreloading.removePreloadedBrowser(win);
                droppedPreload = true;
              }
            }
          } catch (_e) {
            // Module path may differ across Gecko versions.
          }

          const mgr = Cc["@mozilla.org/memory-reporter-manager;1"].getService(
            Ci.nsIMemoryReporterManager
          );
          await new Promise((resolve) => {
            try {
              mgr.minimizeMemoryUsage(() => resolve());
            } catch (_e) {
              resolve();
            }
          });

          return {
            ok: true,
            elapsed_ms: Date.now() - started,
            dropped_preload: droppedPreload,
          };
        },
      },
    };
  }
};
