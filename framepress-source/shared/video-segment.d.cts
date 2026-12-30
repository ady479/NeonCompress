type Timing = { duration: number; chapters?: readonly { start: number; end: number }[] }
type Range = { range: string; start: number; end: number; firstChapter: number; lastChapter: number }
export function validVideoRange(selection: Range): boolean
export function videoSegment(video: Timing, selection: Range): { start: number; end?: number; duration: number; args: string[] }
