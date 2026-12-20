import { contextBridge, ipcRenderer, webUtils } from "electron";

contextBridge.exposeInMainWorld("hub", {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke("hub", method, ...args),
  onEvent: (cb: (e: unknown) => void) => {
    ipcRenderer.on("hub:event", (_e, data) => cb(data));
  },
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
});
