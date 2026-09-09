/**
 * TTS RPC：语音队列控制 + 渠道注册表（增删改/激活/预设/试听）+ AI 解析文档生成渠道模板。
 * 与 LLM 多模型注册表（modules/llm-models.ts）、MCP 接入（modules/mcp.ts）同一套思路。
 */
import type { RpcHandler } from '../core/rpc'
import type { TTSConfig, BackendConfig } from '../config'
import { saveConfig } from '../config'
import type { TtsEngine } from '../tts/engine'
import type { CppClient } from '../cpp/client'
import type { Jukebox } from '../music/jukebox'
import type { TtsChannelProfile, TtsResponseSpec } from '../tts/channel'
import { TtsError, synthesizeViaChannel } from '../tts/channel'
import { TTS_PRESETS } from '../tts/presets'
import type { LLMGateway } from '../llm/gateway'
import { defineTarget, extractFromDocs, type SuggestionResult } from '@elysia-ai/request-kit'
import { fetchDocsText, type SuggestInput } from '../mcp/suggest'

/**
 * 生成约 0.7s 的双音阶提示音（A5→D6，指数衰减包络）。
 * SourceReader 不支持 data: URI，走 player.play 的 bytes 参数：
 * C++ 侧写入自己的临时文件并在该通道下次播放/停止时自动删除，Node 侧零文件管理。
 */
function buildTestChime(): number[] {
  const sampleRate = 22050
  const durationSec = 0.7
  const samples = Math.floor(sampleRate * durationSec)
  const data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate
    const freq = t < 0.25 ? 880 : 1174.66
    const envelope = Math.exp(-4 * t) * (1 - Math.exp(-80 * t))
    const value = Math.round(Math.sin(2 * Math.PI * freq * t) * 0.8 * envelope * 32767)
    data.writeInt16LE(value, i * 2)
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return [...Buffer.concat([header, data])]
}

function readStringRecord(input: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
    }
  }
  return out
}

function readNumberOr(value: unknown, fallback: number): number {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : fallback
}

/** 渠道档案清洗 + 校验（upsert 与 AI 建议共用）；不合法直接抛错 */
export function readChannelProfile(params: Record<string, unknown>): TtsChannelProfile {
  const urlTemplate = String(params.urlTemplate ?? '').trim()
  if (!urlTemplate) throw new TtsError('urlTemplate 不能为空')
  const method = String(params.method ?? 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST'
  let bodyTemplate = String(params.bodyTemplate ?? '').trim()
  if (bodyTemplate && method === 'POST') {
    try {
      JSON.parse(bodyTemplate)
    } catch {
      throw new TtsError('请求体模板不是合法 JSON（GET 渠道请留空）')
    }
  } else if (method === 'GET') {
    bodyTemplate = ''
  }
  const rawResponse = (params.response ?? {}) as Record<string, unknown>
  const kind = rawResponse.kind === 'json' ? 'json' : 'binary'
  const format = String(rawResponse.format ?? 'mp3').trim().toLowerCase() || 'mp3'
  const response: TtsResponseSpec = { kind, format }
  if (kind === 'json') {
    const audioPath = String(rawResponse.audioPath ?? '').trim()
    if (!audioPath) throw new TtsError('json 响应必须配置 audioPath（音频字段点路径）')
    response.audioPath = audioPath
    const encoding = String(rawResponse.encoding ?? 'base64')
    if (encoding === 'hex' || encoding === 'dataUrl' || encoding === 'base64') response.encoding = encoding
    const durationPath = String(rawResponse.durationPath ?? '').trim()
    if (durationPath) response.durationPath = durationPath
    const successPath = String(rawResponse.successPath ?? '').trim()
    if (successPath) {
      response.successPath = successPath
      const successValue = rawResponse.successValue
      response.successValue = typeof successValue === 'number' ? successValue : String(successValue ?? '')
    }
    const errorPath = String(rawResponse.errorPath ?? '').trim()
    if (errorPath) response.errorPath = errorPath
  }
  const speed = readNumberOr(params.speed, 1)
  const volume = readNumberOr(params.volume, 1)
  const pitch = readNumberOr(params.pitch, 1)
  return {
    label: String(params.label ?? '').trim() || undefined,
    enabled: params.enabled !== false,
    preset: String(params.preset ?? '').trim() || undefined,
    urlTemplate,
    method,
    headers: readStringRecord(params.headers),
    bodyTemplate,
    voice: String(params.voice ?? ''),
    speed,
    volume,
    pitch,
    customVars: readStringRecord(params.customVars),
    response,
    maxTextLength: Math.max(20, Math.round(readNumberOr(params.maxTextLength, 200))),
    timeoutMs: Math.max(3000, Math.round(readNumberOr(params.timeoutMs, 30000))),
  }
}

/** AI 解析文档的提取目标：从厂商 API 文档生成 TTS 请求模板档案（结果仅作建议，不落盘） */
export const TTS_CHANNEL_DOCS_TARGET = defineTarget({
  name: 'tts-http-channel',
  description: 'HTTP TTS 渠道请求模板（一问一答：发文本、收音频）',
  fields: [
    {
      key: 'urlTemplate',
      type: 'string',
      required: true,
      description: '完整请求 URL，变量用 {{name}} 占位。查询参数里的文本类变量写 {{text:url}}（需 urlencode）；baseURL 等前缀变量不 urlencode。',
    },
    { key: 'method', type: 'string', description: 'GET 或 POST，默认 POST。' },
    {
      key: 'headers',
      type: 'object',
      description: '请求头对象。鉴权值用占位符写法（如 {"Authorization": "Bearer {{apiKey}}"}），绝不编造真实密钥；普通自定义头可用文档真实值。',
    },
    {
      key: 'bodyTemplate',
      type: 'string',
      description: 'POST 的 JSON 请求体模板字符串。占位写成 "{{name}}"（字符串形式，渲染时类型保真）；待合成文本固定用 {{text}}，语速/音量/音调用 {{speed}}/{{volume}}/{{pitch}}，随机请求 ID 用 {{reqid}}，音频格式用 {{format}}。GET 渠道留空。',
    },
    { key: 'voice', type: 'string', description: '默认音色 ID / speaker 名（文档给出默认值则填，否则留空字符串）。' },
    {
      key: 'response',
      type: 'object',
      description: '响应解码规则对象 {kind, format, audioPath?, encoding?, durationPath?, successPath?, successValue?, errorPath?}：kind="binary" 表示整个响应体即音频；kind="json" 表示从 audioPath 点路径取音频字段（encoding 为 base64/hex/dataUrl 之一）。',
    },
    {
      key: 'customVars',
      type: 'object',
      description: '模板中除内置变量（text/voice/speed/volume/pitch/reqid/format）外的变量及其默认值；密钥值一律留空字符串（如 {"baseURL": "https://api.example.com", "apiKey": ""}）。',
    },
    { key: 'notes', type: 'string', description: '一句话认证方式与注意事项（密钥在哪拿、特殊要求等）。' },
  ],
  variables: [
    { name: 'apiKey', description: '用户稍后自行填入的 API Key / Token' },
    { name: 'model', description: '模型名（文档给出则填默认值，否则用户填入）' },
  ],
})

export interface TtsModuleDeps {
  getConfig: () => BackendConfig
  configPath: string
  gateway: LLMGateway
}

export function buildTtsModule(
  engine: TtsEngine,
  cpp: CppClient,
  jukebox: Jukebox | undefined,
  channelDeps: TtsModuleDeps,
): Record<string, RpcHandler> {
  const ttsConfig = (): TTSConfig => channelDeps.getConfig().tts
  const persist = () => saveConfig(channelDeps.getConfig(), channelDeps.configPath)

  return {
    'tts.speak': async (params) => {
      const text = String((params as any)?.text ?? '')
      if (!text.trim()) throw new Error('tts.speak requires { text }')
      const result = engine.speak(text)
      if (!result.queued) throw new Error('当前未启用任何 TTS 渠道（在「TTS 渠道」面板新建并启用）')
      return { ok: true, message: '已加入语音队列', ...result }
    },
    'tts.stop': () => engine.stop(),
    'tts.status': () => engine.getState(),

    // ============ 渠道注册表 ============
    'tts.channels.list': () => {
      const tts = ttsConfig()
      return {
        channels: Object.entries(tts.channels ?? {}).map(([name, profile]) => ({ name, ...profile })),
        activeChannel: tts.activeChannel ?? '',
      }
    },
    'tts.channels.upsert': (params) => {
      const rec = (params as { name?: string } & Record<string, unknown>) ?? {}
      const name = String(rec.name ?? '').trim()
      if (!name) throw new Error('tts.channels.upsert requires { name }')
      const profileInput = (rec.profile ?? rec) as Record<string, unknown>
      const profile = readChannelProfile(profileInput)
      const tts = ttsConfig()
      const wasEmpty = Object.keys(tts.channels ?? {}).length === 0
      tts.channels = { ...(tts.channels ?? {}), [name]: profile }
      // 注册表从空到有且尚未启用任何渠道：自动启用，保证新装环境开箱即用
      if (wasEmpty && !(tts.activeChannel ?? '').trim()) {
        tts.activeChannel = name
      }
      persist()
      return { ok: true, name, activeChannel: tts.activeChannel }
    },
    'tts.channels.remove': (params) => {
      const name = String((params as { name?: string })?.name ?? '').trim()
      if (!name) throw new Error('tts.channels.remove requires { name }')
      const tts = ttsConfig()
      if (!tts.channels || !(name in tts.channels)) return { ok: false }
      const next = { ...tts.channels }
      delete next[name]
      tts.channels = next
      if (tts.activeChannel === name) tts.activeChannel = ''
      persist()
      return { ok: true }
    },
    'tts.channels.activate': (params) => {
      const name = String((params as { name?: string })?.name ?? '').trim()
      const tts = ttsConfig()
      if (name && !(name in (tts.channels ?? {}))) throw new Error(`渠道不存在：${name}`)
      tts.activeChannel = name
      persist()
      return { ok: true, activeChannel: name }
    },

    // ============ 预设库 ============
    'tts.presets.list': () => ({
      presets: TTS_PRESETS.map(({ id, label, description, docsHint, profile, varDocs }) => ({
        id,
        label,
        description,
        docsHint,
        profile: { enabled: true, ...profile },
        varDocs,
      })),
    }),

    // ============ 渠道试听/试算 ============
    'tts.channels.test': async (params) => {
      const rec = (params as { name?: string; text?: string; play?: boolean }) ?? {}
      const name = String(rec.name ?? ttsConfig().activeChannel ?? '').trim()
      const profile = name ? ttsConfig().channels?.[name] : undefined
      if (!profile) throw new Error(name ? `渠道不存在：${name}` : '当前未启用任何 TTS 渠道')
      const text = String(rec.text ?? '').trim() || '这是一段语音合成试听文本，今天也要加油哦。'
      if (rec.play) {
        const result = engine.speak(text, profile)
        return { ok: true, playing: true, ...result }
      }
      const result = await synthesizeViaChannel(text, profile)
      return { ok: true, duration: result.duration, format: result.format, bytes: result.audio.length }
    },

    // ============ AI 解析文档 → 渠道模板建议 ============
    'tts.channel.suggest': async (params) => {
      const input = (params as SuggestInput) ?? { mode: 'text' }
      let text: string | undefined
      let images: string[] | undefined
      if (input.mode === 'url') {
        const target = String(input.url ?? '').trim()
        if (!/^https?:\/\//i.test(target)) {
          return { ok: false, errors: ['url 需要是 http(s) 地址'] }
        }
        text = await fetchDocsText(target)
        if (!text) return { ok: false, errors: ['文档抓取结果为空'] }
      } else if (input.mode === 'text') {
        text = String(input.text ?? '')
        if (!text.trim()) return { ok: false, errors: ['text 不能为空'] }
      } else if (input.mode === 'images') {
        images = (input.images ?? []).map(String).filter((v) => v !== '')
        if (!images.length) return { ok: false, errors: ['images 不能为空'] }
      } else {
        return { ok: false, errors: ['mode 必须是 url / text / images'] }
      }
      const suggestion: SuggestionResult = await extractFromDocs({
        input: { text, images },
        target: TTS_CHANNEL_DOCS_TARGET,
        llm: (messages) => {
          const raw = messages.map((msg) => {
            const textParts: string[] = []
            const urls: string[] = []
            for (const part of msg.parts) {
              if (part.type === 'text') textParts.push(part.text)
              else if (part.type === 'image') urls.push(part.url)
            }
            return { role: msg.role, content: textParts.join('\n'), images: urls.length ? urls : undefined }
          })
          return channelDeps.gateway.chatRaw(raw, { temperature: 0 })
        },
      })
      // 建议清洗：能构成就给前端预填（弱字段回退默认），无效档案原样报错
      const value = (suggestion.value ?? {}) as Record<string, unknown>
      if (suggestion.ok && value.urlTemplate) {
        try {
          const profile = readChannelProfile({
            urlTemplate: value.urlTemplate,
            method: value.method,
            headers: value.headers,
            bodyTemplate: value.bodyTemplate,
            voice: value.voice,
            customVars: value.customVars,
            response: value.response,
          })
          return { ok: true, profile, notes: String(value.notes ?? ''), errors: suggestion.errors ?? [] }
        } catch (err) {
          return { ok: false, errors: [...(suggestion.errors ?? []), err instanceof Error ? err.message : String(err)] }
        }
      }
      return { ok: false, errors: suggestion.errors?.length ? suggestion.errors : ['未能从文档中提取出请求模板'] }
    },

    // ============ 音频设备（原样保留） ============
    'audio.devices': async () => {
      const result = await cpp.safeRequest('player.devices', {})
      return result.ok ? result : { ok: false, devices: [], error: result.error ?? 'C++ 执行器未连接' }
    },
    'audio.test': async (params) => {
      const rec = (params as any) ?? {}
      const channel = String(rec.channel || 'tts')
      const device = rec.device ? String(rec.device) : undefined
      const volume = Number(rec.volume ?? 80)

      if (!cpp.isConnected()) {
        return { ok: false, error: 'C++ 执行器未连接，无法播放测试音' }
      }

      // music 通道与点歌机同源：交给 jukebox 暂停式播放并在测试后断点续播原曲
      if (channel === 'music' && jukebox) {
        return jukebox.testChime({ device, volume, bytes: buildTestChime() })
          .catch(err => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      }

      return cpp.safeRequest('player.play', {
        channel,
        device,
        volume,
        bytes: buildTestChime(),
        title: `[Audio Test] ${channel.toUpperCase()}`,
      }).catch(err => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    },
  }
}
