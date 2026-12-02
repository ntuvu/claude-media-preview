export type Progress = { path: string; requestId: string; elapsed: number; total: number }

declare module 'claude-code' {
  interface PluginState {
    'media-preview': { progress: Progress | null }
  }
}
