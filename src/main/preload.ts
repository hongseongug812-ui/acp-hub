import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("hub", {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke("hub", method, ...args),
  onEvent: (cb: (e: unknown) => void) => {
    ipcRenderer.on("hub:event", (_e, data) => cb(data));
  },
});
