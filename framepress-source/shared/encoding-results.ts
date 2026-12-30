export type OutputVerification = {
  verified: true
  mode: 'full' | 'sampled'
  safeToRecycle: boolean
  audioTracks: number
  subtitleTracks: number
  chapters: number
  durationSeconds: number
}

export type OutputQuality = {
  vmaf?: number
  ssim?: number
  frames?: number
  warning?: string
}
