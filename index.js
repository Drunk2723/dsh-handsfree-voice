/** Host half: authenticated local audio stream, VAD/speaker gate, atomic voice takeover. */
import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'

export const name = 'dsh-handsfree-voice'
export const inject = ['webServer', 'speechController', 'speechToText', 'agents', 'sessionController', 'credentials']

const ROUTE = '/plugins/dsh-handsfree-voice/audio'
// Calibrated conservatively for the compact spectral voice signature. This is
// deliberately fail-closed; enrollment prepares several templates.
const SPEAKER_THRESHOLD = 0.86

function encodeWav(samples) {
  const buffer = Buffer.allocUnsafe(44 + samples.length * 2)
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + samples.length * 2, 4); buffer.write('WAVE', 8)
  buffer.write('fmt ', 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(16000, 24); buffer.writeUInt32LE(32000, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36); buffer.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]))
    buffer.writeInt16LE(Math.round(value * (value < 0 ? 32768 : 32767)), 44 + i * 2)
  }
  return buffer.toString('base64')
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / Math.sqrt(na * nb + 1e-12)
}

function scoreAgainst(template, enrolled) {
  let best = -1
  for (const candidate of enrolled) best = Math.max(best, cosine(template, candidate))
  return best
}

export async function apply(ctx) {
  const key = 'dsh-handsfree-voice/voiceprint'
  let enrolled = []
  let enrollment = null
  let activeMode = 'listen'
  let paused = false
  let owner = null
  const clients = new Map()
  let ownerGeneration = 0
  let worker = null
  let workerReady = false
  let speechReady = false
  let disposed = false
  let processing = Promise.resolve()

  try {
    const record = await ctx.credentials.readRecord(key)
    if (record?.kind === 'grant' && Array.isArray(record.payload?.templates)) {
      enrolled = record.payload.templates.filter(value => Array.isArray(value) && value.length > 0)
    }
  } catch (error) {
    ctx.logger?.warn?.(`[hands-free] cannot read voice template: ${String(error)}`)
  }

  const anchorCandidates = [
    process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, 'package.json'),
    process.resourcesPath && path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    process.resourcesPath && path.join(process.resourcesPath, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  ].filter(Boolean)
  const installAnchor = anchorCandidates.find(candidate => fs.existsSync(candidate))
  if (!installAnchor) throw new Error('cannot locate the installed DSH runtime for local audio analysis')
  const requireRuntime = createRequire(installAnchor)
  const { WebSocketServer } = requireRuntime('ws')
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 256 * 1024 })

  function send(ws, value) {
    if (ws?.readyState === 1) ws.send(JSON.stringify(value))
  }

  function status(ws = owner?.socket) {
    const client = clients.get(ws)
    if (!client) return
    send(ws, {
      type: 'state', enrolled: enrolled.length > 0, templates: enrolled.length,
      worker: workerReady, speechReady, threshold: SPEAKER_THRESHOLD,
      role: owner === client ? 'owner' : 'standby', paused,
    })
  }

  function broadcastStatus() {
    for (const client of clients.values()) status(client.socket)
  }

  function resetAnalysis() {
    worker?.postMessage({ type: 'reset' })
  }

  /** Change the sole audio owner without disconnecting either page. */
  function setOwner(next) {
    if (owner === next) return
    owner = next
    ownerGeneration++
    enrollment = null
    activeMode = 'listen'
    resetAnalysis()
    broadcastStatus()
    if (next && !paused) useMicrophone(next).catch(error => send(next.socket, { type: 'error', stage: 'speech', message: String(error?.message ?? error) }))
  }

  async function useMicrophone(client) {
    if (owner !== client || paused) return
    const generation = ownerGeneration
    activeMode = 'listen'
    resetAnalysis()
    const catalog = await ctx.speechController.catalog()
    if (owner !== client || ownerGeneration !== generation) return
    const selected = catalog.selection
    try { ctx.speechController.prepare(selected.providerId) } catch {}
    const snap = ctx.speechToText.snapshot()
    const provider = snap.providers.find(item => item.id === selected.providerId)
    speechReady = provider?.preparation?.phase === 'ready' || provider?.preparation?.phase === 'standby'
    status(client.socket)
  }

  async function supersede(sessionId, text) {
    const resolved = await ctx.sessionController.resolveAgent(sessionId)
    if (resolved?.error || !resolved?.agent) throw new Error(resolved?.error?.message ?? '会话不存在或未运行')
    const agent = resolved.agent
    const wasRunning = agent.status === 'running'
    const hadPending = agent.inbox?.hasPending === true
    const cancelStarted = performance.now()
    if (wasRunning || hadPending) agent.cancel({ kind: 'user' }, { keepInbox: false })
    const requestId = `voice-${randomUUID()}`
    const promptStarted = performance.now()
    const result = await ctx.sessionController.prompt({
      requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }],
    }, new AbortController().signal)
    return {
      wasRunning, hadPending, accepted: result?.accepted === true,
      cancelMs: wasRunning || hadPending ? promptStarted - cancelStarted : 0,
      acceptMs: performance.now() - promptStarted,
    }
  }

  async function processSegment(message, sourceSocket, generation, sessionId) {
    if (disposed || paused || owner?.socket !== sourceSocket || ownerGeneration !== generation) return
    const signature = message.signature
    if (!signature || signature.length === 0) {
      send(sourceSocket, { type: 'rejected', reason: 'unvoiced', duration: message.duration })
      return
    }
    const score = scoreAgainst(signature, enrolled)
    if (!enrolled.length || score < SPEAKER_THRESHOLD) {
      send(sourceSocket, { type: 'rejected', reason: 'speaker', score, threshold: SPEAKER_THRESHOLD })
      return
    }
    if (!sessionId || owner?.binding?.sessionId !== sessionId) {
      send(sourceSocket, { type: 'rejected', reason: 'session-changed', score })
      return
    }
    send(sourceSocket, { type: 'verified', score, duration: message.duration })
    const samples = message.samples
    const snapshot = ctx.speechToText.snapshot()
    const selection = snapshot.selection
    const wav = encodeWav(samples)
    send(sourceSocket, { type: 'transcribing', audioBytes: Math.floor(wav.length * 3 / 4) })
    const started = performance.now()
    let transcript
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(new Error('voice transcription timed out')), 30000)
      try {
        transcript = await ctx.speechController.transcribe({
          audioBase64: wav, providerId: selection.providerId, language: selection.language,
        }, controller.signal)
      } finally { clearTimeout(timeout) }
    } catch (error) {
      send(sourceSocket, { type: 'error', stage: 'transcribe', message: error instanceof Error ? error.message : String(error) })
      return
    }
    const inferenceMs = performance.now() - started
    const text = typeof transcript?.text === 'string' ? transcript.text.trim() : ''
    if (!text || /^[\p{P}\p{S}\s]+$/u.test(text)) {
      send(sourceSocket, { type: 'rejected', reason: 'empty-transcript', inferenceMs })
      return
    }
    if (owner?.socket !== sourceSocket || ownerGeneration !== generation || owner?.binding?.sessionId !== sessionId) {
      send(sourceSocket, { type: 'rejected', reason: 'session-changed', inferenceMs })
      return
    }
    try {
      const timing = await supersede(sessionId, text)
      send(sourceSocket, { type: 'submitted', sessionId, text, score, inferenceMs, ...timing, at: Date.now() })
    } catch (error) {
      send(sourceSocket, { type: 'error', stage: 'submit', message: error instanceof Error ? error.message : String(error) })
    }
  }

  try {
    worker = new Worker(new URL('./worker.js', import.meta.url))
    worker.on('message', message => {
      if (disposed) return
      if (message?.type === 'ready') {
        workerReady = true; status()
      } else if (message?.type === 'speech-start') {
        send(owner?.socket, { type: 'vad', active: true })
      } else if (message?.type === 'speech-end') {
        send(owner?.socket, { type: 'vad', active: false })
      } else if (message?.type === 'error') {
        send(owner?.socket, { type: 'error', stage: 'analysis', message: message.message })
      } else if (message?.type === 'segment') {
        const current = owner
        const generation = ownerGeneration
        if (!current) return
        if (activeMode === 'enroll') {
          if (!enrollment) return
          if (message.signature) enrollment.templates.push(Array.from(message.signature))
          send(current.socket, {
            type: 'enroll-progress', samples: enrollment.templates.length,
            duration: message.duration, accepted: Boolean(message.signature),
          })
          return
        }
        const sessionId = current.binding?.sessionId
        processing = processing.then(() => processSegment(message, current.socket, generation, sessionId)).catch(error => {
          send(current.socket, { type: 'error', stage: 'processing', message: error instanceof Error ? error.message : String(error) })
        })
      }
    })
    worker.on('error', error => {
      workerReady = false
      send(owner?.socket, { type: 'error', stage: 'worker', message: error.message })
    })
    worker.on('exit', () => { workerReady = false })
  } catch (error) {
    send(owner?.socket, { type: 'error', stage: 'worker', message: error instanceof Error ? error.message : String(error) })
  }

  const routeDispose = ctx.webServer.registerUpgrade({
    path: ROUTE,
    handler(req, socket, head, peer) {
      if (!peer) { socket.destroy(); return }
      wss.handleUpgrade(req, socket, head, ws => {
        if (disposed) { ws.close(1001, 'plugin disposed'); return }
        const client = { socket: ws, binding: null }
        clients.set(ws, client)
        ws.on('message', (data, isBinary) => {
          if (clients.get(ws) !== client) return
          if (isBinary) {
            if (owner !== client || paused) return
            const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
            if (bytes.length < 2) return
            const count = bytes.length >> 1
            const samples = new Float32Array(count)
            for (let i = 0; i < count; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768
            worker?.postMessage({ type: 'audio', samples }, [samples.buffer])
            return
          }
          let message
          try { message = JSON.parse(String(data)) } catch { return }
          const isOwner = owner === client
          const requireOwner = () => {
            if (isOwner) return true
            send(ws, { type: 'error', stage: 'ownership', message: '另一个窗口正在免提监听；请先点“在此窗口接管”' })
            return false
          }
          if (message.type === 'bind' && typeof message.sessionId === 'string') {
            const binding = { sessionId: message.sessionId }
            client.binding = binding
            ctx.sessionController.resolveAgent(message.sessionId).then(result => {
              if (clients.get(ws) !== client) return
              if (result?.error || !result?.agent) {
                if (client.binding === binding) client.binding = null
                send(ws, { type: 'error', stage: 'bind', message: result?.error?.message ?? '当前会话不可用' })
                return
              }
              send(ws, { type: 'bound', sessionId: message.sessionId })
              if (owner === client && !paused) useMicrophone(client).catch(error => send(ws, { type: 'error', stage: 'speech', message: String(error?.message ?? error) }))
            }).catch(error => send(ws, { type: 'error', stage: 'bind', message: String(error?.message ?? error) }))
          } else if (message.type === 'unbind' && client.binding?.sessionId === message.sessionId) {
            client.binding = null
            if (owner === client) resetAnalysis()
          } else if (message.type === 'claim-owner') {
            setOwner(client)
          } else if (message.type === 'pause' && requireOwner()) {
            if (!paused) {
              paused = true
              ownerGeneration++
              enrollment = null
              activeMode = 'listen'
              resetAnalysis()
              broadcastStatus()
            }
          } else if (message.type === 'resume' && requireOwner()) {
            if (paused) {
              paused = false
              ownerGeneration++
              enrollment = null
              activeMode = 'listen'
              resetAnalysis()
              broadcastStatus()
              useMicrophone(client).catch(error => send(ws, { type: 'error', stage: 'speech', message: String(error?.message ?? error) }))
            } else status(ws)
          } else if (message.type === 'enroll-start' && requireOwner()) {
            if (paused) {
              send(ws, { type: 'error', stage: 'enroll', message: '请先点击听筒恢复常听，再登记声纹' })
              return
            }
            enrollment = { templates: [] }
            activeMode = 'enroll'
            resetAnalysis()
            send(ws, { type: 'enroll-progress', samples: 0 })
          } else if (message.type === 'enroll-cancel' && requireOwner()) {
            enrollment = null; activeMode = 'listen'; resetAnalysis()
            send(ws, { type: 'enroll-cancelled' })
          } else if (message.type === 'enroll-commit' && requireOwner()) {
            const templates = enrollment?.templates ?? []
            if (templates.length < 2) {
              send(ws, { type: 'error', stage: 'enroll', message: '至少需要两段清晰的语音样本' })
              return
            }
            Promise.resolve(ctx.credentials.modifyRecord(key, async () => ({
              kind: 'grant',
              payload: { version: 1, templates, threshold: SPEAKER_THRESHOLD, createdAt: Date.now() },
            }))).then(() => {
              enrolled = templates
              enrollment = null; activeMode = 'listen'; resetAnalysis()
              broadcastStatus()
              send(ws, { type: 'enrolled', samples: templates.length })
              useMicrophone(client).catch(() => {})
            }, error => send(ws, { type: 'error', stage: 'enroll', message: String(error?.message ?? error) }))
          } else if (message.type === 'delete-enrollment' && requireOwner()) {
            Promise.resolve(ctx.credentials.deleteRecord(key)).then(() => {
              enrolled = []; enrollment = null; activeMode = 'listen'; resetAnalysis(); broadcastStatus()
            }, error => send(ws, { type: 'error', stage: 'enroll', message: String(error?.message ?? error) }))
          } else if (message.type === 'probe') {
            status(ws)
          }
        })
        ws.on('close', () => {
          if (clients.get(ws) !== client) return
          clients.delete(ws)
          if (owner === client) setOwner(clients.values().next().value ?? null)
        })
        ws.on('error', () => {})
        if (owner === null) setOwner(client)
        else status(ws)
      })
    },
  })

  ctx.effect(() => async () => {
    disposed = true
    ownerGeneration++
    try { routeDispose() } catch {}
    owner = null
    for (const client of clients.values()) { try { client.socket.terminate() } catch {} }
    clients.clear()
    try { wss.close() } catch {}
    try { await worker?.terminate() } catch {}
    worker = null
  })
}
