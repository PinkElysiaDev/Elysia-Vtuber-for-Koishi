/**
 * E2E：TTS 渠道化（请求模板档案 + 注册表 + 迁移 + AI 建议链路）
 * 运行：npx ts-node tests/e2e-tts.ts
 * 隔离：服务实例用 data/test-instance（19298/19299 + 空闲 IPC），绝不触碰生产实例与真实执行器。
 */
import * as http from 'http'
import * as fs from 'fs'
import * as path from 'path'
import { WebSocket } from 'ws'
import { VtuberService } from '../src/index'
import { loadConfig } from '../src/config'
import { renderTtsRequest, decodeTtsResponse, splitSpeech } from '../src/tts/channel'
import { presetProfile, TTS_PRESETS } from '../src/tts/presets'
import { TtsEngine } from '../src/tts/engine'
import type { CppClient } from '../src/cpp/client'

let passed = 0
function ok(cond: unknown, msg: string): void {
  if (cond) {
    passed++
    console.log('  ✓', msg)
  } else {
    console.error('--- FAIL ---', msg)
    process.exit(1)
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ================= 1. 请求渲染（纯函数） =================
function testRender(): void {
  console.log('[1] 请求渲染纯函数')
  const profile = presetProfile('volcengine')!
  profile.customVars.appId = 'app123'
  profile.customVars.token = 'tok456'
  profile.voice = 'zh_female_qingxin'
  profile.speed = 1.5
  const req = renderTtsRequest(profile, '你好呀')
  ok(req.url === 'https://openspeech.bytedance.com/api/v1/tts', 'URL 模板渲染（baseURL 原样替换不被转义）')
  ok(req.headers.Authorization === 'Bearer;tok456', '火山特殊头 Bearer;token 渲染')
  const body = JSON.parse(req.body!)
  ok(body.app.appid === 'app123' && body.app.token === 'tok456' && body.app.cluster === 'volcano_tts', '火山 app 段渲染')
  ok(body.audio.voice_type === 'zh_female_qingxin' && body.audio.speed_ratio === 1.5, '音色/语速渲染（数字类型保真）')
  ok(body.request.text === '你好呀' && body.request.operation === 'query', '请求段渲染')
  const req2 = renderTtsRequest(profile, '你好呀')
  ok(JSON.parse(req.body!).request.reqid !== JSON.parse(req2.body!).request.reqid, 'reqid 每次请求唯一')

  // gptsovits：GET + 查询串 urlencode + 无请求体
  const gs = presetProfile('gptsovits')!
  gs.customVars.refAudioPath = 'D:\\voices\\ref audio.wav'
  gs.customVars.promptText = '这是参考文本'
  const gsReq = renderTtsRequest(gs, '今天天气 好!')
  ok(gsReq.method === 'GET' && gsReq.body === undefined, 'GPT-SoVITS 为 GET 且无请求体')
  ok(gsReq.url.includes(encodeURIComponent('今天天气 好!')), '查询串文本 urlencode')
  ok(gsReq.url.includes(encodeURIComponent('D:\\voices\\ref audio.wav')), 'Windows 参考音频路径 urlencode（反斜杠/空格）')
  ok(gsReq.url.includes(encodeURIComponent('这是参考文本')), '参考文本 urlencode')

  // 缺变量：模板引用未知变量时给出明确错误
  const broken = { ...presetProfile('custom')!, urlTemplate: '{{baseURL}}/x', customVars: { token: 't' } }
  try {
    renderTtsRequest(broken, 't')
    ok(false, '缺变量应抛错')
  } catch (err) {
    ok(String((err as Error).message).includes('{{baseURL}}'), '缺变量错误信息指明变量名')
  }

  // 分句上限跟随渠道档案
  const parts = splitSpeech('第一句。第二句！第三句？', 6)
  ok(parts.length === 3, '分句按渠道 maxTextLength 拆分')
}

// ================= 2. 响应解码（纯函数） =================
function testDecode(): void {
  console.log('[2] 响应解码纯函数')
  const mp3 = Buffer.from('fake-mp3-bytes')
  const b64 = mp3.toString('base64')

  const volc = decodeTtsResponse(
    { kind: 'json', format: 'mp3', audioPath: 'data', encoding: 'base64', durationPath: 'addition.duration', successPath: 'code', successValue: 3000, errorPath: 'message' },
    Buffer.from(JSON.stringify({ code: 3000, data: b64, addition: { duration: 1234 }, message: 'success' })),
    'application/json',
  )
  ok(volc.audio.equals(mp3) && volc.duration === 1234 && volc.format === 'mp3', '火山形状：code 校验 + base64 + 时长路径')

  const mini = decodeTtsResponse(
    { kind: 'json', format: 'mp3', audioPath: 'data.audio', encoding: 'hex', successPath: 'base_resp.status_code', successValue: 0, errorPath: 'base_resp.status_msg' },
    Buffer.from(JSON.stringify({ base_resp: { status_code: 0, status_msg: 'ok' }, data: { audio: mp3.toString('hex') } })),
    'application/json',
  )
  ok(mini.audio.equals(mp3), 'MiniMax 形状：hex 解码 + 嵌套成功校验')

  const du = decodeTtsResponse(
    { kind: 'json', format: 'wav', audioPath: 'output.audio.data', encoding: 'dataUrl' },
    Buffer.from(JSON.stringify({ output: { audio: { data: `data:audio/wav;base64,${b64}` } } })),
    'application/json',
  )
  ok(du.audio.equals(mp3) && du.format === 'wav', 'dataUrl 前缀剥离')

  ok(decodeTtsResponse({ kind: 'binary', format: 'mp3' }, mp3, 'audio/mpeg').audio.equals(mp3), 'binary 整包即音频')
  ok(decodeTtsResponse({ kind: 'binary', format: 'wav' }, mp3, '').audio.equals(mp3), 'binary 无 content-type 也接受')

  // 失败路径：successPath 不匹配 → errorPath 消息
  try {
    decodeTtsResponse(
      { kind: 'json', format: 'mp3', audioPath: 'data', successPath: 'code', successValue: 3000, errorPath: 'message' },
      Buffer.from(JSON.stringify({ code: 3001, message: '配额不足' })),
      'application/json',
    )
    ok(false, 'success 校验失败应抛错')
  } catch (err) {
    ok(String((err as Error).message).includes('配额不足'), '渠道错误消息透出')
  }

  // binary 守卫：JSON 错误体 + application/json 不能被当音频
  try {
    decodeTtsResponse({ kind: 'binary', format: 'mp3' }, Buffer.from(JSON.stringify({ error: 'invalid key' })), 'application/json')
    ok(false, 'binary 守卫应抛错')
  } catch (err) {
    ok(String((err as Error).message).includes('invalid key'), 'binary 收到 JSON 错误体时报出内容片段')
  }
}

// ================= 3. 配置迁移 =================
function testMigration(): void {
  console.log('[3] 旧版扁平 TTS 配置迁移')
  const dir = path.join(__dirname, '..', 'data', 'test-migration')
  fs.mkdirSync(dir, { recursive: true })
  const write = (name: string, tts: unknown) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, JSON.stringify({ tts }), 'utf-8')
    return file
  }
  const a = loadConfig(write('volc.json', {
    provider: 'volcengine', baseURL: 'https://openspeech.bytedance.com', appId: 'app9',
    token: 'tok9', cluster: 'volcano_tts', voiceType: 'zh_female_cute', speed: 1.2, volume: 0.9, pitch: 1,
    voiceId: '', tempFileTtlMinutes: 15,
  }))
  const chA = a.tts.channels['默认音色']
  ok(Boolean(chA) && a.tts.activeChannel === '默认音色', 'volcengine 旧配置 → 默认音色渠道并自动启用')
  ok(chA.preset === 'volcengine' && chA.customVars.appId === 'app9' && chA.customVars.token === 'tok9', 'appId/token 迁入 customVars')
  ok(chA.voice === 'zh_female_cute' && chA.speed === 1.2 && a.tts.tempFileTtlMinutes === 15, 'voiceType/语速/TTL 迁移')
  const reqA = renderTtsRequest(chA, '迁移检查')
  ok(reqA.headers.Authorization === 'Bearer;tok9', '迁移后的档案可渲染（与旧 client 行为一致）')

  const b = loadConfig(write('clone.json', {
    provider: 'clone', baseURL: 'http://127.0.0.1:7777/tts', token: 'secret', voiceId: 'clone-voice-1',
    speed: 1, volume: 1, pitch: 1, tempFileTtlMinutes: 30,
  }))
  const chB = b.tts.channels['默认音色']
  ok(chB.preset === 'custom' && chB.customVars.baseURL === 'http://127.0.0.1:7777/tts', 'clone 旧配置 → custom 预设渠道')
  ok(chB.voice === 'clone-voice-1' && chB.customVars.token === 'secret', 'voiceId/token 迁移')
  ok(!('provider' in b.tts) && !('voiceType' in b.tts), '旧字段清除')
  fs.rmSync(dir, { recursive: true, force: true })
}

// ================= 4. 引擎（fake cpp + mock 渠道） =================
interface Captured { headers: Record<string, string>; body: any; query: URLSearchParams }

function startMockTts(): Promise<{ server: http.Server; port: number; captured: Captured[] }> {
  const captured: Captured[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x')
      captured.push({ headers: req.headers as Record<string, string>, body: raw ? JSON.parse(raw) : null, query: url.searchParams })
      const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x01, 0x02, 0x03])
      const sendJson = (obj: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      const sendAudio = (buf: Buffer, type = 'audio/mpeg') => {
        res.writeHead(200, { 'content-type': type })
        res.end(buf)
      }
      if (url.pathname === '/json-tts') {
        const lastBody = captured[captured.length - 1].body
        const spokenText = String(lastBody?.request?.text ?? lastBody?.text ?? lastBody?.input ?? '')
        if (spokenText.includes('FAIL')) {
          sendJson({ code: 3001, message: '配额不足', data: '' })
          return
        }
        sendJson({ code: 3000, message: 'success', data: mp3.toString('base64'), addition: { duration: 300 } })
        return
      }
      if (url.pathname === '/binary-tts') { sendAudio(mp3); return }
      if (url.pathname === '/wav-tts') { sendAudio(mp3, 'audio/wav'); return }
      if (url.pathname === '/json-err') { sendJson({ error: 'bad key' }); return }
      res.writeHead(404)
      res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port, captured }))
  })
}

async function testEngine(port: number): Promise<void> {
  console.log('[4] 引擎队列（fake cpp）')
  const plays: Array<{ method: string; args: Record<string, unknown> }> = []
  let endedCb: ((params: unknown) => void) | null = null
  const errors: Array<Record<string, unknown>> = []
  const queuedEvents: Array<Record<string, unknown>> = []
  const fakeCpp = {
    onEvent: (_method: string, cb: (params: unknown) => void) => { endedCb = cb; return () => { endedCb = null } },
    safeRequest: async (method: string, args: Record<string, unknown>) => {
      plays.push({ method, args })
      if (method === 'player.play') setTimeout(() => endedCb?.({ channel: 'tts' }), 30)
      return { ok: true }
    },
    isConnected: () => true,
  } as unknown as CppClient
  const profile = presetProfile('volcengine')!
  profile.customVars.baseURL = `http://127.0.0.1:${port}`
  profile.urlTemplate = '{{baseURL}}/json-tts'
  profile.customVars.appId = 'a'
  profile.customVars.token = 't'
  profile.maxTextLength = 4 // 短句也强制分句，驱动队列串行路径
  const engine = new TtsEngine({
    getTts: () => ({ channels: {}, activeChannel: '默认音色', tempFileTtlMinutes: 30 }),
    getActiveChannel: () => ({ name: '默认音色', profile }),
    getAudio: () => ({ outputDevice: '', ttsVolume: 66 }),
    cpp: fakeCpp,
    broadcast: (method, params) => {
      if (method === 'tts.error') errors.push(params as Record<string, unknown>)
      if (method === 'tts.queued') queuedEvents.push(params as Record<string, unknown>)
    },
  })
  const r = engine.speak('第一句。第二句！')
  ok(r.queued >= 1, 'speak 排队成功（pump 同步消费首项）')
  ok(queuedEvents[0]?.count === 2, '两句入队（广播 count 为权威值）')
  await sleep(400)
  ok(plays.filter((p) => p.method === 'player.play').length === 2, '两句依次播放（player.ended 驱动）')
  const play = plays.find((p) => p.method === 'player.play')!
  ok(String(play.args.url).includes('.mp3'), '临时文件扩展名随渠道格式（mp3）')
  ok(play.args.volume === 66 && play.args.channel === 'tts', '播放参数（音量/通道）透传')

  // wav 渠道扩展名
  const wavProfile = presetProfile('gptsovits')!
  wavProfile.customVars.baseURL = `http://127.0.0.1:${port}`
  wavProfile.urlTemplate = '{{baseURL}}/wav-tts?text={{text:url}}&speaker={{voice:url}}&stream=false'
  plays.length = 0
  const engine2 = new TtsEngine({
    getTts: () => ({ channels: {}, activeChannel: 'w', tempFileTtlMinutes: 30 }),
    getActiveChannel: () => ({ name: 'w', profile: wavProfile }),
    getAudio: () => ({ outputDevice: '', ttsVolume: 50 }),
    cpp: fakeCpp,
    broadcast: () => {},
  })
  engine2.speak('一句')
  await sleep(300)
  ok(String(plays[0]?.args.url ?? '').includes('.wav'), 'wav 渠道临时文件为 .wav')

  // 未配置渠道：静默失败 + tts.error 广播
  const engine3 = new TtsEngine({
    getTts: () => ({ channels: {}, activeChannel: '', tempFileTtlMinutes: 30 }),
    getActiveChannel: () => null,
    getAudio: () => ({ outputDevice: '', ttsVolume: 50 }),
    cpp: fakeCpp,
    broadcast: (method, params) => { if (method === 'tts.error') errors.push(params as Record<string, unknown>) },
  })
  const r3 = engine3.speak('没人读我')
  ok(r3.queued === 0 && errors.some((e) => String(e.message).includes('未配置')), '未配置渠道：不入队并广播 tts.error')

  // 渠道业务失败：错误消息透出到 tts.error
  errors.length = 0
  engine.speak('FAIL')
  await sleep(300)
  ok(errors.some((e) => String(e.message).includes('配额不足')), '渠道报错消息经 tts.error 透出')
  engine.stop(); engine2.stop(); engine3.stop()
}

// ================= 5. 服务级（RPC 注册表 + 试听 + AI 建议） =================
function connectWs(port: number): Promise<{ call: (method: string, params?: unknown) => Promise<any>; close: () => void }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    let nextId = 1
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    ws.on('open', () => {
      resolve({
        call: (method, params = {}) => new Promise((res2, rej2) => {
          const id = nextId++
          pending.set(id, { resolve: res2, reject: rej2 })
          ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }))
        }),
        close: () => ws.close(),
      })
    })
    ws.on('message', (d) => {
      const msg = JSON.parse(String(d))
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id)!
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error.message))
        else entry.resolve(msg.result)
      }
    })
    ws.on('error', reject)
  })
}

function startMockLlm(): Promise<{ server: http.Server; port: number }> {
  const suggestion = {
    urlTemplate: '{{baseURL}}/v1/tts',
    method: 'POST',
    headers: { Authorization: 'Bearer {{apiKey}}' },
    bodyTemplate: '{"text":"{{text}}","voice":"{{voice}}","format":"{{format}}"}',
    voice: 'narrator',
    response: { kind: 'json', format: 'mp3', audioPath: 'data.audio', encoding: 'base64' },
    customVars: { baseURL: 'https://api.example.com', apiKey: '', model: 'tts-1' },
    notes: 'Bearer 认证，Key 在控制台获取',
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 's1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: '```json\n' + JSON.stringify(suggestion, null, 2) + '\n```' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port }))
  })
}

async function testService(): Promise<void> {
  console.log('[5] 服务级：渠道注册表 RPC + 试听 + AI 建议')
  const configPath = path.join(__dirname, '..', 'data', 'test-instance', 'config.json')
  // 独立端口 + 空闲 IPC：生产实例常驻 19274/19275，测试必须避开并不得触碰真实执行器
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify({
      roomId: '2233',
      server: { host: '127.0.0.1', httpPort: 19298, wsPort: 19299 },
      live2dCpp: { ipcPort: 19290, autoStart: false, reconnectMs: 60000 },
      audioCpp: { ipcPort: 19291, autoStart: false, reconnectMs: 60000 },
    }), 'utf-8')
  }
  process.env.VTUBER_CONFIG = configPath
  const svc = new VtuberService()
  await svc.start()
  const port = (svc.config as any).server?.wsPort ?? 19299
  const rpc = await connectWs(port)
  const mock = await startMockTts()
  const llm = await startMockLlm()
  const base = `http://127.0.0.1:${mock.port}`

  try {
    // 预设库
    const presets = (await rpc.call('tts.presets.list', {})).presets
    ok(presets.length >= 9, `预设库 ${presets.length} 条`)
    ok(presets.every((p: any) => p.profile && p.profile.response && p.varDocs), '预设带完整档案与变量文档')
    ok(presets.some((p: any) => p.id === 'volcengine') && presets.some((p: any) => p.id === 'gptsovits'), '火山/GPT-SoVITS 预设在列')

    // 注册表 RPC：清理上一轮持久化残留（注册表非空会跳过首渠道自动激活），保证路径可测
    const pre = await rpc.call('tts.channels.list', {})
    for (const c of pre.channels ?? []) await rpc.call('tts.channels.remove', { name: c.name })
    await rpc.call('tts.channels.activate', { name: '' })
    const openaiProfile = {
      ...presetProfile('openai')!,
      urlTemplate: `${base}/binary-tts`,
      customVars: { ...presetProfile('openai')!.customVars, apiKey: 'sk-tts-test', baseURL: base, model: 'mock-tts' },
      voice: 'alloy', speed: 1.25,
    }
    await rpc.call('tts.channels.upsert', { name: '测试-openai', profile: openaiProfile })
    let list = await rpc.call('tts.channels.list', {})
    ok(list.channels.some((c: any) => c.name === '测试-openai'), 'upsert 后渠道入表')
    ok(list.activeChannel === '测试-openai', '空注册表首渠道自动激活')

    // 试听（不播放）：binary + 认证头 + body 渲染断言
    mock.captured.length = 0
    const t1 = await rpc.call('tts.channels.test', { name: '测试-openai', text: '你好世界' })
    ok(t1.ok && t1.format === 'mp3' && t1.bytes > 0, `binary 试听成功（${t1.bytes}B）`)
    const cap1 = mock.captured[0]
    ok(cap1.headers.authorization === 'Bearer sk-tts-test', '试听请求带 Bearer 头')
    ok(cap1.body.model === 'mock-tts' && cap1.body.input === '你好世界' && cap1.body.voice === 'alloy', 'body 模板渲染（model/input/voice）')
    ok(cap1.body.speed === 1.25 && typeof cap1.body.speed === 'number', 'speed 数字类型保真（非字符串）')

    // json+base64 渠道（火山形状）
    const volcProfile = {
      ...presetProfile('volcengine')!,
      urlTemplate: `${base}/json-tts`,
      customVars: { ...presetProfile('volcengine')!.customVars, appId: 'a', token: 't', baseURL: base },
    }
    await rpc.call('tts.channels.upsert', { name: '测试-火山', profile: volcProfile })
    const t2 = await rpc.call('tts.channels.test', { name: '测试-火山', text: '检查 JSON 链路' })
    ok(t2.ok && t2.duration === 300, 'json+base64 试听成功（时长字段解析）')
    try {
      await rpc.call('tts.channels.test', { name: '测试-火山', text: 'FAIL' })
      ok(false, '失败试听应抛错')
    } catch (e) {
      ok(String((e as Error).message).includes('配额不足'), '渠道错误消息经 RPC 错误透出')
    }

    // binary 守卫：JSON 错误体不能被当音频
    const badProfile = { ...presetProfile('openai')!, urlTemplate: `${base}/json-err`, customVars: { apiKey: 'x', baseURL: base, model: 'm' } }
    await rpc.call('tts.channels.upsert', { name: '测试-坏渠道', profile: badProfile })
    try {
      await rpc.call('tts.channels.test', { name: '测试-坏渠道', text: 'x' })
      ok(false, 'JSON 错误体应被 binary 守卫拦下')
    } catch (e) {
      ok(String((e as Error).message).includes('bad key'), 'binary 守卫报出响应内容片段')
    }

    // 校验：非法 bodyTemplate 拒绝
    try {
      await rpc.call('tts.channels.upsert', { name: '坏档案', profile: { ...openaiProfile, bodyTemplate: '{not json' } })
      ok(false, '非法 bodyTemplate 应被 upsert 拒绝')
    } catch (e) {
      ok(String((e as Error).message).includes('JSON'), 'upsert 校验错误信息明确')
    }

    // 激活/删除/停用
    await rpc.call('tts.channels.activate', { name: '测试-火山' })
    list = await rpc.call('tts.channels.list', {})
    ok(list.activeChannel === '测试-火山', '激活切换生效')
    await rpc.call('tts.channels.remove', { name: '测试-坏渠道' })
    list = await rpc.call('tts.channels.list', {})
    ok(!list.channels.some((c: any) => c.name === '测试-坏渠道'), '删除渠道')
    await rpc.call('tts.channels.activate', { name: '' })
    list = await rpc.call('tts.channels.list', {})
    ok(list.activeChannel === '', '空激活 = 停用语音输出')
    const noChannel = await rpc.call('tts.speak', { text: '没人读' }).catch((e: Error) => e)
    ok(noChannel instanceof Error && String(noChannel.message).includes('渠道'), '无激活渠道时 tts.speak 报错引导')

    // AI 建议：mock LLM 返回目标 JSON → 生成档案（不落盘）
    await rpc.call('config.updatePaths', {
      entries: [
        { path: 'llm.provider', value: 'openai' },
        { path: 'llm.baseURL', value: `http://127.0.0.1:${llm.port}/v1` },
        { path: 'llm.apiKey', value: 'sk-suggest' },
        { path: 'llm.model', value: 'mock-model' },
      ],
    })
    const sug = await rpc.call('tts.channel.suggest', { mode: 'text', text: 'POST https://api.example.com/v1/tts 文档…' })
    ok(sug.ok && sug.profile.urlTemplate === '{{baseURL}}/v1/tts', 'AI 建议生成 URL 模板')
    ok(sug.profile.headers.Authorization === 'Bearer {{apiKey}}' && sug.profile.customVars.apiKey === '', '密钥以 {{apiKey}} 占位、不臆造')
    ok(JSON.parse(sug.profile.bodyTemplate).text === '{{text}}', '建议的 bodyTemplate 可直接渲染')
    list = await rpc.call('tts.channels.list', {})
    ok(!list.channels.some((c: any) => c.name.includes('example')), '建议未落盘（仅返回前端）')

    console.log('--- PASS ---')
    rpc.close()
    await svc.stop()
    mock.server.close()
    llm.server.close()
    setTimeout(() => process.exit(0), 300).unref()
  } catch (e) {
    console.error('--- FAIL ---', e)
    try { await svc.stop() } catch { /* 忽略 */ }
    mock.server.close()
    llm.server.close()
    process.exit(1)
  }
}

async function main(): Promise<void> {
  ok(TTS_PRESETS.length >= 9, `预设库常量 ${TTS_PRESETS.length} 条`)
  testRender()
  testDecode()
  testMigration()
  const mock = await startMockTts()
  await testEngine(mock.port)
  mock.server.close()
  await testService()
}

void main()
