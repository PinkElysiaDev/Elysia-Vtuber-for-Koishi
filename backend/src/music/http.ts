export interface HttpResponse {
  status: number
  url: string
  text: string
  location: string
  headers: Record<string, string>
  /** 原始 Set-Cookie 列表（登录态提取用） */
  setCookie: string[]
  json<T = any>(): T
}

export async function httpRequest(url: string, options: {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
  redirect?: 'follow' | 'manual'
} = {}): Promise<HttpResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000)
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: options.redirect ?? 'follow',
    } as RequestInit)
    const text = await res.text()
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
    const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie
    const setCookie = typeof getSetCookie === 'function'
      ? getSetCookie.call(res.headers)
      : (headers['set-cookie'] ? [headers['set-cookie']] : [])
    return {
      status: res.status,
      url: res.url,
      text,
      location: headers.location ?? '',
      headers,
      setCookie,
      json<T = any>() {
        try { return JSON.parse(text) as T } catch {
          console.warn(`[http] invalid JSON from ${url} (${text.slice(0, 120)})`)
          return {} as T
        }
      },
    }
  } finally {
    clearTimeout(timer)
  }
}

export function httpGet(url: string, headers?: Record<string, string>, timeoutMs?: number): Promise<HttpResponse> {
  return httpRequest(url, { headers, timeoutMs })
}

export interface HttpRawResponse {
  status: number
  url: string
  headers: Record<string, string>
  contentType: string
  /** 响应体的原始字节（TTS 二进制音频 / 需自行解码的 JSON 均用它） */
  buffer: Buffer
  /** 把响应体按 UTF-8 取前 max 字符（错误提示用；二进制内容无意义） */
  textSnippet(max?: number): string
}

/** 与 httpRequest 同构，但走 arrayBuffer 保留二进制（httpRequest 的 res.text() 会破坏音频字节） */
export async function httpRequestRaw(url: string, options: {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
} = {}): Promise<HttpRawResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000)
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
      redirect: 'follow',
    } as RequestInit)
    const buffer = Buffer.from(await res.arrayBuffer())
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => { headers[key.toLowerCase()] = value })
    return {
      status: res.status,
      url: res.url,
      headers,
      contentType: headers['content-type'] ?? '',
      buffer,
      textSnippet(max = 160) {
        return buffer.toString('utf-8', 0, Math.min(buffer.length, max * 3)).replace(/\s+/g, ' ').slice(0, max)
      },
    }
  } finally {
    clearTimeout(timer)
  }
}

export function firstNonEmpty(...values: Array<string | undefined | null>): string {
  for (const value of values) {
    const text = String(value ?? '').trim()
    if (text) return text
  }
  return ''
}

export function decodeHtml(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}
