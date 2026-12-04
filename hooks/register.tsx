import type { Elements as EngineElements, EngineInterface, Register, RenderElement } from 'claude-code'
import type { DraftImage, Progress } from '../types'

// media-preview: vẽ ảnh, video, audio ngay trong transcript của Claude Code
// thay vì chỉ để lại file path. Ảnh vẽ bằng element `Image` (giao thức đồ hoạ
// của terminal: Ghostty, kitty, iTerm2, WezTerm). Video/GIF phát inline bằng
// cách cho ffmpeg tách frame PNG rồi `io.ui.blit` từng frame; tiếng phát qua
// afplay. Audio hiện waveform (ffmpeg showwavespic) và phát qua afplay.

type $T = EngineInterface
type Io = {
  fs: Pick<$T['fs'], 'stat' | 'exists'> & { write: (path: string, data: { base64: string }) => Promise<void> }
  messages: (last: number) => Promise<{ role: string; content: { type: string; [k: string]: unknown }[] }[]>
  setPasted: (v: Record<string, string>) => Promise<unknown>
  setDraft: (v: DraftImage[]) => Promise<unknown>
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
// Ảnh paste / kéo thả vào prompt: số N của nhãn `[Image #N]` → file đã lưu.
const PASTED = { plugin: 'media-preview', key: 'pasted' } as const
// Ảnh đang nằm trong ô chat (chưa gửi), vẽ ở dải phía trên prompt.
const DRAFT = { plugin: 'media-preview', key: 'draft' } as const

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
  // Row có thể được vẽ trước khi session.start dựng xong io / cacheDir.
  if (!text || !cacheDir) return []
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

// ---------------------------------------------------------------- ảnh paste

// Ảnh paste / kéo thả chỉ hiện là `[Image #N]`; bytes nằm trong transcript dưới
// dạng image block. Lấy ra, lưu thành file trong cache, nhớ N → file.
const pastedFiles = new Map<string, string>()
const tries = new Map<string, number>()
let extracting: Promise<void> | undefined

// Khoá nội dung tin nhắn: bỏ các dòng `[Image: source: …]` engine thêm cho model
// (dòng hiển thị không có) và gộp khoảng trắng, để hai phía tính ra cùng một khoá.
const msgKeyOf = (text: string) =>
  hash(
    text
      .replace(/\[Image: source: [^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )

async function extractPasted(): Promise<void> {
  const msgs = await io.messages(200)
  const found: Record<string, string> = {}
  for (const m of msgs) {
    if (m.role !== 'user') continue
    const text = m.content
      .filter(b => b.type === 'text')
      .map(b => String(b.text ?? ''))
      .join('\n')
    const tags = [...text.matchAll(/\[Image #(\d+)\]/g)].map(x => x[1] ?? '')
    const images = m.content.filter(b => b.type === 'image')
    const msgKey = msgKeyOf(text)
    for (let i = 0; i < tags.length && i < images.length; i++) {
      const tag = tags[i]!
      const key = `${msgKey}#${tag}`
      if (pastedFiles.has(key)) {
        pastedFiles.set(`#${tag}`, pastedFiles.get(key)!)
        continue
      }
      const src = images[i]!.source as { type?: string; media_type?: string; data?: string } | undefined
      if (src?.type !== 'base64' || !src.data) continue
      const ext = (src.media_type ?? 'image/png').split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
      const file = `${cacheDir}/paste-${hash(src.data.slice(0, 8192) + src.data.length)}.${ext}`
      if (!(await io.fs.exists(file))) await io.fs.write(file, { base64: src.data })
      pastedFiles.set(key, file)
      // Dự phòng theo số nhãn (tin nhắn mới nhất thắng) khi khoá nội dung không khớp.
      pastedFiles.set(`#${tag}`, file)
      found[key] = file
    }
  }
  if (Object.keys(found).length > 0) {
    await io.setPasted(Object.fromEntries(pastedFiles))
    io.ui.invalidate()
  }
}

// Gọi từ lúc vẽ: chạy nền, tối đa 3 lần cho mỗi khoá (tin nhắn có thể chưa vào lịch sử).
// Khoá = hash(nội dung tin nhắn) + '#' + số nhãn, vì số `[Image #N]` có thể bị dùng lại.
function wantPasted(tags: string[]) {
  const missing = tags.filter(t => !pastedFiles.has(t) && (tries.get(t) ?? 0) < 3)
  if (missing.length === 0 || extracting || !io) return
  for (const t of missing) tries.set(t, (tries.get(t) ?? 0) + 1)
  extracting = extractPasted()
    .catch(() => undefined)
    .finally(() => {
      extracting = undefined
      // Vẽ lại để row dùng được ảnh dự phòng theo số nhãn nếu khoá nội dung không khớp.
      io.ui.invalidate()
      if (missing.some(t => !pastedFiles.has(t))) io.clock.after(1500, () => wantPasted(missing))
    })
}

// ---------------------------------------------------------------- ảnh trong ô chat

// Engine chỉ cho đọc bytes ảnh lúc gửi; trước đó ô chat chỉ có `[Image #N]`.
// Khi nhãn mới xuất hiện: ảnh kéo thả lấy theo path vừa dán, ảnh copy/paste lấy
// từ clipboard của macOS (osascript), lưu vào cache và vẽ ở dải trên prompt.
let draft: DraftImage[] = []
let syncing: Promise<void> = Promise.resolve()

async function clipboardImage(): Promise<string | undefined> {
  const out = `${cacheDir}/clip-${Date.now().toString(36)}.png`
  const r = await io.process.run(
    [
      'osascript',
      '-e', 'try',
      '-e', 'set png to the clipboard as «class PNGf»',
      '-e', `set f to open for access POSIX file "${out}" with write permission`,
      '-e', 'set eof f to 0',
      '-e', 'write png to f',
      '-e', 'close access f',
      '-e', 'return "ok"',
      '-e', 'on error',
      '-e', 'return "none"',
      '-e', 'end try',
    ],
    { timeoutMs: 10_000 },
  )
  return r.stdout.trim() === 'ok' && (await io.fs.exists(out)) ? out : undefined
}

// Đoạn kéo thả: một hay nhiều path, có thể bọc nháy hoặc escape dấu cách
// (`/Users/a/Screenshot\ 2026\ at\ 9.png`, `'/Users/a/My Pic.png'`).
function dropPaths(inputText: string): string[] {
  const out: string[] = []
  const re = /'([^']+)'|"([^"]+)"|((?:\\.|[^\s\\])+)/g
  for (const m of inputText.trim().matchAll(re)) {
    const raw = m[1] ?? m[2] ?? (m[3] ?? '').replace(/\\(.)/g, '$1')
    const p = raw.replace(/^file:\/\//, '')
    if (p && (p.startsWith('/') || p.startsWith('~/'))) out.push(p)
  }
  return out
}

const looksLikePath = (t: string | undefined) => !!t && /(^|\s|['"])(~?\/)[^\s]/.test(t.trim())

// Claude Code tự đổi ảnh kéo thả thành `[Image #N]` trước khi mod thấy path, nên
// đọc drag pasteboard của macOS (giữ file của lần kéo gần nhất) và so changeCount
// của nó với clipboard để biết ảnh vừa vào là kéo thả hay copy/paste.
type Boards = { drag: string[]; clip: string[]; clipHasImage: boolean; dragCount: number; clipCount: number }
let seen: { dragCount: number; clipCount: number } | undefined

async function readBoards(): Promise<Boards | undefined> {
  const js = [
    'ObjC.import("AppKit")',
    'const d = $.NSPasteboard.pasteboardWithName($.NSPasteboardNameDrag)',
    'const c = $.NSPasteboard.generalPasteboard',
    'const u = d.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $())',
    'const drag = []',
    'for (let i = 0; u && i < u.count; i++) drag.push(u.objectAtIndex(i).path.js)',
    // Clipboard chứa file (copy trong Finder, clipboard history): lấy path, vì xin
    // PNG lúc đó chỉ ra icon của file.
    'const cu = c.readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $())',
    'const clip = []',
    'for (let i = 0; cu && i < cu.count; i++) { const x = cu.objectAtIndex(i); if (x.isFileURL) clip.push(x.path.js) }',
    'const t = c.types; const ts = []',
    'for (let i = 0; t && i < t.count; i++) ts.push(t.objectAtIndex(i).js)',
    'const clipHasImage = ts.some(x => /^public\\.(png|tiff|jpeg|heic)$|PNGf|TIFF/.test(x))',
    'JSON.stringify({ drag, clip, clipHasImage, dragCount: d.changeCount, clipCount: c.changeCount })',
  ].join('; ')
  const r = await io.process.run(['osascript', '-l', 'JavaScript', '-e', js], { timeoutMs: 10_000 }).catch(() => undefined)
  try {
    return r ? (JSON.parse(r.stdout.trim()) as Boards) : undefined
  } catch {
    return undefined
  }
}

// Ghi nhận trạng thái pasteboard hiện tại, để lần kéo/copy sau mới tính là mới.
async function markBoards() {
  const b = await readBoards()
  if (b) seen = { dragCount: b.dragCount, clipCount: b.clipCount }
}

// Ảnh cho các nhãn vừa xuất hiện mà không kèm path: kéo thả hay clipboard.
async function boardImages(count: number): Promise<(string | undefined)[]> {
  const b = await readBoards()
  const out: (string | undefined)[] = []
  if (!b) return out
  const isDrag = !seen || b.dragCount !== seen.dragCount
  seen = { dragCount: b.dragCount, clipCount: b.clipCount }
  // Cả hai đều đổi (copy rồi kéo trước khi dán): ưu tiên file kéo thả nếu là ảnh.
  if (isDrag) {
    const images: string[] = []
    for (const p of b.drag) {
      const r = await resolvePath(p)
      if (r && kindOf(r) === 'image') images.push(r)
    }
    // Kéo nhiều file một lúc: các nhãn cuối ứng với các file theo thứ tự.
    const tail = images.slice(-count)
    for (let i = 0; i < count; i++) out.push(tail[i])
    if (out.some(Boolean)) return out
  }
  const files: string[] = []
  for (const p of b.clip) {
    const r = await resolvePath(p)
    if (r && kindOf(r) === 'image') files.push(r)
  }
  if (files.length > 0) {
    const tail = files.slice(-count)
    for (let i = 0; i < count; i++) out.push(tail[i] ?? tail[0])
    return out
  }
  // Clipboard có file nhưng không phải ảnh, hoặc không có dữ liệu ảnh: đừng vẽ icon.
  if (b.clip.length > 0 || !b.clipHasImage) return out
  const clip = await clipboardImage()
  for (let i = 0; i < count; i++) out.push(clip)
  return out
}

async function droppedImage(inputText: string | undefined): Promise<string | undefined> {
  if (!inputText) return undefined
  const list = [...dropPaths(inputText), inputText.trim()]
  for (const c of list) {
    const p = await resolvePath(c)
    if (p && kindOf(p) === 'image') return p
  }
  return undefined
}


const tagsOf = (text: string) => [...text.matchAll(/\[Image #(\d+)\]/g)].map(m => m[1] ?? '')

// `before`: ô chat trước lần sửa (prompt.edit). Nhãn có trong bản sau mà không có
// trong bản trước là ảnh vừa dán, kể cả khi trùng số với ảnh đã xoá.
async function syncDraft(text: string, before: string | undefined, inputText?: string) {
  const tags = tagsOf(text)
  const old = before === undefined ? draft.map(d => d.tag) : tagsOf(before)
  const fresh = new Set(tags.filter(t => !old.includes(t)))
  const known = new Map(draft.map(d => [d.tag, d.file]))
  const freshTags = tags.filter(t => fresh.has(t) || !known.has(t))
  const dropped = await droppedImage(inputText)
  const fromBoards = !dropped && !looksLikePath(inputText) && freshTags.length > 0 ? await boardImages(freshTags.length) : []
  const next: DraftImage[] = []
  for (const tag of tags) {
    let file = fresh.has(tag) ? undefined : known.get(tag)
    if (!file) {
      const i = freshTags.indexOf(tag)
      file = dropped ?? fromBoards[i]
    }
    if (file) next.push({ tag, file })
  }
  const same = next.length === draft.length && next.every((d, i) => d.tag === draft[i]?.tag && d.file === draft[i]?.file)
  if (same) return
  draft = next
  for (const d of next) ensure(d.file)
  await io.setDraft(next)
}

function queueDraft(text: string, before?: string, inputText?: string) {
  if (!io || !cacheDir) return
  if (draft.length === 0 && !text.includes('[Image #')) return
  syncing = syncing.then(() => syncDraft(text, before, inputText)).catch(() => undefined)
}

// ---------------------------------------------------------------- vẽ

type Els = EngineElements['terminal']

function size(info: Info, maxCols: number, isThumb = false): { columns: number; rows: number } {
  if (isThumb) {
    const ratio = info.h / Math.max(1, info.w)
    let columns = Math.min(maxCols, 24)
    let rows = Math.round(columns * ratio * 0.5)
    if (rows > 8) {
      rows = 8
      columns = Math.max(4, Math.round((rows * 2) / ratio))
    }
    return { columns, rows: Math.max(2, rows) }
  }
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

function Preview(props: { els: Els; path: string; requestId: string; index: number; maxCols: number; label?: string }) {
  const { els, path, requestId, index, maxCols, label: thumbLabel } = props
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
  if (thumbLabel !== undefined && info.png) {
    const t = size(info, maxCols, true)
    return (
      <Box flexDirection="column" marginTop={1}>
        <Image key={key} source={{ file: info.png, format: 'png' }} columns={t.columns} rows={t.rows} alt={`🖼 ${thumbLabel}`} />
        <Text dimColor>🖼 {thumbLabel}</Text>
      </Box>
    )
  }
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

function withMedia(
  els: Els,
  e: { requestId: string; viewport?: { columns: number } },
  paths: string[],
  row: RenderElement,
  thumbs: { path: string; label: string }[] = [],
): RenderElement {
  if (!io || paths.length + thumbs.length === 0) return row
  const { Box } = els
  for (const p of paths) ensure(p)
  for (const t of thumbs) ensure(t.path)
  const maxCols = Math.max(10, (e.viewport?.columns ?? 80) - 6)
  return (
    <Box flexDirection="column">
      {row}
      <Box flexDirection="column" marginLeft={2}>
        {thumbs.length > 0 ? (
          <Box flexDirection="row" gap={2}>
            {thumbs.map((t, i) => Preview({ els, path: t.path, requestId: e.requestId, index: 100 + i, maxCols, label: t.label }))}
          </Box>
        ) : null}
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

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    cwd = e.cwd
    io = {
      fs: {
        stat: (path, options) => $.fs.stat(path, options),
        exists: path => $.fs.exists(path),
        write: (path, data) => $.fs.write(path, data),
      },
      messages: last => $.session.messages({ as: 'api', last }),
      setPasted: value => $.state.set(PASTED, value),
      setDraft: value => $.state.set(DRAFT, value),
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
    void markBoards()
    // Vẽ lại các row đã hiện trước lúc này (resume session).
    $.ui.invalidate('ui.render')
    return started
  })

  // Ô chat thay đổi (gõ, dán, kéo thả, gửi, xoá): cập nhật ảnh của bản nháp.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    queueDraft(box.text, e.text, e.inputText)
    return box
  })
  on('prompt.change', async ($, e, next) => {
    const box = await next(e)
    queueDraft(e.text)
    return box
  })

  // Dải phía trên ô chat: thumbnail các ảnh đang chờ gửi.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { value: images } = await $.state.get(DRAFT)
    if (e.surface !== 'terminal' || e.props.hasSurvey || !images || images.length === 0) return next(e)
    const { Box, Text, Image } = $.ui.resolve(e)
    const rows = Math.max(2, Math.min(6, e.props.maxRows - 1))
    return (
      <Box flexDirection="row" gap={2}>
        {images.slice(0, 6).map((d, i) => {
          const info = infos.get(d.file)
          const src = info?.png ?? (extOf(d.file) === 'png' ? d.file : undefined)
          if (!src) return <Text dimColor>🖼 Image #{d.tag} …</Text>
          const ratio = info ? info.h / Math.max(1, info.w) : 0.75
          const columns = Math.max(4, Math.min(24, Math.round((rows * 2) / ratio)))
          return (
            <Box flexDirection="column">
              <Image key={`draft-${i}-${hash(d.file)}`} source={{ file: src, format: 'png' }} columns={columns} rows={rows} alt={`🖼 Image #${d.tag}`} />
              <Text dimColor>🖼 Image #{d.tag}</Text>
            </Box>
          )
        })}
      </Box>
    )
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
    const thumbs: { path: string; label: string }[] = []
    const tags = [...e.props.text.matchAll(/\[Image #(\d+)\]/g)].map(m => m[1] ?? '')
    if (tags.length > 0 && cacheDir) {
      const { value: pasted } = await $.state.get(PASTED)
      // Sau reload: nạp lại map từ $.state.
      for (const [k, v] of Object.entries(pasted ?? {})) if (!pastedFiles.has(k)) pastedFiles.set(k, v)
      const msgKey = msgKeyOf(e.props.text)
      wantPasted(tags.map(t => `${msgKey}#${t}`))
      for (const tag of tags) {
        const key = `${msgKey}#${tag}`
        const file = pastedFiles.get(key) ?? ((tries.get(key) ?? 0) >= 1 && !extracting ? pastedFiles.get(`#${tag}`) : undefined)
        if (file && !paths.includes(file)) thumbs.push({ path: file, label: `Image #${tag}` })
      }
    }
    return e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row, thumbs) : row
  })

  // Tool call đọc / ghi / tạo file media (Read, Write, Bash ffmpeg, screenshot…).
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.isRunning || e.props.isErrored) return row
    const paths = await findMedia(toolText(e.props.tool, e.props.input, e.props.output))
    if (player?.requestId === e.requestId) await $.state.get(PROGRESS)
    return e.surface === 'terminal' ? withMedia($.ui.resolve(e), e, paths, row) : row
  })
}
