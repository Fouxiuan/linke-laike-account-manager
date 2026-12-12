const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('accounts', {
  list: () => ipcRenderer.invoke('accounts:list'),
  add: invoke('accounts:add'),
  switch: invoke('accounts:switch'),
  relogin: invoke('accounts:relogin'),
  updateAlias: invoke('accounts:update-alias'),
  removeSession: invoke('accounts:remove-session'),
  cancelLogin: () => ipcRenderer.invoke('accounts:cancel-login'),
  openPage: invoke('browser:open'),
  closePage: () => ipcRenderer.invoke('browser:close'),
  directory: () => ipcRenderer.invoke('weekly:directory'),
  lastReport: () => ipcRenderer.invoke('weekly:latest'),
  reportHistory: () => ipcRenderer.invoke('weekly:history'),
  reportBatch: invoke('weekly:batch'),
  previewReportSummary: invoke('weekly:preview-summary'),
  reportPublications: () => ipcRenderer.invoke('weekly:publications'),
  publishReportSummary: invoke('weekly:publish-summary'),
  resumeReportSummary: invoke('weekly:resume-summary'),
  report: invoke('weekly:run'),
  takeOver: () => ipcRenderer.invoke('weekly:take-over'),
  resumeReport: invoke('weekly:resume'),
  reportRoster: invoke('weekly:roster'),
  configureReportRoster: invoke('weekly:configure-roster'),
  reviseReportRoster: invoke('weekly:revise-roster'),
  confirmReportZero: invoke('weekly:confirm-zero'),
  subscribeProgress(listener) {
    if (typeof listener !== 'function') throw new TypeError('progress listener must be a function');
    const handler = (_event, progress) => listener(progress);
    ipcRenderer.on('accounts:progress', handler);
    return () => ipcRenderer.removeListener('accounts:progress', handler);
  },
});
