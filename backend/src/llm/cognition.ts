/**
 * 统一认知引擎：所有"让大脑思考一次"的入口（合并器批量 / 即时应对插队 / 手动）汇到这里。
 * - 输入：本轮触发事件集 {{events}}（批量=批内事件，即时=事件+指令事件，手动=指令事件）；
 *   前几轮快照经 {{events_history}} 注入；自我记忆经 {{memory}} 注入
 * - 输出：模型经 send_reply 发言，或调用 stay_silent 行使沉默权
 * - 全程留痕（运行日志）：两端 prompt、回复、工具调用、决策、耗时
 * - 优先级串行队列：即时应对（SC 等）插队，其余按入队顺序执行
 */
import type { StandardEvent } from '../modules/events'
import type { TraceRecorder } from '../core/trace'
import type { EventsHistoryStore } from '../core/events-history'
import type { LLMGateway } from './gateway'
import type { LLMSession, SessionResult } from './session'
import type { ChatMessage } from './types'
import type { VariableContext } from '../core/variables'
import { expandTemplate, eventVariables, formatNowCustom } from '../core/variables'
import type { VariableSettings } from '../config'

export type CognitionSource = 'batcher' | 'instant' | 'manual' | 'playground' | 'rule'

export interface CognitionRequest {
  source: CognitionSource
  /** 人类可读的触发原因（运行日志与广播展示） */
  reason: string
  /** 本轮事件集（合并器批 / 即时规则的事件+指令事件 / 手动的指令事件） */
  events: StandardEvent[]
  /** 0 最高（即时规则插队）；默认 1 */
  priority?: number
}

export interface CognitionResult extends SessionResult {
  decision: 'replied' | 'silent' | 'error'
  silentReason: string
  error: string
  outputs: Array<{ method: string; text: string }>
  durationMs: number
}

export interface BackendState {
  jukebox: { playing: string; queue: string; running: boolean }
  live2d: { model: string; connected: boolean }
}

export interface CognitionDeps {
  session: LLMSession
  gateway: LLMGateway
  trace: TraceRecorder
  getSystemPrompt: () => string
  getRoomId: () => string
  /** 辅助提示词（assist_prompt）：非空时作为第二条 system 消息拼接在 systemPrompt 之后 */
  getAssistPrompt?: () => string
  /** 用户提示词模板（user_prompt）：空 = DEFAULT_USER_TEMPLATE */
  getUserPrompt?: () => string
  /** 轮次事件史（{{events_history}} 数据源；每轮触发完成后由本引擎写入快照） */
  eventsHistory?: EventsHistoryStore
  /** {{events_history}} 展示轮数（llm.variables.eventsHistory.rounds；缺省 5） */
  getEventsHistoryRounds?: () => number
  /** 单轮发送事件上限（保最新，防超大批撑爆上下文；缺省 30） */
  getMaxEvents?: () => number
  /** 自我记忆文本（系统提示词 {{memory}} 变量的数据源；用户不引用则不注入） */
  getMemory?: () => string
  /** {{state.xxx}} 后端状态变量（点歌机 / Live2D） */
  getBackendState?: () => BackendState
  /** 变量设置（{{now}} 格式等） */
  getVariableSettings?: () => VariableSettings
  /** 发言产出回调（service 记录短期记忆） */
  onOutputs?: (outputs: Array<{ method: string; text: string }>) => void
}

/** user 消息内置默认模板（user_prompt 为空时使用；{{events}} 为主通道） */
export const DEFAULT_USER_TEMPLATE = '=== 直播间实时状况（最新在最下） ===\n{{events}}'

interface QueueEntry {
  req: CognitionRequest
  resolve: (result: CognitionResult) => void
  reject: (err: Error) => void
}

export class CognitionEngine {
  private queue: QueueEntry[] = []
  private draining = false
  /** 观测计数 */
  counts = { queued: 0, replied: 0, silent: 0, error: 0 }

  constructor(private readonly deps: CognitionDeps) {}

  /** 入队并等待结果（全局串行；priority 小者先执行） */
  request(req: CognitionRequest): Promise<CognitionResult> {
    this.counts.queued++
    return new Promise<CognitionResult>((resolve, reject) => {
      const entry: QueueEntry = { req, resolve, reject }
      const priority = req.priority ?? 1
      // 稳定插入：找到第一个比自己优先级低的入口插到它前面（同优先级保持 FIFO）
      const idx = this.queue.findIndex((e) => (e.req.priority ?? 1) > priority)
      if (idx === -1) this.queue.push(entry)
      else this.queue.splice(idx, 0, entry)
      void this.drain()
    })
  }

  queueDepth(): number {
    return this.queue.length
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length) {
        const entry = this.queue.shift()!
        try {
          const result = await this.execute(entry.req)
          entry.resolve(result)
        } catch (err) {
          entry.reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    } finally {
      this.draining = false
    }
  }

  /** 构建完整 user 消息（prompt.preview 与真实调用共用，保证所见即所得） */
  buildUserMessage(ctx: VariableContext = { events: [], roomId: this.deps.getRoomId() }): string {
    const template = this.deps.getUserPrompt?.() || DEFAULT_USER_TEMPLATE
    return expandTemplate(template, ctx)
  }

  private async execute(req: CognitionRequest): Promise<CognitionResult> {
    const start = Date.now()
    let systemPrompt = ''
    let userPrompt = ''
    try {
      // 事件集截断：保最新，防超大批撑爆上下文（{{events}}/{{eventCount}} 一致）
      const maxEvents = Math.max(1, this.deps.getMaxEvents?.() ?? 30)
      const events = req.events.length > maxEvents ? req.events.slice(-maxEvents) : req.events

      // 变量注入：{{events}}（本轮事件集）、{{events_history}}（前几轮快照）、{{memory}}（自我记忆）、
      // {{now}}（按设置格式化）、最近事件的 {{user.*}}/{{gift.*}}/{{sc.*}} 等、{{state.xxx}}（后端状态）
      const last = events[events.length - 1]
      const extra: Record<string, unknown> = {
        memory: this.deps.getMemory?.() ?? '',
        ...(last ? eventVariables(last) : {}),
      }
      const historyStore = this.deps.eventsHistory
      if (historyStore) {
        const rounds = Math.max(0, Math.min(50, Number(this.deps.getEventsHistoryRounds?.() ?? 5) || 0))
        extra.events_history = historyStore.format(rounds)
      }
      const state = this.deps.getBackendState?.()
      if (state) extra.state = state
      const ctx: VariableContext = {
        events,
        roomId: this.deps.getRoomId(),
        extra,
        nowText: formatNowCustom(this.deps.getVariableSettings?.().now ?? { detail: 'datetime', timezone: 'local', offsetHours: 0, template: '' }),
      }
      systemPrompt = expandTemplate(this.deps.getSystemPrompt(), ctx)
      const assistRaw = (this.deps.getAssistPrompt?.() ?? '').trim()
      const assistPrompt = assistRaw ? expandTemplate(assistRaw, ctx) : ''
      userPrompt = this.buildUserMessage(ctx)
      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt },
        ...(assistPrompt ? [{ role: 'system' as const, content: assistPrompt }] : []),
        { role: 'user', content: userPrompt },
      ]
      // 轮次事件史：发送即存档本轮快照，供下一轮 {{events_history}}（错误轮也算一轮触发）
      this.deps.eventsHistory?.push(events)

      const result = await this.deps.session.chat(messages, true)

      const silentCall = result.toolCalls.find((c) => c.name === 'stay_silent')
      const outputs = collectOutputs(result.toolCalls)
      const durationMs = Date.now() - start
      let decision: CognitionResult['decision']
      let silentReason = ''
      if (silentCall) {
        decision = 'silent'
        silentReason = String((silentCall.args as { reason?: unknown } | undefined)?.reason ?? '')
      } else if (outputs.length) {
        decision = 'replied'
      } else {
        // 模型既没发言也没显式沉默：按沉默处理（理由入日志，便于排查提示词问题）
        decision = 'silent'
        silentReason = '模型未调用任何输出工具'
      }
      this.counts[decision]++
      if (decision === 'replied') this.deps.onOutputs?.(outputs)
      this.deps.trace.record({
        ts: start,
        source: req.source,
        reason: req.reason,
        decision,
        eventsCount: events.length,
        // 记录实际发送的完整 instructions（system + assist 经网关拼接），与模型所见一致
        systemPrompt: assistPrompt ? `${systemPrompt}\n\n${assistPrompt}` : systemPrompt,
        userPrompt,
        model: this.deps.gateway.getActiveModelLabel(),
        response: result.content,
        toolCalls: result.toolCalls,
        outputs,
        silentReason,
        error: '',
        durationMs,
      })
      return { ...result, decision, silentReason, error: '', outputs, durationMs }
    } catch (err) {
      const durationMs = Date.now() - start
      const error = err instanceof Error ? err.message : String(err)
      this.counts.error++
      this.deps.trace.record({
        ts: start,
        source: req.source,
        reason: req.reason,
        decision: 'error',
        eventsCount: req.events.length,
        systemPrompt,
        userPrompt,
        model: this.deps.gateway.getActiveModelLabel(),
        response: '',
        toolCalls: [],
        outputs: [],
        silentReason: '',
        error,
        durationMs,
      })
      return {
        content: '', rounds: 0, toolCalls: [], finishReason: 'error',
        decision: 'error', silentReason: '', error, outputs: [], durationMs,
      }
    }
  }
}

/** 从工具调用中提取实际发言内容（send_reply 的 segments） */
export function collectOutputs(toolCalls: Array<{ name: string; ok: boolean; args?: Record<string, unknown> }>): Array<{ method: string; text: string }> {
  const out: Array<{ method: string; text: string }> = []
  for (const call of toolCalls) {
    if (call.name !== 'send_reply' || call.ok === false) continue
    const segments = (call.args as { segments?: unknown } | undefined)?.segments
    if (!Array.isArray(segments)) continue
    for (const seg of segments) {
      if (!seg || typeof seg !== 'object') continue
      const rec = seg as Record<string, unknown>
      const text = String(rec.text ?? '').trim()
      if (!text) continue
      out.push({ method: rec.method === 'display' || rec.method === 'tts' ? String(rec.method) : 'danmaku', text })
    }
  }
  return out
}
