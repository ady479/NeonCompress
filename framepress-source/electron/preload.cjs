const { contextBridge, ipcRenderer, webUtils } = require('electron')

async function invoke(channel, ...args) {
  try {
    return await ipcRenderer.invoke(`framepress:${channel}`, ...args)
  } catch (error) {
    const message = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    throw new Error(message)
  }
}

function subscribe(channel, callback) {
  const topic = `framepress:${channel}`
  const handler = (_event, data) => callback(data)
  ipcRenderer.on(topic, handler)
  return () => ipcRenderer.removeListener(topic, handler)
}

contextBridge.exposeInMainWorld('framepress', {
  selectFiles: ingest => invoke('select-files', ingest),
  addDroppedFiles: (files, ingest) => invoke('drop-files', files.map(file => webUtils.getPathForFile(file)).filter(Boolean), ingest),
  selectDirectoryVideos: ingest => invoke('select-directory-videos', ingest),
  selectDvd: ingest => invoke('select-dvd', ingest),
  restoreSources: (paths, ingest) => invoke('restore-sources', paths, ingest),
  selectFolder: () => invoke('select-folder'),
  defaultFolder: () => invoke('default-folder'),
  chooseWorkflowFolder: kind => invoke('choose-workflow-folder', kind),
  chooseWorkflowFile: kind => invoke('choose-workflow-file', kind),
  restoreOutputFolder: folder => invoke('restore-output-folder', folder),
  filenamePreview: (videoId, destination, format, profileName) => invoke('filename-preview', videoId, destination, format, profileName),
  workflowStatus: (folder, process, sourceVideoId) => invoke('workflow-status', folder, process, sourceVideoId),
  workflowInfo: () => invoke('workflow-info'),
  setRuntimePrefs: preferences => invoke('set-runtime-prefs', preferences),
  watchFolder: ingest => invoke('watch-folder', ingest),
  onDiscovered: callback => subscribe('discovered', callback),
  openLogs: () => invoke('open-logs'),
  playAlert: file => invoke('play-alert', file),
  openVideo: (file, player) => invoke('open-video', file, player),
  completeQueue: (action, folder) => invoke('complete-queue', action, folder),
  recycleSource: videoId => invoke('recycle-source', videoId),
  encoderCapabilities: () => invoke('encoder-capabilities'),
  trackPlan: (videoId, request) => invoke('track-plan', videoId, request),
  preview: (videoId, picture, filters) => invoke('preview', videoId, picture, filters),
  cancelPreview: () => invoke('cancel-preview'),
  encodedPreview: (videoId, request, clip) => invoke('encoded-preview', videoId, request, clip),
  onPreviewProgress: callback => subscribe('preview-progress', callback),
  comparisonInfo: resultId => invoke('comparison-info', resultId),
  compareOutput: (resultId, clip) => invoke('compare-output', resultId, clip),
  openResultLog: resultId => invoke('open-result-log', resultId),
  planDestinations: requests => invoke('plan-destinations', requests),
  compress: request => invoke('compress', request),
  pauseQueue: paused => invoke('pause-queue', paused),
  pauseJob: (id, paused) => invoke('pause-job', id, paused),
  onScan: callback => subscribe('scan', callback),
  cancelScan: () => invoke('cancel-scan'),
  importQueue: () => invoke('import-queue'),
  onCommand: callback => subscribe('local-command', callback),
  commandReply: (id, response) => invoke('command-reply', id, response),
  thumbnail: id => invoke('thumbnail', id),
  inspectInstaller: () => invoke('inspect-installer'),
  saveRecovery: (items, options) => invoke('save-recovery', items, options),
  flushLocalStorage: () => invoke('flush-local-storage'),
  retireRecovery: items => invoke('retire-recovery', items),
  loadRecovery: () => invoke('load-recovery'),
  clearRecovery: () => invoke('clear-recovery'),
  cancel: id => invoke('cancel', id),
  showItem: item => invoke('show-item', item),
  onProgress: callback => subscribe('progress', callback),
  queueProgress: fraction => ipcRenderer.send('framepress:queue-progress', fraction),
  windowExpanded: () => invoke('window-expanded'),
  onWindowExpanded: callback => subscribe('window-expanded', callback),
  windowAction: action => ipcRenderer.send('framepress:window-action', action),
})
