import type { Elements as EngineElements, EngineInterface, Register, RenderElement } from 'claude-code'
import type { Progress } from '../types'

// media-preview: vẽ ảnh, video, audio ngay trong transcript của Claude Code
// thay vì chỉ để lại file path. Ảnh vẽ bằng element `Image` (giao thức đồ hoạ
// của terminal: Ghostty, kitty, iTerm2, WezTerm). Video/GIF phát inline bằng
// cách cho ffmpeg tách frame PNG rồi `io.ui.blit` từng frame; tiếng phát qua
// afplay. Audio hiện waveform (ffmpeg showwavespic) và phát qua afplay.

type $T = EngineInterface
type Io = {
  fs: Pick<$T['fs'], 'stat' | 'exists'>
  process: Pick<$T['process'], 'run' | 'spawn'>
  clock: Pick<$T['clock'], 'after' | 'every' | 'sleep'>
  ui: Pick<$T['ui'], 'status' | 'toast' | 'blit'> & { invalidate: () => void; progress: (v: Progress | null) => void }
}
// Lambdas gọi `$` dựng ở session.start; helper ngoài hook dùng qua đây.
let io = undefined as unknown as Io
type Kind = 'image' | 'anim' | 'video' | 'audio'

type Info = {
  kind: Kind
  path: string
  name: string
  png?: string // PNG để vẽ (ảnh gốc, ảnh đã convert, thumbnail hoặc waveform)
  w: number
  h: number
  duration?: number
  hasAudio?: boolean
  detail?: string
  error?: string
}

type Player = {
  path: string
  requestId: string
  key: string
  state: 'loading' | 'playing'
  stop: () => void
  elapsed: number
  total: number
  frameFile?: string // frame video đang hiện, để vẽ lại không nháy về thumbnail
}

// Một giá trị trong $.state: row đang phát đọc nó lúc vẽ nên mỗi lần set chỉ
// vẽ lại đúng row đó (thanh tiến độ chạy).
const PROGRESS = { plugin: 'media-preview', key: 'progress' } as const

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'avif', 'svg', 'ico'])
const ANIM = new Set(['gif'])
const VIDEO = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mpg', 'mpeg', 'flv', 'wmv', '3gp'])
const AUDIO = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'caf', 'wma', 'amr'])
const AFPLAY_OK = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'aif', 'aiff', 'caf'])
const EXT = [...IMAGE, ...ANIM, ...VIDEO, ...AUDIO].join('|')

// `path có dấu cách.png` trong backtick, hoặc token liền không có dấu cách.
const QUOTED = new RegExp('[`"\'“]([^`"\'”\\n]+?\\.(?:' + EXT + '))[`"\'”]', 'gi')
const BARE = new RegExp('(?:file://)?(?:~|\\.{1,2})?/?[\\w\\-.~@%+/]*[\\w\\-]\\.(?:' + EXT + ')(?![\\w])', 'gi')

const MAX_PER_ROW = 4
const FPS = 12
const MAX_PLAY_SECONDS = 300

let home = ''
let cwd = ''
let cacheDir = ''
let enabled = true
let player: Player | undefined

const infos = new Map<string, Info>()
const pending = new Map<string, Promise<void>>()
const resolved = new Map<string, Promise<string | undefined>>()

const extOf = (p: string) => (p.split('.').pop() ?? '').toLowerCase()
const baseName = (p: string) => p.split('/').pop() ?? p
const kindOf = (p: string): Kind | undefined => {
  const x = extOf(p)
  if (IMAGE.has(x)) return 'image'
  if (ANIM.has(x)) return 'anim'
  if (VIDEO.has(x)) return 'video'
  if (AUDIO.has(x)) return 'audio'
  return undefined
}

function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

const fmtTime = (s: number) => {
  const t = Math.max(0, Math.round(s))
  const m = Math.floor(t / 60)
  return `${m}:${String(t % 60).padStart(2, '0')}`
}
const fmtSize = (b: number) =>
  b > 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`

// ---------------------------------------------------------------- tìm path

function candidates(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string) => {
    let p = raw.trim().replace(/^file:\/\//, '')
    try {
      p = decodeURI(p)
    } catch {}
    if (!p || seen.has(p)) return
    seen.add(p)
    out.push(p)
  }
  for (const m of text.matchAll(QUOTED)) add(m[1] ?? '')
  for (const m of text.matchAll(BARE)) add(m[0])
  return out
}

function absolute(p: string): string {
  if (p.startsWith('~/')) return home + p.slice(1)
  if (p.startsWith('/')) return p
  return `${cwd}/${p.replace(/^\.\//, '')}`
}

// Path có thật là file media không; trả về path tuyệt đối đã resolve.
function resolvePath(p: string): Promise<string | undefined> {
  const abs = absolute(p)
  let got = resolved.get(abs)
  if (!got) {
    got = io.fs
      .stat(abs, { resolve: true })
      .then(st => (st.kind === 'file' && st.size > 0 ? (st.realPath ?? abs) : undefined))
      .catch(() => undefined)
    resolved.set(abs, got)
    // Path chưa tồn tại (file sắp được tạo) thì cho kiểm tra lại sau.
    void got.then(r => {
      if (!r) io.clock.after(4000, () => resolved.delete(abs))
    })
  }
  return got
}

async function findMedia(text: string): Promise<string[]> {
  if (!enabled || !text) return []
  const list = candidates(text).slice(0, 12)
  const found = await Promise.all(list.map(p => resolvePath(p)))
  const uniq: string[] = []
  for (const f of found) if (f && !uniq.includes(f) && kindOf(f)) uniq.push(f)
  return uniq.slice(0, MAX_PER_ROW)
}

// ---------------------------------------------------------------- chuẩn bị

async function run(argv: string[], timeoutMs = 60_000) {
  return io.process.run(argv, { timeoutMs })
}

async function dims(png: string): Promise<[number, number]> {
  const r = await run(['sips', '-g', 'pixelWidth', '-g', 'pixelHeight', png])
  const w = Number(/pixelWidth:\s*(\d+)/.exec(r.stdout)?.[1] ?? 0)
  const h = Number(/pixelHeight:\s*(\d+)/.exec(r.stdout)?.[1] ?? 0)
  return [w || 16, h || 9]
}

type Probe = { w: number; h: number; duration: number; hasAudio: boolean; hasVideo: boolean; codec: string }
async function probe(path: string): Promise<Probe> {
  const r = await run(['ffprobe', '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path])
  const j = JSON.parse(r.stdout || '{}') as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; disposition?: { attached_pic?: number } }[]
    format?: { duration?: string }
  }
  const v = j.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const a = j.streams?.find(s => s.codec_type === 'audio')
  return {
    w: v?.width ?? 0,
    h: v?.height ?? 0,
    duration: Number(j.format?.duration ?? 0),
    hasAudio: !!a,
    hasVideo: !!v,
    codec: [v?.codec_name, a?.codec_name].filter(Boolean).join(' + '),
  }
}

async function toPng(src: string, out: string): Promise<boolean> {
  const x = extOf(src)
  if (x === 'svg') {
    const dir = `${cacheDir}/ql-${hash(src)}`
    await run(['mkdir', '-p', dir])
    await run(['qlmanage', '-t', '-s', '1200', '-o', dir, src])
    const made = `${dir}/${baseName(src)}.png`
    if (await io.fs.exists(made)) {
      await run(['mv', made, out])
      return true
    }
  }
  const s = await run(['sips', '-s', 'format', 'png', src, '--out', out]).catch(() => undefined)
  if (s?.exitCode === 0 && (await io.fs.exists(out))) return true
  const f = await run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-frames:v', '1', '-vf', "scale='min(1600,iw)':-2", out])
  return f.exitCode === 0
}

async function prepare(path: string): Promise<void> {
  const kind = kindOf(path)!
  const st = await io.fs.stat(path)
  const tag = hash(`${path}:${st.mtimeMs}:${st.size}`)
  const name = baseName(path)
  const base: Info = { kind, path, name, w: 16, h: 9, detail: fmtSize(st.size) }
  try {
    if (kind === 'image') {
      let png = path
      if (extOf(path) !== 'png') {
        png = `${cacheDir}/${tag}.png`
        if (!(await io.fs.exists(png)) && !(await toPng(path, png))) throw new Error('không convert được sang PNG')
      }
      const [w, h] = await dims(png)
      infos.set(path, { ...base, png, w, h, detail: `${w}×${h} · ${base.detail}` })
      return
    }
    const p = await probe(path)
    if (kind === 'audio' || !p.hasVideo) {
      const png = `${cacheDir}/${tag}-wave.png`
      if (!(await io.fs.exists(png))) {
        await run([
          'ffmpeg', '-v', 'error', '-y', '-i', path, '-filter_complex',
          'aformat=channel_layouts=mono,showwavespic=s=1600x240:colors=0x7aa2f7', '-frames:v', '1', png,
        ])
      }
      const ok = await io.fs.exists(png)
      infos.set(path, {
        ...base,
        kind: 'audio',
        png: ok ? png : undefined,
        w: 1600,
        h: 240,
        duration: p.duration,
        hasAudio: true,
        detail: `${fmtTime(p.duration)} · ${p.codec} · ${base.detail}`,
      })
      return
    }
    const png = `${cacheDir}/${tag}-thumb.png`
    if (!(await io.fs.exists(png))) {
      const at = kind === 'anim' ? 0 : Math.min(1, p.duration / 3)
      await run(['ffmpeg', '-v', 'error', '-y', '-ss', String(at), '-i', path, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", png])
    }
    infos.set(path, {
      ...base,
      png: (await io.fs.exists(png)) ? png : undefined,
      w: p.w || 16,
      h: p.h || 9,
      duration: p.duration,
      hasAudio: p.hasAudio,
      detail: `${p.w}×${p.h} · ${fmtTime(p.duration)} · ${p.codec} · ${base.detail}`,
    })
  } catch (err) {
    infos.set(path, { ...base, error: String((err as Error)?.message ?? err) })
  }
}

function ensure(path: string) {
  if (infos.has(path) || pending.has(path)) return
  const job = prepare(path)
    .catch(err => {
      infos.set(path, { kind: kindOf(path)!, path, name: baseName(path), w: 16, h: 9, error: String(err) })
    })
    .finally(() => {
      pending.delete(path)
      io.ui.invalidate()
    })
  pending.set(path, job)
}

// ---------------------------------------------------------------- phát

function stopPlayer() {
  const p = player
  player = undefined
  p?.stop()
  io.ui.status(undefined)
  io.ui.progress(null)
  io.ui.invalidate()
}

// Cập nhật thời gian đã phát mỗi 250ms: thanh tiến độ + status line.
function ticker(me: Player, info: Info, started: number) {
  return io.clock.every(250, () => {
    if (player !== me) return
    me.elapsed = Math.min(me.total || Infinity, (Date.now() - started) / 1000)
    io.ui.progress({ path: me.path, requestId: me.requestId, elapsed: me.elapsed, total: me.total })
    io.ui.status(`▶ ${info.name}  ${fmtTime(me.elapsed)} / ${fmtTime(me.total)}`)
  })
}

function spawnLoop(argv: string[], signal: AbortSignal, onText?: (t: string) => void): Promise<number> {
  return (async () => {
    const child = io.process.spawn({ argv })
    const it = child[Symbol.asyncIterator]()
    const onAbort = () => void it.return?.(undefined as never)
    signal.addEventListener('abort', onAbort)
    try {
      for (;;) {
        if (signal.aborted) return -1
        const step = await it.next()
        if (step.done) return (step.value as { code?: number | null })?.code ?? 0
        onText?.((step.value as { text: string }).text)
      }
    } catch {
      return -1
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  })()
}

async function playAudio(info: Info, requestId: string, key: string) {
  stopPlayer()
  const ctl = new AbortController()
  const me: Player = { path: info.path, requestId, key, state: 'loading', stop: () => ctl.abort(), elapsed: 0, total: info.duration ?? 0 }
  player = me
  io.ui.invalidate()
  let src = info.path
  if (!AFPLAY_OK.has(extOf(src))) {
    src = `${cacheDir}/${hash(info.path)}-play.m4a`
    if (!(await io.fs.exists(src))) {
      await run(['ffmpeg', '-v', 'error', '-y', '-i', info.path, '-vn', '-c:a', 'aac', '-b:a', '192k', src], 120_000)
    }
  }
  if (ctl.signal.aborted) return
  me.state = 'playing'
  io.ui.invalidate()
  const started = Date.now()
  const tick = ticker(me, info, started)
  await spawnLoop(['afplay', src], ctl.signal)
  tick.cancel()
  if (player === me) stopPlayer()
}

async function playVideo(info: Info, requestId: string, key: string) {
  stopPlayer()
  const ctl = new AbortController()
  const timers: { cancel: () => void }[] = []
  const me: Player = {
    path: info.path,
    requestId,
    key,
    state: 'loading',
    elapsed: 0,
    total: Math.min(info.duration ?? 0, MAX_PLAY_SECONDS),
    stop: () => {
      ctl.abort()
      for (const t of timers) t.cancel()
    },
  }
  player = me
  io.ui.invalidate()

  const run_ = hash(`${info.path}:${Date.now()}`)
  const dir = `${cacheDir}/play-${run_}`
  await run(['mkdir', '-p', dir])
  const width = Math.min(640, info.w - (info.w % 2) || 640)
  const fps = info.kind === 'anim' ? 15 : FPS

  // Tách frame theo luồng: `-progress pipe:1` báo frame=N đã ghi xong.
  let ready = 0
  let decoded = false
  void spawnLoop(
    [
      'ffmpeg', '-v', 'error', '-y', '-t', String(MAX_PLAY_SECONDS), '-i', info.path,
      '-vf', `fps=${fps},scale=${width}:-2`, '-progress', 'pipe:1', '-stats_period', '0.25', '-nostats', `${dir}/%06d.png`,
    ],
    ctl.signal,
    t => {
      for (const m of t.matchAll(/frame=(\d+)/g)) ready = Math.max(ready, Number(m[1]))
    },
  ).then(() => {
    decoded = true
  })

  // Tiếng: tách track audio song song (nhanh hơn nhiều so với frame).
  let audioSrc: string | undefined
  if (info.hasAudio && info.kind === 'video') {
    const a = `${dir}/audio.m4a`
    const r = await run(['ffmpeg', '-v', 'error', '-y', '-t', String(MAX_PLAY_SECONDS), '-i', info.path, '-vn', '-c:a', 'aac', a], 120_000).catch(() => undefined)
    if (r?.exitCode === 0) audioSrc = a
  }

  // Đợi khoảng 1 giây frame đệm.
  while (!ctl.signal.aborted && !decoded && ready < fps) await io.clock.sleep(100)
  if (ctl.signal.aborted) return
  if (ready === 0) {
    stopPlayer()
    io.ui.toast(`media-preview: không tách được frame của ${info.name}`)
    return
  }

  me.state = 'playing'
  io.ui.invalidate()
  if (audioSrc) void spawnLoop(['afplay', audioSrc], ctl.signal)
  const started = Date.now()
  let shown = 0
  let busy = false
  timers.push(
    io.clock.every(Math.round(1000 / fps), () => {
      if (busy || ctl.signal.aborted) return
      const want = Math.floor(((Date.now() - started) / 1000) * fps) + 1
      const frame = Math.min(want, ready)
      if (decoded && want > ready) {
        if (player === me) stopPlayer()
        return
      }
      if (frame === shown || frame < 1) return
      shown = frame
      busy = true
      const file = `${dir}/${String(frame).padStart(6, '0')}.png`
      me.frameFile = file
      void io.ui
        .blit({ requestId, key, source: { file, format: 'png' } })
        .then(r => {
          if ('deny' in r && r.deny && player === me) stopPlayer()
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false
        })
    }),
  )
  timers.push(ticker(me, info, started))
  // Dọn frame khi dừng.
  ctl.signal.addEventListener('abort', () => {
    void run(['rm', '-rf', dir]).catch(() => undefined)
  })
}

function play(path: string, requestId: string, key: string) {
  const info = infos.get(path)
  if (!info || info.error) return
  if (player?.path === path && player.requestId === requestId) return stopPlayer()
  void (info.kind === 'audio' ? playAudio(info, requestId, key) : playVideo(info, requestId, key)).catch(err => {
    stopPlayer()
    io.ui.toast(`media-preview: ${String(err)}`)
  })
}

// ---------------------------------------------------------------- vẽ

type Els = EngineElements['terminal']

function size(info: Info, maxCols: number): { columns: number; rows: number } {
  if (info.kind === 'audio') {
    const columns = Math.max(10, Math.min(maxCols, 72))
    return { columns, rows: 3 }
  }
  const ratio = info.h / Math.max(1, info.w)
  let columns = Math.max(8, Math.min(maxCols, 64))
  let rows = Math.round(columns * ratio * 0.5) // một ô cao gấp đôi rộng
  if (rows > 22) {
    rows = 22
    columns = Math.max(8, Math.min(maxCols, Math.round((rows * 2) / ratio)))
  }
  return { columns: Math.min(255, columns), rows: Math.max(2, Math.min(255, rows)) }
}

// ━━━━━━━━●──────── 0:12 / 3:04
function Bar(props: { els: Els; columns: number; playing?: Player; total: number }) {
  const { Box, Text } = props.els
  const total = props.playing?.total || props.total
  const elapsed = props.playing?.elapsed ?? 0
  const time = ` ${fmtTime(elapsed)} / ${fmtTime(total)}`
  const width = Math.max(8, props.columns - time.length - 1)
  const filled = Math.round((total > 0 ? Math.min(1, elapsed / total) : 0) * width)
  const isActive = props.playing?.state === 'playing'
  return (
    <Box flexDirection="row">
      <Text color={isActive ? '#7aa2f7' : undefined} dimColor={!isActive}>
        {'━'.repeat(filled)}
      </Text>
      <Text color={isActive ? '#c0caf5' : undefined} dimColor={!isActive}>
        {props.playing?.state === 'loading' ? '◌' : '●'}
      </Text>
      <Text dimColor>{'─'.repeat(width - filled)}</Text>
      <Text dimColor={!isActive}>{time}</Text>
    </Box>
  )
}

function Preview(props: { els: Els; path: string; requestId: string; index: number; maxCols: number }) {
  const { els, path, requestId, index, maxCols } = props
  const { Box, Text, Button, Image } = els
  const info = infos.get(path)
  const icon = { image: '🖼', anim: '🎞', video: '🎬', audio: '🎵' }[kindOf(path) ?? 'image']
  if (!info) {
    return (
      <Text dimColor>
        {icon} {baseName(path)} · đang chuẩn bị preview…
      </Text>
    )
  }
  if (info.error) {
    return (
      <Text dimColor>
        {icon} {info.name} · không preview được: {info.error}
      </Text>
    )
  }
  const key = `mp-${index}-${hash(path)}`
  const { columns, rows } = size(info, maxCols)
  const playing = player && player.path === path && player.requestId === requestId ? player : undefined
  const canPlay = info.kind !== 'image'
  const label = playing ? (playing.state === 'loading' ? '… Đang tải' : '■ Dừng') : '▶ Phát'
  return (
    <Box flexDirection="column" marginTop={1}>
      {info.png ? (
        <Image
          key={key}
          source={{ file: (info.kind !== 'audio' && playing?.frameFile) || info.png, format: 'png' }}
          columns={columns}
          rows={rows}
          alt={`${icon} ${info.name}`}
        />
      ) : null}
      {canPlay ? Bar({ els, columns, playing, total: Math.min(info.duration ?? 0, MAX_PLAY_SECONDS) }) : null}
      <Box flexDirection="row" gap={1}>
        <Text dimColor>
          {icon} {info.name} · {info.detail}
        </Text>
        {canPlay ? (
          <Button key={`play-${key}`} label={label} dimColor={!playing} onPress={() => play(path, requestId, key)} />
        ) : null}
        <Button key={`open-${key}`} label="↗ Mở" dimColor onPress={() => void run(['open', path])} />
      </Box>
    </Box>
  )
}

function withMedia(els: Els, e: { requestId: string; viewport?: { columns: number } }, paths: string[], row: RenderElement): RenderElement {
  if (!io || paths.length === 0) return row
  const { Box } = els
  for (const p of paths) ensure(p)
  const maxCols = Math.max(10, (e.viewport?.columns ?? 80) - 6)
  return (
    <Box flexDirection="column">
      {row}
      <Box flexDirection="column" marginLeft={2}>
        {paths.map((p, i) => (
          Preview({ els, path: p, requestId: e.requestId, index: i, maxCols })
        ))}
      </Box>
    </Box>
  )
}

function toolText(tool: string, input: unknown, output: unknown): string {
  const parts: string[] = []
  const i = (input ?? {}) as Record<string, unknown>
  for (const k of ['file_path', 'path', 'command', 'notebook_path', 'url']) if (typeof i[k] === 'string') parts.push(`\`${i[k]}\``, i[k] as string)
  if (tool === 'Bash' && output && typeof output === 'object') {
    const o = output as { stdout?: unknown }
    if (typeof o.stdout === 'string') parts.push(o.stdout.slice(0, 20_000))
  } else if (typeof output === 'string' && tool !== 'Read') {
    parts.push(output.slice(0, 20_000))
  }
  return parts.join('\n')
}

// ---------------------------------------------------------------- đăng ký

let pendingPlay: string | undefined

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    cwd = e.cwd
    io = {
      fs: {
        stat: (path, options) => $.fs.stat(path, options),
        exists: path => $.fs.exists(path),
      },
      process: {
        run: (argv, init) => $.process.run(argv, init),
        spawn: request => $.process.spawn(request),
      },
      clock: {
        after: (ms, fn) => $.clock.after(ms, fn),
        every: (ms, fn) => $.clock.every(ms, fn),
        sleep: ms => $.clock.sleep(ms),
      },
      ui: {
        invalidate: () => $.ui.invalidate('ui.render'),
        status: text => $.ui.status(text),
        toast: text => $.ui.toast(text),
        blit: args => $.ui.blit(args),
        progress: value => void $.state.set(PROGRESS, value).catch(() => undefined),
      },
    }
    const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
    const h = await run(['printenv', 'HOME']).catch(() => undefined)
    home = h?.stdout.trim() ?? ''
    cacheDir = `${env.CLAUDE_PLUGIN_DATA ?? `${home}/.cache/claude-media-preview`}/cache`
    await run(['mkdir', '-p', cacheDir]).catch(() => undefined)
    await $.command.register({
      name: 'media',
      description: 'Xem ảnh/video/audio trong transcript: /media <path> | play <path> | stop | on | off',
    })
    return started
  })

  // Câu trả lời của Claude nhắc tới file media.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const row = await next(e)
    const paths = await findMedia(e.props.text)
    if (player?.requestId === e.requestId) await $.state.get(PROGRESS)
    return e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row) : row
  })

  // Prompt của người dùng có path (gõ hoặc kéo thả file vào terminal).
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.origin.kind === 'task-notification') return row
    const paths = await findMedia(e.props.text.replace(/\\ /g, ' '))
    if (player?.requestId === e.requestId) await $.state.get(PROGRESS)
    return e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row) : row
  })

  // Tool call đọc / ghi / tạo file media (Read, Write, Bash ffmpeg, screenshot…).
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.isRunning || e.props.isErrored) return row
    const paths = await findMedia(toolText(e.props.tool, e.props.input, e.props.output))
    if (player?.requestId === e.requestId) await $.state.get(PROGRESS)
    return e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row) : row
  })

  // /media ... : output vẽ preview ngay dưới lệnh.
  on('command.run', { command: 'media' }, async ($, e) => {
    const args = e.args.trim()
    if (args === 'off') {
      enabled = false
      $.ui.invalidate('ui.render')
      return { text: 'media-preview: đã tắt preview.' }
    }
    if (args === 'on' || args === '') {
      enabled = true
      $.ui.invalidate('ui.render')
      return { text: 'media-preview: đang bật. Dùng `/media <path>` để xem, `/media play <path>`, `/media stop`.' }
    }
    if (args === 'stop') {
      stopPlayer()
      return { text: 'media-preview: đã dừng.' }
    }
    const m = /^play\s+(.+)$/.exec(args)
    const raw = (m?.[1] ?? args).replace(/^['"`]|['"`]$/g, '').replace(/\\ /g, ' ')
    const path = await resolvePath(raw)
    if (!path || !kindOf(path)) return { text: `media-preview: không tìm thấy file media \`${raw}\`.` }
    if (m) {
      // Phát khi preview đã vẽ ở output của lệnh (để có chỗ cho frame và thanh tiến độ).
      ensure(path)
      await pending.get(path)
      pendingPlay = path
    }
    return { text: `\`${path}\``, context: ['Người dùng đang xem file media này qua plugin media-preview.'] }
  })

  on('ui.render', { component: 'CommandOutput', props: { command: 'media' } }, async ($, e, next) => {
    const row = await next(e)
    const paths = await findMedia(e.props.text)
    if (player?.requestId === e.requestId) await $.state.get(PROGRESS)
    const out = e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row) : row
    const p = pendingPlay
    if (p && paths[0] === p && infos.has(p)) {
      pendingPlay = undefined
      $.clock.after(300, () => play(p, e.requestId, `mp-0-${hash(p)}`))
    }
    return out
  })
}
