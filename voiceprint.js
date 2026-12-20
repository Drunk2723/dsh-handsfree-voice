/**
 * Compact, dependency-free voice signature used as the local speaker gate.
 * It describes spectral envelope, short-term variation, brightness and pitch;
 * it is not a neural speaker-recognition model and cannot certify liveness.
 */

const SR = 16000
const FRAME = 400
const HOP = 160
const NFFT = 512
const MEL_BANDS = 24
const CEPSTRA = 13

function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t
      t = im[i]; im[i] = im[j]; im[j] = t
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = -2 * Math.PI / len
    const wr = Math.cos(angle), wi = Math.sin(angle)
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2
        const xr = re[b] * cr - im[b] * ci
        const xi = re[b] * ci + im[b] * cr
        re[b] = re[a] - xr; im[b] = im[a] - xi
        re[a] += xr; im[a] += xi
        const nr = cr * wr - ci * wi
        ci = cr * wi + ci * wr; cr = nr
      }
    }
  }
}

function hzMel(hz) { return 2595 * Math.log10(1 + hz / 700) }
function melHz(m) { return 700 * (10 ** (m / 2595) - 1) }

const melEdges = Array.from({ length: MEL_BANDS + 2 }, (_, i) => melHz(hzMel(80) + (hzMel(7600) - hzMel(80)) * i / (MEL_BANDS + 1)))
const melBins = melEdges.map(hz => Math.floor((NFFT + 1) * hz / SR))
const melFilters = Array.from({ length: MEL_BANDS }, (_, m) => {
  const left = melBins[m], center = Math.max(melBins[m + 1], melBins[m] + 1), right = Math.max(melBins[m + 2], center + 1)
  const weights = new Float32Array(NFFT / 2 + 1)
  for (let k = left; k < center && k < weights.length; k++) weights[k] = (k - left) / (center - left)
  for (let k = center; k < right && k < weights.length; k++) weights[k] = (right - k) / (right - center)
  return weights
})
const dct = Array.from({ length: CEPSTRA }, (_, k) => Array.from({ length: MEL_BANDS }, (_, m) =>
  Math.cos(Math.PI * k * (m + 0.5) / MEL_BANDS) * (k === 0 ? Math.sqrt(1 / MEL_BANDS) : Math.sqrt(2 / MEL_BANDS))))

function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[sorted.length >> 1]
}

function pitchOf(frame) {
  let best = 0, bestScore = 0
  const start = 48, end = 240 // 66–333 Hz
  for (let lag = start; lag <= end; lag++) {
    let dot = 0, a = 0, b = 0
    for (let i = 0; i + lag < frame.length; i += 2) {
      const x = frame[i], y = frame[i + lag]
      dot += x * y; a += x * x; b += y * y
    }
    const score = dot / Math.sqrt(a * b + 1e-12)
    if (score > bestScore) { bestScore = score; best = lag }
  }
  return bestScore > 0.45 ? SR / best : 0
}

/** Extract the operator's voice signature from a 16 kHz mono utterance. */
export function voiceSignature(input) {
  const samples = input instanceof Float32Array ? input : Float32Array.from(input)
  if (samples.length < FRAME) throw new Error('utterance is too short for a voice signature')
  const maxStart = samples.length - FRAME
  const rawFrames = []
  let peakRms = 0
  for (let start = 0; start <= maxStart; start += HOP) {
    let energy = 0
    for (let i = 0; i < FRAME; i++) energy += samples[start + i] ** 2
    const rms = Math.sqrt(energy / FRAME)
    peakRms = Math.max(peakRms, rms)
    rawFrames.push({ start, rms })
  }
  const gate = Math.max(0.003, peakRms * 0.16)
  const cepstra = []
  const centroids = [], zcrs = [], pitches = [], rmsValues = []
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), power = new Float64Array(NFFT / 2 + 1)
  for (const { start, rms } of rawFrames) {
    if (rms < gate) continue
    let prev = 0, zc = 0
    for (let i = 0; i < FRAME; i++) {
      const value = samples[start + i]
      const differentiated = value - 0.97 * prev
      prev = value
      re[i] = differentiated * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (FRAME - 1)))
      im[i] = 0
      if (i > 0 && ((value >= 0) !== (samples[start + i - 1] >= 0))) zc++
    }
    re.fill(0, FRAME); im.fill(0)
    fft(re, im)
    let weighted = 0, sumPower = 0
    for (let k = 0; k <= NFFT / 2; k++) {
      power[k] = re[k] * re[k] + im[k] * im[k]
      weighted += power[k] * k * SR / NFFT; sumPower += power[k]
    }
    centroids.push(sumPower > 0 ? weighted / sumPower : 0)
    zcrs.push(zc / FRAME)
    rmsValues.push(rms)
    const pitch = pitchOf(samples.subarray(start, start + FRAME))
    if (pitch > 0) pitches.push(pitch)
    const logMel = melFilters.map(filter => {
      let sum = 0
      for (let k = 0; k < filter.length; k++) sum += power[k] * filter[k]
      return Math.log(sum + 1e-10)
    })
    cepstra.push(dct.map(row => row.reduce((sum, weight, m) => sum + weight * logMel[m], 0)))
  }
  if (cepstra.length < 4) throw new Error('not enough voiced speech for a voice signature')
  const mean = new Float64Array(CEPSTRA), std = new Float64Array(CEPSTRA)
  for (const frame of cepstra) for (let k = 0; k < CEPSTRA; k++) mean[k] += frame[k] / cepstra.length
  for (const frame of cepstra) for (let k = 0; k < CEPSTRA; k++) std[k] += (frame[k] - mean[k]) ** 2 / cepstra.length
  const vector = []
  for (let k = 1; k < CEPSTRA; k++) vector.push(mean[k])
  for (let k = 1; k < CEPSTRA; k++) vector.push(Math.sqrt(std[k]))
  const cm = median(centroids), zm = median(zcrs), pm = median(pitches), pmax = pitches.length ? Math.max(...pitches) : 0
  vector.push((cm - 1800) / 1200, (zm - 0.10) / 0.08, (pm - 150) / 80, (pmax - 180) / 100)
  const norm = Math.sqrt(vector.reduce((s, x) => s + x * x, 0)) || 1
  return Float32Array.from(vector, x => x / norm)
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / Math.sqrt(na * nb + 1e-12)
}

/** Best-match score against the enrolled templates. */
export function speakerScore(signature, templates) {
  if (!Array.isArray(templates) || templates.length === 0) return -1
  let best = -1
  for (const template of templates) best = Math.max(best, cosine(signature, template))
  return best
}
