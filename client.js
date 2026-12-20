/**
 * Client half: always-on microphone stream and the compact enrollment/status UI.
 * Decisions (VAD, identity, transcription, takeover) stay on the local Host.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-handsfree-voice',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React
    const PHRASES = [
      '今天天气不错，我们开始处理手头的事情。',
      '请继续刚才的任务，并把结果告诉我。',
      '现在换一个新的安排，先完成这一项。',
    ]
    const CAPTURE_ID = 'dsh-handsfree-voice:pcm-capture'
    const PAUSED_KEY = 'dsh-handsfree-voice.paused.v1'
    const WORKLET_SOURCE = [
      'class HFPcmCapture extends AudioWorkletProcessor {',
      '  constructor() { super(); this.buf = new Float32Array(640); this.n = 0 }',
      '  process(inputs, outputs) {',
      '    const input = inputs[0] && inputs[0][0]',
      '    const output = outputs[0] && outputs[0][0]',
      '    if (output) output.fill(0)',
      '    if (!input) return true',
      '    for (let i = 0; i < input.length; i++) {',
      '      this.buf[this.n++] = input[i]',
      '      if (this.n === this.buf.length) {',
      '        const pcm = new Int16Array(this.buf.length)',
      '        for (let j = 0; j < pcm.length; j++) pcm[j] = Math.max(-32768, Math.min(32767, Math.round(this.buf[j] * 32767)))',
      '        this.port.postMessage(pcm.buffer, [pcm.buffer]); this.n = 0',
      '      }',
      '    }',
      '    return true',
      '  }',
      '}',
      "registerProcessor('dsh-handsfree-voice:pcm-capture', HFPcmCapture)",
    ].join('\n')

    class VoiceController {
      constructor() {
        this.listeners = new Set()
        this.snapshot = {
          phase: 'starting', detail: '', enrolled: false, templates: 0,
          worker: false, speechReady: false, sessionId: null, bound: false,
          enrolling: false, enrollSamples: 0, lastText: '', role: null, paused: false,
        }
        try { this.preferencePaused = localStorage.getItem(PAUSED_KEY) === '1' } catch { this.preferencePaused = false }
        this.sessionId = null
        this.ws = null
        this.closed = false
        this.reconnectTimer = null
        this.captureRetryTimer = null
        this.retryCount = 0
        this.capture = null
        this.starting = null
        this.resumeTimer = null
        this.flashTimer = null
        this.openWaiters = []
        this.connect()
      }

      subscribe = listener => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
      getSnapshot = () => this.snapshot
      set(patch) {
        this.snapshot = { ...this.snapshot, ...patch }
        for (const listener of this.listeners) { try { listener(this.snapshot) } catch {} }
      }
      flash(phase, detail, ms = 1800) {
        clearTimeout(this.flashTimer)
        this.set({ phase, detail })
        this.flashTimer = setTimeout(() => {
          if (this.snapshot.phase === phase && this.snapshot.enrolled && this.snapshot.role === 'owner' && !this.snapshot.paused) this.set({ phase: 'listening', detail: '' })
        }, ms)
      }
      url() {
        // DSH Desktop serves the page from dsh-app://app, while its authenticated
        // transport reaches the Host at the URL exposed by the desktop bridge.
        // A normal browser has no transport override and uses this document's origin.
        const base = globalThis.__DSH_TRANSPORT__?.streamBaseUrl || document.baseURI
        const url = new URL('/plugins/dsh-handsfree-voice/audio', base)
        if (url.protocol === 'http:') url.protocol = 'ws:'
        else if (url.protocol === 'https:') url.protocol = 'wss:'
        return url.href
      }
      connect() {
        if (this.closed) return
        clearTimeout(this.reconnectTimer)
        let ws
        try { ws = new WebSocket(this.url()) } catch (error) {
          this.set({ phase: 'disconnected', detail: String(error?.message ?? error) }); return
        }
        this.ws = ws
        ws.onopen = () => {
          if (this.ws !== ws) return
          this.retryCount = 0
          for (const resolve of this.openWaiters.splice(0)) resolve()
          if (this.sessionId) ws.send(JSON.stringify({ type: 'bind', sessionId: this.sessionId }))
          ws.send(JSON.stringify({ type: 'probe' }))
          this.set({ phase: this.snapshot.phase === 'disconnected' ? 'starting' : this.snapshot.phase, detail: '' })
        }
        ws.onmessage = event => {
          if (this.ws !== ws || typeof event.data !== 'string') return
          let message
          try { message = JSON.parse(event.data) } catch { return }
          this.handle(message)
        }
        ws.onerror = () => {}
        ws.onclose = event => {
          if (this.ws !== ws) return
          this.ws = null
          for (const reject of this.openWaiters.splice(0)) reject(new Error('语音服务连接已断开'))
          if (this.closed) return
          this.stopCapture()
          this.set({ role: null, bound: false, enrolling: false, enrollSamples: 0 })
          if ([1008, 4401, 4403].includes(event.code)) {
            this.set({ phase: 'error', detail: `本机语音服务拒绝了连接（${event.code}）；请刷新页面` })
            return
          }
          const base = Math.min(8000, 600 * 2 ** Math.min(this.retryCount++, 4))
          const delay = Math.round(base * (0.85 + Math.random() * 0.3))
          this.set({ phase: 'disconnected', detail: `正在重新连接本机语音服务（${Math.max(1, Math.round(delay / 1000))} 秒）` })
          this.reconnectTimer = setTimeout(() => this.connect(), delay)
        }
      }
      send(control) {
        if (this.ws?.readyState === 1) { this.ws.send(JSON.stringify(control)); return true }
        return false
      }
      waitOpen() {
        if (this.ws?.readyState === 1) return Promise.resolve()
        return new Promise((resolve, reject) => this.openWaiters.push(resolve, reject))
      }
      attach(sessionId) {
        this.sessionId = sessionId
        if (!sessionId) return
        if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'bind', sessionId }))
      }
      detach(sessionId) {
        if (this.sessionId !== sessionId) return
        this.sessionId = null
        if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'unbind', sessionId }))
        this.set({ bound: false, sessionId: null })
      }
      handle(message) {
        if (message.type !== 'state' && message.type !== 'bound'
          && (this.snapshot.role !== 'owner' || this.snapshot.paused)) return
        switch (message.type) {
          case 'state': {
            const role = message.role === 'owner' ? 'owner' : 'standby'
            const shouldPause = Boolean(message.paused) || this.preferencePaused
            const patch = {
              enrolled: message.enrolled, templates: message.templates,
              worker: message.worker, speechReady: message.speechReady, role, paused: shouldPause,
            }
            if (role !== 'owner') {
              this.stopCapture()
              Object.assign(patch, { enrolling: false, enrollSamples: 0, phase: 'standby', detail: '', paused: Boolean(message.paused) })
              this.set(patch)
            } else if (!message.worker) {
              Object.assign(patch, { phase: 'starting', detail: '', enrolling: false })
              this.set(patch)
            } else if (shouldPause) {
              this.stopCapture()
              Object.assign(patch, { phase: 'paused', detail: '', enrolling: false, enrollSamples: 0 })
              this.set(patch)
              if (!message.paused) this.send({ type: 'pause' })
            } else if (!message.enrolled) {
              this.stopCapture()
              Object.assign(patch, { phase: 'needs-enroll', detail: '', paused: false })
              this.set(patch)
            } else {
              if (!this.snapshot.enrolling) Object.assign(patch, { phase: 'listening', detail: '', paused: false })
              this.set(patch)
              this.ensureCapture().catch(error => this.captureFailed(error))
            }
            break
          }
          case 'bound':
            this.set({ bound: true, sessionId: message.sessionId })
            break
          case 'vad':
            if (this.snapshot.enrolled && !this.snapshot.enrolling) {
              this.set({ phase: message.active ? 'hearing' : 'listening', detail: '' })
            }
            break
          case 'verified':
            this.set({ phase: 'transcribing', detail: `声纹 ${Number(message.score).toFixed(3)}` })
            break
          case 'transcribing':
            this.set({ phase: 'transcribing', detail: '正在本机转写' })
            break
          case 'submitted':
            this.set({ phase: 'sent', lastText: message.text, detail: '' })
            this.flash('sent', '', 1500)
            break
          case 'rejected':
            if (!this.snapshot.enrolling) {
              if (message.reason === 'unvoiced' || message.reason === 'empty-transcript') this.flash('ignored', '已忽略非语音声音', 1500)
              else if (message.reason === 'speaker') this.flash('ignored', '已忽略：不是登记操作者的声音', 2000)
              else if (message.reason === 'session-changed') this.flash('ignored', '会话已切换，本条未提交', 1800)
            }
            break
          case 'enroll-progress':
            this.set({ enrollSamples: message.samples, detail: message.accepted === false ? '这段太短，请再说一句' : '' })
            break
          case 'enrolled':
            this.set({ enrolling: false, enrolled: true, templates: message.samples, phase: 'listening', detail: '' })
            break
          case 'enroll-cancelled':
            this.set({ enrolling: false, enrollSamples: 0, phase: 'listening', detail: '' })
            break
          case 'error': {
            if (message.stage === 'ownership') break
            const messageText = message.message || '未知错误'
            this.set({ detail: message.stage === 'enroll' ? messageText : this.snapshot.detail })
            if (!this.snapshot.enrolling) this.flash('error', messageText, 4000)
            break
          }
        }
      }
      captureFailed(error) {
        if (this.snapshot.paused) return
        const name = error?.name || ''
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          this.set({ phase: 'permission', detail: '需要允许 DSH 使用麦克风；授权一次后会常开' })
        } else if (name === 'NotFoundError' || name === 'NotReadableError') {
          this.set({ phase: 'error', detail: '麦克风暂不可用，正在等待设备恢复' })
          clearTimeout(this.captureRetryTimer)
          this.captureRetryTimer = setTimeout(() => { if (this.snapshot.enrolled && this.snapshot.role === 'owner') this.ensureCapture().catch(err => this.captureFailed(err)) }, 2000)
        } else {
          this.set({ phase: 'error', detail: `麦克风启动失败：${error?.message || name || error}` })
        }
      }
      async ensureCapture() {
        if (this.snapshot.role !== 'owner' || this.snapshot.paused) return
        if (this.capture) return
        if (this.starting) return this.starting
        this.starting = this.startCapture().finally(() => { this.starting = null })
        return this.starting
      }
      async startCapture() {
        if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('当前页面不支持采集麦克风'), { name: 'NotSupportedError' })
        let stream
        const loopback = label => /立体声混音|stereo\s*mix|what\s*u\s*hear|loopback|wave\s*out|vb-audio|cable\s*(input|output)|voicemeeter/i.test(label || '')
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
          })
          // A Windows "Stereo Mix"/loopback endpoint reports itself as a microphone.
          // It is system playback, not the operator: never accept it as the voice source.
          const initialLabel = stream.getAudioTracks()[0]?.label || ''
          if (loopback(initialLabel)) {
            stream.getTracks().forEach(track => track.stop())
            const devices = await navigator.mediaDevices.enumerateDevices()
            const physical = devices.find(device => device.kind === 'audioinput' && device.deviceId !== 'default'
              && !loopback(device.label) && /麦克风|microphone|mic\b|阵列|array| Intel|Realtek|USB/i.test(device.label || ''))
              || devices.find(device => device.kind === 'audioinput' && device.deviceId !== 'default' && !loopback(device.label))
            if (!physical) throw Object.assign(new Error('未找到实体麦克风；不能把系统播放的立体声混音当作操作者'), { name: 'NotFoundError' })
            stream = await navigator.mediaDevices.getUserMedia({
              audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true, deviceId: { exact: physical.deviceId } }, video: false,
            })
          }
        } catch (error) { if (this.snapshot.role === 'owner') this.captureFailed(error); throw error }
        if (this.closed || this.snapshot.role !== 'owner' || this.snapshot.paused) { stream.getTracks().forEach(track => track.stop()); return }
        let context
        let node
        let source
        let script = null
        try {
          context = new AudioContext({ sampleRate: 16000 })
          await context.resume().catch(() => {})
          source = context.createMediaStreamSource(stream)
          if (context.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
            const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
            try { await context.audioWorklet.addModule(url) } finally { URL.revokeObjectURL(url) }
            node = new AudioWorkletNode(context, CAPTURE_ID, {
              numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
            })
            node.port.onmessage = event => {
              if (this.ws?.readyState === 1 && event.data) this.ws.send(event.data)
            }
            source.connect(node); node.connect(context.destination)
          } else {
            script = context.createScriptProcessor(2048, 1, 1)
            let pending = []
            script.onaudioprocess = event => {
              if (this.ws?.readyState !== 1) { pending = []; return }
              const input = event.inputBuffer.getChannelData(0)
              for (let i = 0; i < input.length; i++) {
                pending.push(input[i])
                if (pending.length === 640) {
                  const pcm = new Int16Array(pending.length)
                  for (let j = 0; j < pcm.length; j++) pcm[j] = Math.max(-32768, Math.min(32767, Math.round(pending[j] * 32767)))
                  this.ws.send(pcm.buffer); pending = []
                }
              }
            }
            source.connect(script); script.connect(context.destination)
          }
          this.capture = { stream, context, node, source, script }
          for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => {
            if (this.capture?.stream !== stream) return
            this.stopCapture()
            this.set({ phase: 'error', detail: '麦克风中断，正在自动恢复' })
            setTimeout(() => { if (!this.closed && this.snapshot.enrolled) this.ensureCapture().catch(error => this.captureFailed(error)) }, 1000)
          })
          clearInterval(this.resumeTimer)
          this.resumeTimer = setInterval(() => {
            if (this.capture?.context?.state === 'suspended') this.capture.context.resume().catch(() => {})
          }, 1500)
          if (this.snapshot.role === 'owner' && !this.snapshot.enrolling && !this.snapshot.paused) this.set({ phase: 'listening', detail: this.ws?.readyState === 1 ? '' : '正在连接本机语音服务' })
        } catch (error) {
          try { source?.disconnect() } catch {}
          try { node?.disconnect() } catch {}
          try { script?.disconnect() } catch {}
          try { stream.getTracks().forEach(track => track.stop()) } catch {}
          try { await context?.close() } catch {}
          throw error
        }
      }
      stopCapture() {
        clearInterval(this.resumeTimer)
        const capture = this.capture
        this.capture = null
        if (!capture) return
        try { capture.node?.port?.close() } catch {}
        try { capture.source?.disconnect() } catch {}
        try { capture.node?.disconnect() } catch {}
        try { capture.script?.disconnect() } catch {}
        try { capture.stream?.getTracks().forEach(track => track.stop()) } catch {}
        try { capture.context?.close() } catch {}
      }
      async beginEnrollment() {
        if (this.snapshot.enrolling || this.snapshot.role !== 'owner' || this.snapshot.paused) return
        this.set({ enrolling: true, enrollSamples: 0, phase: 'enrolling', detail: '正在准备麦克风' })
        try {
          await this.ensureCapture()
          await this.waitOpen()
          this.send({ type: 'enroll-start' })
          this.set({ phase: 'enrolling', detail: '请说第一句，句间停顿一下' })
        } catch (error) {
          this.set({ enrolling: false, detail: String(error?.message ?? error) })
          if (!this.snapshot.enrolled) this.set({ phase: 'needs-enroll' })
        }
      }
      finishEnrollment() { this.send({ type: 'enroll-commit' }) }
      cancelEnrollment() {
        this.send({ type: 'enroll-cancel' })
        this.set({ enrolling: false, enrollSamples: 0, phase: 'listening', detail: '' })
      }
      requestPermission() {
        if (this.snapshot.paused) return
        this.ensureCapture().then(() => { if (!this.snapshot.paused) this.set({ phase: 'listening', detail: '' }) }).catch(error => this.captureFailed(error))
      }
      claimOwnership() { this.send({ type: 'claim-owner' }) }
      toggleListening() {
        if (this.snapshot.role !== 'owner') return
        if (this.snapshot.paused) {
          this.preferencePaused = false
          try { localStorage.setItem(PAUSED_KEY, '0') } catch {}
          this.set({ paused: false, phase: 'starting', detail: '正在恢复常听' })
          this.send({ type: 'resume' })
        } else {
          this.preferencePaused = true
          try { localStorage.setItem(PAUSED_KEY, '1') } catch {}
          this.stopCapture()
          this.set({ paused: true, phase: 'paused', enrolling: false, enrollSamples: 0, detail: '' })
          this.send({ type: 'pause' })
        }
      }
      forgetEnrollment() {
        if (this.snapshot.role !== 'owner') return
        if (!window.confirm('删除此浏览器对应的本机声纹登记？删除后需要重新说三句才能继续使用。')) return
        this.send({ type: 'delete-enrollment' })
        this.stopCapture()
        this.set({ enrolled: false, enrolling: false, templates: 0, enrollSamples: 0, phase: 'needs-enroll', detail: '' })
      }
      dispose() {
        this.closed = true
        clearTimeout(this.reconnectTimer); clearTimeout(this.captureRetryTimer); clearTimeout(this.flashTimer); clearInterval(this.resumeTimer)
        this.stopCapture()
        try { this.ws?.close() } catch {}
        this.ws = null
      }
    }

    const labels = {
      starting: '免提语音 · 正在启动',
      disconnected: '免提语音 · 重连中',
      standby: '免提语音 · 另一个窗口正在监听',
      'needs-enroll': '登记声纹后常开',
      permission: '允许麦克风',
      listening: '免提语音 · 常听中',
      paused: '免提语音 · 常听已关闭',
      hearing: '正在听你说…',
      transcribing: '正在转写并接管…',
      sent: '已提交，仅此一条',
      ignored: '已忽略',
      error: '语音暂不可用',
      enrolling: '声纹登记中',
    }
    const dotColor = { listening: '#3fb88a', hearing: '#62d6c4', transcribing: '#e0a84b', sent: '#62a8ff', standby: '#62a8ff', paused: '#d7a653', error: '#e06c75', ignored: '#78848f' }

    function VoiceControl({ sessionId }) {
      const [snapshot, setSnapshot] = useState(() => controller.getSnapshot())
      useEffect(() => controller.subscribe(setSnapshot), [])
      useEffect(() => { controller.attach(sessionId); return () => controller.detach(sessionId) }, [sessionId])
      const s = snapshot
      const color = dotColor[s.phase] || '#78848f'
      const base = {
        display: 'inline-flex', alignItems: 'center', gap: '6px', minHeight: '28px', padding: '2px 8px',
        borderRadius: '8px', border: '1px solid color-mix(in srgb, currentColor 16%, transparent)',
        background: 'transparent', color: 'inherit', fontSize: '12px', lineHeight: 1.35,
      }
      const button = { border: 0, borderRadius: '5px', padding: '3px 7px', cursor: 'pointer', color: 'inherit',
        background: 'color-mix(in srgb, currentColor 10%, transparent)', font: 'inherit' }
      const children = []
      const canToggle = !s.enrolling && s.role === 'owner' && s.worker && (s.enrolled || s.paused)
      if (canToggle) {
        const handset = h('svg', { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
          h('path', {
            d: 'M5 4h3l1.5 4-2 1.5a12 12 0 0 0 7 7l1.5-2 4 1.5v3a2 2 0 0 1-2.2 2C10 21 3 14 3 6.2A2 2 0 0 1 5 4Z',
            stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          }))
        children.push(h('button', {
          key: 'toggle', type: 'button', 'aria-label': s.paused ? '打开常听' : '关闭常听',
          'aria-pressed': !s.paused, title: s.paused ? '点击听筒重新打开常听' : '点击听筒关闭常听并释放麦克风',
          onClick: () => controller.toggleListening(),
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '24px', height: '24px',
            padding: 0, border: 0, borderRadius: '6px', cursor: 'pointer', flex: '0 0 auto', color,
            background: s.paused ? 'transparent' : 'color-mix(in srgb, currentColor 12%, transparent)', opacity: s.paused ? 0.8 : 1,
          },
        }, handset))
      } else {
        children.push(h('span', { key: 'dot', 'aria-hidden': true, style: {
          width: '7px', height: '7px', borderRadius: '50%', background: color, flex: '0 0 auto',
          boxShadow: s.phase === 'hearing' ? `0 0 0 4px ${color}33` : 'none',
        } }))
      }
      if (s.enrolling) {
        children.push(h('span', { key: 'enroll', style: { display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('span', null, `登记声纹 ${s.enrollSamples}/3 · 请说：「${PHRASES[Math.min(s.enrollSamples, PHRASES.length - 1)]}」`),
          h('button', { type: 'button', style: { ...button, opacity: s.enrollSamples < 2 ? 0.5 : 1 }, disabled: s.enrollSamples < 2, onClick: () => controller.finishEnrollment() }, '完成登记'),
          h('button', { type: 'button', style: button, onClick: () => controller.cancelEnrollment() }, '取消'),
        ))
      } else {
        children.push(h('span', { key: 'label', title: s.detail || undefined }, labels[s.phase] || labels.error))
        if (s.phase === 'standby') children.push(h('button', { key: 'claim', type: 'button', style: button, title: '把麦克风监听切换到当前窗口，原窗口保留为备用', onClick: () => controller.claimOwnership() }, '在此窗口接管'))
        if (s.phase === 'needs-enroll') children.push(h('button', { key: 'enroll', type: 'button', style: button, onClick: () => controller.beginEnrollment() }, '开始一次性登记'))
        if (s.phase === 'permission') children.push(h('button', { key: 'allow', type: 'button', style: button, onClick: () => controller.requestPermission() }, '允许'))
        if (s.lastText && (s.phase === 'sent' || s.phase === 'listening' || s.phase === 'hearing')) {
          children.push(h('span', { key: 'last', title: s.lastText, style: { maxWidth: '180px', opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `已提交：${s.lastText}`))
        }
        if (s.detail && s.phase !== 'listening') children.push(h('span', { key: 'detail', title: s.detail, style: { opacity: 0.72 } }, `· ${s.detail}`))
        if (s.enrolled && s.worker && s.role === 'owner' && !s.paused) children.push(h('button', { key: 'reset', type: 'button', title: '删除当前声纹登记并重新登记', style: { ...button, opacity: 0.55, fontSize: '11px', padding: '1px 4px' }, onClick: () => controller.forgetEnrollment() }, '重登记'))
      }
      return h('div', { 'data-dsh-handsfree-voice': s.phase, 'aria-live': 'polite', style: base }, children)
    }

    let controller = null
    return {
      inject: ['slots'],
      apply(ctx) {
        controller = new VoiceController()
        // composer.dock is a list: registering here never shadows DSH's single
        // conversation.input.activity occupant (the official microphone button).
        const dispose = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'dsh-handsfree-voice', order: 10,
        }, VoiceControl))
        ctx.effect(() => () => { try { dispose?.() } catch {} controller.dispose() })
      },
    }
  },
})
