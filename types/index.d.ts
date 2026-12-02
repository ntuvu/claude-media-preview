export type DraftImage = { tag: string; file: string }
export type Progress = { path: string; requestId: string; elapsed: number; total: number }

declare module 'claude-code' {
  interface PluginState {
    'media-preview': { progress: Progress | null; pasted: Record<string, string>; draft: DraftImage[] }
  }
}
