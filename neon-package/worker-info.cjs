const { NtExecutable, NtExecutableResource, Resource } = require('resedit')

// Task Manager groups our Win32 workers by executable name. Keep each role,
// upstream file name and upstream version visible in the Windows file details.
module.exports = function workerInfo(bytes, tool, productVersion, icon) {
  const role = tool === 'ffmpeg' ? 'Encoder (FFmpeg)' : 'Media inspector (FFprobe)'
  const exe = NtExecutable.from(bytes)
  const resources = NtExecutableResource.from(exe)
  const info = Resource.VersionInfo.createEmpty()
  info.lang = 1033
  info.setFileVersion(8, 1, 2, 0, 1033)
  const [major, minor, patch] = productVersion.split('.').map(Number)
  info.setProductVersion(major, minor, patch, 0, 1033)
  info.setStringValues({ lang: 1033, codepage: 1200 }, {
    FileDescription: 'NeonCompress · ' + role,
    ProductName: 'NeonCompress',
    InternalName: tool,
    OriginalFilename: tool + '.exe',
    Comments: 'FFmpeg 8.1.2 · https://ffmpeg.org/ · GPL · Windows version resources added by NeonCompress'
  })
  info.outputToResourceEntries(resources.entries)
  if (icon) {
    const { Data } = require('resedit')
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, 1033,
      Data.IconFile.from(icon).icons.map(entry => entry.data))
  }
  resources.outputResource(exe)
  return Buffer.from(exe.generate())
}
