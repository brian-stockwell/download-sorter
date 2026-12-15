const { contextBridge, ipcRenderer } = require("electron");

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld("api", {
  state: call("state"),
  meta: call("meta"),
  history: call("history"),
  pause: call("pause"),
  undo: call("undo"),
  undoBatch: call("undoBatch"),
  undoAll: call("undoAll"),
  recat: call("recat"),
  reveal: call("reveal"),
  openDest: call("openDest"),
  refile: call("refile"),
  preview: call("preview"),
  sortBacklog: call("sortBacklog"),
  saveConfig: call("saveConfig"),
  pickFolder: call("pickFolder"),
  setKey: call("setKey"),
  clearKey: call("clearKey"),
  testKey: call("testKey"),
  canStoreKey: call("canStoreKey"),
  setLogin: call("setLogin"),
  resetLearning: call("resetLearning"),
  openPrivacy: call("openPrivacy"),
  quit: call("quit"),
  // The page gets a plain "something changed" signal, never the raw event object.
  onChanged: (fn) => ipcRenderer.on("changed", () => fn()),
});
