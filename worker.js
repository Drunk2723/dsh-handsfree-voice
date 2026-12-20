/**
 * Isolated, dependency-free speech segmentation thread. It decides only where
 * a candidate utterance starts and ends; the preserved voiceprint gate makes
 * the actual speaker/noise decision before DSH's official recognizer is called.
 */
import { parentPort } from 'node:worker_threads'
import { voiceSignature } from './voiceprint.js'

const RATE = 16000
const FRAME = 320 // 20 ms
const PREROLL = 10 // 200 ms before onset
const HANGOVER = 28 // 560 ms trailing silence
const MIN_FRAMES = 12 // 240 ms minimum candidate
const MAX_FRAMES = 1200 // 24 s hard cut, matching the previous behavior
const MIN_RMS = 0.006
const NOISE_FACTOR = 2.8
const HYSTERESIS = 0.7
const MAX_ZCR = 0.34 // reject stationary high-frequency hiss before it becomes a candidate

let pending = []
let pendingLength = 0
let preRoll = []
let utterance = []
let active = false
let noiseFloor = 0.0018
let onsetFrames = 0
let silenceFrames = 0
let totalSamples = 0

function reset() {
  pending = []
  pendingLength = 0
  preRoll = []
  utterance = []
  active = false
  noiseFloor = 0.0018
  onsetFrames = 0
  silenceFrames = 0
  totalSamples = 0
}

function finish(totalFrames) {
  const frames = utterance
  const startSample = Math.max(0, totalFrames - frames.length) * FRAME
  active = false
  utterance = []
  preRoll = []
  onsetFrames = 0
  silenceFrames = 0
  if (frames.length >= MIN_FRAMES) {
    const samples = new Float32Array(frames.length * FRAME)
    for (let i = 0; i < frames.length; i++) samples.set(frames[i], i * FRAME)
    let signature = null
    try { signature = Array.from(voiceSignature(samples)) } catch {}
    parentPort.postMessage({
      type: 'segment',
      // Electron does not allow native/external buffers over worker ports.
      samples: Array.from(samples),
      signature,
      start: startSample / RATE,
      duration: samples.length / RATE,
    })
  }
  parentPort.postMessage({ type: 'speech-end' })
}

function processFrame(frame, totalFrames) {
  let energy = 0, crossings = 0
  for (let i = 0; i < frame.length; i++) {
    energy += frame[i] * frame[i]
    if (i > 0 && ((frame[i] >= 0) !== (frame[i - 1] >= 0))) crossings++
  }
  const rms = Math.sqrt(energy / frame.length)
  const threshold = Math.max(MIN_RMS, noiseFloor * NOISE_FACTOR)
  const speechLike = rms >= threshold && crossings / FRAME <= MAX_ZCR

  if (!active) {
    preRoll.push(frame)
    if (preRoll.length > PREROLL) preRoll.shift()
    if (speechLike) onsetFrames++
    else {
      onsetFrames = 0
      if (rms < threshold * 1.25) noiseFloor = noiseFloor * 0.98 + rms * 0.02
    }
    if (onsetFrames >= 2) {
      active = true
      utterance = preRoll.slice()
      preRoll = []
      silenceFrames = 0
      parentPort.postMessage({ type: 'speech-start' })
    }
    return
  }

  utterance.push(frame)
  if (rms >= threshold * HYSTERESIS && crossings / FRAME <= MAX_ZCR) silenceFrames = 0
  else silenceFrames++
  if (silenceFrames >= HANGOVER || utterance.length >= MAX_FRAMES) finish(totalFrames)
}

parentPort.on('message', message => {
  if (message?.type === 'reset') {
    reset()
    return
  }
  if (message?.type !== 'audio') return
  try {
    const samples = message.samples instanceof Float32Array ? message.samples : Float32Array.from(message.samples)
    for (let i = 0; i < samples.length; i++) pending.push(samples[i])
    pendingLength += samples.length
    let offset = 0
    while (pendingLength - offset >= FRAME) {
      const frame = Float32Array.from(pending.slice(offset, offset + FRAME))
      offset += FRAME
      processFrame(frame, Math.floor((totalSamples + offset) / FRAME))
    }
    if (offset > 0) {
      pending = pending.slice(offset)
      pendingLength -= offset
    }
    totalSamples += samples.length
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) })
  }
})

parentPort.postMessage({ type: 'ready' })
