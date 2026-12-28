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
    if (Number.isInteger(pid) && pid > 0) {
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
  } catch (_e) {
    // Fall through to other tracker lookups.
  }
  try {
    if (typeof tabTracker !== "undefined" && tabTracker?.getId) {
      return tabTracker;
    }
  } catch (_e) {
    // Fall through.
  }
  try {
    if (context?.extension?.tabManager?.tabTracker?.getId) {
      return context.extension.tabManager.tabTracker;
    }
  } catch (_e) {
    // Fall through.
  }
  return null;
}

function safeCall(fn, fallback) {
  try {
    return fn();
  } catch (_e) {
    return fallback;
  }
}

function hasSplitMarker(node) {
  if (!node) return false;
  return Boolean(
    safeCall(() => node.hasAttribute?.("zen-split") === true, false) ||
      safeCall(() => {
        const value = node.getAttribute?.("zen-split");
        return value !== null && value !== undefined;
      }, false)
  );
}

function detectZenSplit(tab) {
  if (hasSplitMarker(tab)) return true;
  const browser = safeCall(() => tab.linkedBrowser, null);
  if (hasSplitMarker(browser)) return true;
  for (const node of [browser, tab]) {
    if (!node) continue;
    const container = safeCall(
      () =>
        typeof node.closest === "function"
          ? node.closest(".browserSidebarContainer")
          : null,
      null
    );
    if (hasSplitMarker(container)) return true;
    const splitContainers = safeCall(
      () =>
        typeof node.querySelectorAll === "function"
          ? node.querySelectorAll(".browserSidebarContainer[zen-split]")
          : null,
      null
    );
    if (splitContainers && splitContainers.length > 0) return true;
  }
  return false;
}

this.zenSlimEngine = class extends ExtensionAPI {
  getAPI(context) {
    if (!context || !context.extension) {
      throw new Error(
        "zenSlimEngine is only available in the addon_parent scope"
      );
    }

    return {
      zenSlimEngine: {
        async getTabDetails() {
          const tracker = getTabTracker(context);
          if (!tracker || typeof tracker.getId !== "function") {
            throw new Error("zenSlimEngine: tab tracker unavailable in scope");
          }

          const results = [];
          const seenTabs = new Set();
          let wm;
          try {
            wm = Services.wm.getEnumerator("navigator:browser");
          } catch (_e) {
            throw new Error("zenSlimEngine: browser window enumerator unavailable");
          }

          while (wm.hasMoreElements()) {
            let win = null;
            try {
              win = wm.getNext();
            } catch (_e) {
              continue;
            }
            if (!win || win.closed) {
              continue;
            }

            const activeWsId = safeCall(
              () =>
                String(
                  win.gZenWorkspaces?.activeWorkspace ||
                    win.gZenWorkspaces?.activeWorkspaceElement?.getAttribute?.(
                      "id"
                    ) ||
                    ""
                ),
              ""
            );

            let tabs = [];
            try {
              if (win.gZenWorkspaces?.allStoredTabs) {
                tabs = Array.from(win.gZenWorkspaces.allStoredTabs);
              } else if (win.gBrowser?.tabs) {
                tabs = Array.from(win.gBrowser.tabs);
              }
            } catch (_e) {
              tabs = safeCall(
                () => (win.gBrowser?.tabs ? Array.from(win.gBrowser.tabs) : []),
                []
              );
            }

            for (const tab of tabs) {
              if (!tab || seenTabs.has(tab)) {
                continue;
              }
              seenTabs.add(tab);

              let tabId = -1;
              try {
                tabId = tracker.getId(tab);
              } catch (_e) {
                continue;
              }
              if (!Number.isInteger(tabId) || tabId < 0) {
                continue;
              }

              const pidSet = new Set();
              let hasWebRTC = false;
              let hasBeforeUnload = false;
              let isDiscarded = false;

              safeCall(() => {
                isDiscarded = !tab.linkedPanel;
                const browser = tab.linkedBrowser;
                if (!browser) {
                  return;
                }
                hasBeforeUnload = Boolean(
                  browser.hasBeforeUnload ||
                    browser.browsingContext?.currentWindowGlobal
                      ?.hasBeforeUnload
                );
                const bc = browser.browsingContext;
                if (bc) {
                  collectOsPids(bc, pidSet);
                  const peerFn = bc.currentWindowGlobal?.hasActivePeerConnections;
                  hasWebRTC =
                    typeof peerFn === "function"
                      ? Boolean(peerFn.call(bc.currentWindowGlobal))
                      : false;
                }
              }, undefined);

              let workspaceId = "";
              let isSplit = false;
              let isEssential = false;
              let isGlance = false;
              let isEmptyTab = false;
              let isPiP = false;
              safeCall(() => {
                workspaceId = String(tab.getAttribute?.("zen-workspace-id") || "");
                isSplit = detectZenSplit(tab);
                isEssential = Boolean(tab.hasAttribute?.("zen-essential"));
                isGlance = Boolean(tab.hasAttribute?.("zen-glance-tab"));
                isEmptyTab = Boolean(tab.hasAttribute?.("zen-empty-tab"));
                isPiP = Boolean(
                  tab.pictureinpicture || tab.linkedBrowser?.pictureinpicture
                );
              }, undefined);

              const inActiveWorkspace =
                !workspaceId || !activeWsId || workspaceId === activeWsId;

              results.push({
                id: tabId,
                os_pids: Array.from(pidSet).filter(
                  (pid) => Number.isInteger(pid) && pid > 0
                ),
                workspace_id: workspaceId,
                in_active_workspace: Boolean(inActiveWorkspace),
                is_split: Boolean(isSplit),
                is_essential: Boolean(isEssential),
                is_glance: Boolean(isGlance),
                is_empty_tab: Boolean(isEmptyTab),
                is_pip: Boolean(isPiP),
                has_webrtc: Boolean(hasWebRTC),
                has_before_unload: Boolean(hasBeforeUnload),
                is_discarded: Boolean(isDiscarded),
              });
            }
          }

          return results;
        },

        async minimizeMemory() {
          const started = Date.now();
          let droppedPreload = false;

          safeCall(() => {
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
          }, undefined);

          let mgr = null;
          try {
            mgr = Cc["@mozilla.org/memory-reporter-manager;1"].getService(
              Ci.nsIMemoryReporterManager
            );
          } catch (_e) {
            return {
              ok: false,
              error: "memory reporter unavailable",
              elapsed_ms: Date.now() - started,
              dropped_preload: droppedPreload,
            };
          }

          const completed = await new Promise((resolve) => {
            let settled = false;
            const finish = (value) => {
              if (settled) {
                return;
              }
              settled = true;
              clearTimeout(timer);
              resolve(value);
            };
            const timer = setTimeout(
              () => finish(false),
              10000
            );
            try {
              mgr.minimizeMemoryUsage(() => finish(true));
            } catch (_e) {
              finish(false);
            }
          });

          const result = {
            ok: Boolean(completed),
            elapsed_ms: Date.now() - started,
            dropped_preload: droppedPreload,
          };
          if (!completed) {
            result.error = "minimizeMemory timed out";
          }
          return result;
        },
      },
    };
  }
};
