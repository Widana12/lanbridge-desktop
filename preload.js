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
  listPhone: (path, host) => ipcRenderer.invoke('phone:list', path, host),
  pullPhoneFile: (entry, host) => ipcRenderer.invoke('phone:pull', entry, host),
  discoverPeers: () => ipcRenderer.invoke('peers:discover'),
  addPeer: (payload) => ipcRenderer.invoke('peers:add', payload),
  removePeer: (id) => ipcRenderer.invoke('peers:remove', id),
  pushClipboardToPeer: (id) => ipcRenderer.invoke('peers:clipboard:push', id),
  pullClipboardFromPeer: (id) => ipcRenderer.invoke('peers:clipboard:pull', id),
  sendFilesToPeer: (id, paths) => ipcRenderer.invoke('peers:sendFiles', id, paths),
  listPeer: (id, path) => ipcRenderer.invoke('peers:list', id, path),
  pullPeerFile: (id, entry) => ipcRenderer.invoke('peers:pull', id, entry),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  quit: () => ipcRenderer.invoke('app:quit'),
});
