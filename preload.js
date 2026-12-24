'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('lanBridge', {
  getState: () => ipcRenderer.invoke('state:get'),
  onState: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  onNotify: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('notify', listener);
    return () => ipcRenderer.removeListener('notify', listener);
  },
  copy: (text) => ipcRenderer.invoke('copy', text),
  regenerateToken: () => ipcRenderer.invoke('token:regenerate'),
  setOpenAtLogin: (value) => ipcRenderer.invoke('login:set', value),
  addFiles: () => ipcRenderer.invoke('files:add'),
  addPaths: (paths) => ipcRenderer.invoke('files:addPaths', paths),
  removeShared: (id) => ipcRenderer.invoke('files:remove', id),
  openReceived: (id) => ipcRenderer.invoke('received:open', id),
  showReceived: (id) => ipcRenderer.invoke('received:show', id),
  openFolder: () => ipcRenderer.invoke('folder:open'),
  listPhone: (path) => ipcRenderer.invoke('phone:list', path),
  pullPhoneFile: (entry) => ipcRenderer.invoke('phone:pull', entry),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  quit: () => ipcRenderer.invoke('app:quit'),
});
