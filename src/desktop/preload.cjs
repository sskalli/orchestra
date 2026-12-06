// The only desktop API the workspace page sees. The browser build checks for `window.orchestraDesktop` before using it.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("orchestraDesktop", {
  /** Unseen alert count and the newest unseen alert, for the badge, tray icon and notifications. */
  setAttention(count, latest) {
    ipcRenderer.send("orchestra:attention", count, latest);
  },
  /** Called when the user clicks a notification; returns a function that stops listening. */
  onOpenAgent(callback) {
    const listener = (_event, agentId, messageId) => callback(agentId, messageId);
    ipcRenderer.on("orchestra:open-agent", listener);
    return () => ipcRenderer.off("orchestra:open-agent", listener);
  },
});
