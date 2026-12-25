// Preload for extension contexts (MV3 service workers and chrome-extension:// pages), registered
// on each profile session after electron-chrome-extensions' own preload.
import { contextBridge, ipcRenderer } from "electron";
import { DNR_DEFAULTS_CHANNEL, EXTENSION_API_BRIDGE, EXTENSION_API_MAKERS } from "../shared/extension-manifest";
import { inExtensionContext } from "./extension-context";

const inExtension = inExtensionContext();

if (inExtension) {
  // Chromium also exposes the `browser` namespace, a separate object from `chrome`. Extensions
  // such as uBlock Origin Lite use it, so mirror the APIs electron-chrome-extensions added to
  // `chrome` (windows, permissions, contextMenus, ...) onto it.
  contextBridge.executeInMainWorld({
    args: [EXTENSION_API_BRIDGE, EXTENSION_API_MAKERS],
    func: (bridgeName: string, makersName: string) => {
      const g = globalThis as unknown as Record<string, unknown> & { chrome?: Record<string, unknown>; browser?: Record<string, unknown> };
      const { chrome, browser } = g;
      // electron-chrome-extensions defines chrome.topSites and chrome.downloads as stubs; `chrome`
      // is frozen by now but the namespace objects are not, so point them at Corvus (topSites at the
      // history, downloads at the download list; main/extension-apis.ts).
      const bridge = g[bridgeName] as { invoke(id: string, name: string, args: unknown[]): Promise<unknown> } | undefined;
      const makers = g[makersName] as { fn(name: string): unknown; event(name: string): unknown } | undefined;
      delete g[bridgeName];
      delete g[makersName];
      const runtime = chrome?.runtime as { id?: string; getManifest?: () => { permissions?: unknown } } | undefined;
      const permissions = runtime?.getManifest?.().permissions;
      const topSites = chrome?.topSites as { get?: unknown } | undefined;
      if (bridge && runtime?.id && topSites && Array.isArray(permissions) && permissions.includes("topSites")) {
        const id = runtime.id;
        topSites.get = (callback?: (sites: unknown) => void) => {
          const result = bridge.invoke(id, "topSites.get", []);
          if (!callback) return result;
          result.then(callback, () => callback([]));
          return undefined;
        };
      }
      const downloads = chrome?.downloads as Record<string, unknown> | undefined;
      if (makers && downloads) {
        // Without the permission too: the main process refuses the call and the extension hears why,
        // where the library's stubs would answer as if the download had gone well.
        const methods = ["download", "search", "pause", "resume", "cancel", "erase", "open", "show", "showDefaultFolder", "getFileIcon", "acceptDanger", "removeFile", "setUiOptions"];
        for (const name of methods) downloads[name] = makers.fn(`downloads.${name}`);
        for (const name of ["onCreated", "onChanged", "onErased", "onDeterminingFilename"]) downloads[name] = makers.event(`downloads.${name}`);
      }
      if (!chrome || !browser || chrome === browser) return;
      for (const key of Object.keys(chrome)) {
        if (browser[key] !== undefined) continue;
        try {
          Object.defineProperty(browser, key, { value: chrome[key], enumerable: true, configurable: true });
        } catch {
          // non-extensible namespace object: leave it as is
        }
      }
    },
  });
}

if (inExtension && process.type === "service-worker") {
  // Electron exposes chrome.declarativeNetRequest but never enables the static rulesets a
  // manifest marks as "enabled": ask the main process which ones to turn on (once per installed
  // version, so the extension's own later choices stick) and enable them in the worker.
  void (async () => {
    const ids: unknown = await ipcRenderer.invoke(DNR_DEFAULTS_CHANNEL);
    if (!Array.isArray(ids) || ids.length === 0) return;
    contextBridge.executeInMainWorld({
      func: (enable: string[]) => {
        const dnr = (
          globalThis as unknown as {
            chrome?: { declarativeNetRequest?: { updateEnabledRulesets(o: { enableRulesetIds: string[] }): Promise<void> } };
          }
        ).chrome?.declarativeNetRequest;
        dnr?.updateEnabledRulesets({ enableRulesetIds: enable }).catch((err: unknown) => console.error("Corvus: enabling static rulesets failed", err));
      },
      args: [ids.filter((id): id is string => typeof id === "string")],
    });
  })();
}
