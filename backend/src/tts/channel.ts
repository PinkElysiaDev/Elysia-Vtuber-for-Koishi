/**
 * TTS 渠道核心：一条渠道 = 一份自描述的 HTTP 请求模板档案（与 request-kit Layer-1 同思路）。
 * URL / 请求头 / 请求体写 {{变量}} 占位；响应如何取出音频（二进制或 JSON 路径 + 编码）也是档案的一部分。
 * 任何「一问一答」的 HTTP TTS / 音色克隆渠道都能接，无需为每家写代码——预设只是预填好的模板数据。
 */
import { randomUUID } from 'crypto'
import { httpRequestRaw } from '../music/http'

export interface TtsResponseSpec {
  /** binary = 整个响应体即音频；json = 从 JSON 点路径取音频字段 */
  kind: 'binary' | 'json'
  /** 音频扩展名（mp3 / wav / ogg ...），临时文件与播放器据此命名 */
  format: string
  /** kind=json 时的点路径，如 'data' / 'output.audio.data' */
  audioPath?: string
  /** JSON 音频字段编码；dataUrl 自动剥 data:audio/...;base64, 前缀 */
  encoding?: 'base64' | 'hex' | 'dataUrl'
  /** 可选：音频时长（毫秒）取值路径 */
  durationPath?: string
  /** 可选：成功判定路径（如 'code' / 'base_resp.status_code'） */
  successPath?: string
  /** successPath 的期望值（如 3000 / 0）；缺省 = HTTP 2xx 且音频非空即成功 */
  successValue?: number | string
  /** 可选：失败时错误消息取值路径 */
  errorPath?: string
}

export interface TtsChannelProfile {
  label?: string
  enabled: boolean
  /** 来源预设 id（信息性，便于 UI 展示徽标） */
  preset?: string
  /** 支持任意 {{变量}}；URL 中可用 {{name:url}} 修饰符做 urlencode */
  urlTemplate: string
  method: 'GET' | 'POST'
  /** 值支持 {{var}} 原样替换（如 Authorization: 'Bearer {{apiKey}}'） */
  headers: Record<string, string>
  /** 合法 JSON 文本，占位写成 "{{name}}" 字符串形式，渲染时按变量原始类型还原 */
  bodyTemplate: string
  /** {{voice}} 变量值：音色 ID / speaker / reference_id */
  voice: string
  speed: number
  volume: number
  pitch: number
  /** 自定义变量（{{apiKey}} {{model}} {{appId}} {{refAudioPath}} ...），与内置变量合并 */
  customVars: Record<string, string>
  response: TtsResponseSpec
  /** 分句打包上限（字符），默认 200 */
  maxTextLength?: number
  timeoutMs?: number
}

export interface TtsResult {
  audio: Buffer
  /** 毫秒；尽力而为，0 = 未知（引擎按字数估算） */
  duration: number
  format: string
}

export class TtsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TtsError'
  }
}

export interface RenderedTtsRequest {
  url: string
  method: 'GET' | 'POST'
  headers: Record<string, string>
  body?: string
}

/** 渠道档案里 {{name}} / {{name:url}} 占位的匹配 */
const VAR_TOKEN = /\{\{\s*([A-Za-z0-9_]+)(?::url)?\s*\}\}/g
const VAR_TOKEN_EXACT = /^\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/

/** 内置变量 + 自定义变量合并（每次调用生成新 reqid） */
function buildVars(profile: TtsChannelProfile, text: string): Record<string, string | number> {
  return {
    text,
    voice: profile.voice,
    speed: profile.speed || 1,
    volume: profile.volume || 1,
    pitch: profile.pitch || 1,
    reqid: randomUUID(),
    format: (profile.response?.format || 'mp3').toLowerCase(),
    ...profile.customVars,
  }
}

function rawReplace(template: string, vars: Record<string, string | number>, urlEncode: boolean): string {
  return template.replace(VAR_TOKEN, (origin, name: string) => {
    if (!(name in vars)) throw new TtsError(`TTS 渠道变量未填写：{{${name}}}`)
    const value = String(vars[name])
    return urlEncode ? encodeURIComponent(value) : value
  })
}

/** 请求体渲染：JSON.parse 后深度走查，整值占位按变量原始类型还原（数字保真），插值做子串替换 */
function renderBodyNode(node: unknown, vars: Record<string, string | number>): unknown {
  if (typeof node === 'string') {
    const exact = VAR_TOKEN_EXACT.exec(node)
    if (exact) {
      const name = exact[1]
      if (!(name in vars)) throw new TtsError(`TTS 渠道变量未填写：{{${name}}}`)
      return vars[name]
    }
    return node.replace(VAR_TOKEN, (origin, name: string) => {
      if (!(name in vars)) throw new TtsError(`TTS 渠道变量未填写：{{${name}}}`)
      return String(vars[name])
    })
  }
  if (Array.isArray(node)) return node.map((item) => renderBodyNode(item, vars))
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = { ...(node as Record<string, unknown>) }
    for (const key of Object.keys(out)) out[key] = renderBodyNode(out[key], vars)
    return out
  }
  return node
}

/** 按档案渲染一次合成请求（纯函数，可单测） */
export function renderTtsRequest(profile: TtsChannelProfile, text: string): RenderedTtsRequest {
  if (!profile.urlTemplate?.trim()) throw new TtsError('TTS 渠道未配置 URL 模板')
  const vars = buildVars(profile, text)
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(profile.headers ?? {})) {
    headers[rawReplace(key, vars, false)] = rawReplace(value, vars, false)
  }
  let body: string | undefined
  if (profile.method !== 'GET' && profile.bodyTemplate?.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(profile.bodyTemplate)
    } catch {
      throw new TtsError('TTS 渠道请求体模板不是合法 JSON')
    }
    body = JSON.stringify(renderBodyNode(parsed, vars))
  }
  // URL 中 {{name:url}} 修饰符做 urlencode，普通 {{name}} 原样替换（baseURL 等含 :// 不能转义）
  const url = profile.urlTemplate.replace(/\{\{\s*([A-Za-z0-9_]+):url\s*\}\}/g, (origin, name: string) => {
    if (!(name in vars)) throw new TtsError(`TTS 渠道变量未填写：{{${name}:url}}`)
    return encodeURIComponent(String(vars[name]))
  }).replace(VAR_TOKEN, (origin, name: string) => {
    if (!(name in vars)) throw new TtsError(`TTS 渠道变量未填写：{{${name}}}`)
    return String(vars[name])
  })
  return { url, method: profile.method, headers, body }
}

function getPath(data: unknown, dotted?: string): unknown {
  if (!dotted) return undefined
  let cur: unknown = data
  for (const seg of dotted.split('.')) {
    if (cur && typeof cur === 'object' && seg in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[seg]
    } else {
      return undefined
    }
  }
  return cur
}

/** 响应解码（纯函数，可单测）：binary 整体即音频；json 按 successPath 校验后从 audioPath 解码 */
export function decodeTtsResponse(spec: TtsResponseSpec, raw: Buffer, contentType: string): TtsResult {
  const format = (spec.format || 'mp3').toLowerCase()
  if (spec.kind === 'binary') {
    if (!raw.length) throw new TtsError('TTS 返回空音频')
    const ct = (contentType || '').toLowerCase()
    if (ct && !ct.startsWith('audio/') && !ct.includes('octet-stream') && !ct.includes('binary') && !ct.startsWith('text/plain')) {
      // 常见陷阱：把渠道的 JSON 错误响应当音频写盘播放
      throw new TtsError(`TTS 响应不是音频（${ct}）：${raw.toString('utf-8', 0, Math.min(raw.length, 480)).replace(/\s+/g, ' ').slice(0, 160)}`)
    }
    return { audio: raw, duration: 0, format }
  }
  let data: unknown
  try {
    data = JSON.parse(raw.toString('utf-8'))
  } catch {
    throw new TtsError(`TTS 响应不是 JSON：${raw.toString('utf-8', 0, Math.min(raw.length, 480)).replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  if (spec.successPath !== undefined) {
    const ok = getPath(data, spec.successPath)
    if (ok !== spec.successValue) {
      const message = spec.errorPath ? String(getPath(data, spec.errorPath) ?? '') : ''
      throw new TtsError(`TTS 渠道报错：${message || JSON.stringify(data).slice(0, 160)}`)
    }
  }
  const audioRaw = getPath(data, spec.audioPath ?? '')
  if (audioRaw === undefined || audioRaw === null || String(audioRaw) === '') {
    throw new TtsError(`TTS 返回空音频（${spec.audioPath || '(未配置 audioPath)'}）`)
  }
  let encoded = String(audioRaw)
  if (spec.encoding === 'dataUrl' || encoded.startsWith('data:')) {
    encoded = encoded.slice(encoded.indexOf(',') + 1)
  }
  const audio = spec.encoding === 'hex' ? Buffer.from(encoded, 'hex') : Buffer.from(encoded, 'base64')
  if (!audio.length) throw new TtsError('TTS 音频解码结果为空')
  const duration = Number(getPath(data, spec.durationPath ?? '')) || 0
  return { audio, duration, format }
}

/** 用渠道档案合成一段文本（假定已分句；空文本抛错） */
export async function synthesizeViaChannel(text: string, profile: TtsChannelProfile): Promise<TtsResult> {
  const clipped = text.trim()
  if (!clipped) throw new TtsError('文本为空')
  const request = renderTtsRequest(profile, clipped)
  const res = await httpRequestRaw(request.url, {
    method: request.method,
    headers: {
      ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...request.headers,
    },
    body: request.body,
    timeoutMs: profile.timeoutMs || 30000,
  })
  if (res.status < 200 || res.status >= 300) {
    throw new TtsError(`TTS 渠道 HTTP ${res.status}：${res.textSnippet()}`)
  }
  return decodeTtsResponse(profile.response, res.buffer, res.contentType)
}

/** 按句末标点切分并按 max_length 打包（多渠道共用；不同渠道单次合成上限不同） */
export function splitSpeech(text: string, maxLength = 200): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return []
  const segments: string[] = []
  let current = ''
  for (let i = 0; i < cleaned.length;) {
    const next = cleaned.slice(i).search(/[。！？.!?\n]/)
    const end = next < 0 ? cleaned.length : i + next + 1
    const sentence = cleaned.slice(i, end).trim()
    i = end
    if (!sentence) continue
    if (current && current.length + sentence.length > maxLength) {
      segments.push(current)
      current = ''
    }
    current = current ? `${current}${sentence}` : sentence
  }
  if (current) segments.push(current)
  return segments
}
