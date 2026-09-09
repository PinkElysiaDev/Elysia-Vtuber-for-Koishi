/**
 * 轮次事件史：环形缓冲"前几轮触发时各轮的 events 快照"（{{events_history}} 数据源）。
 * 每次认知触发完成后存一轮；下一轮触发时展开为「第 N 轮（HH:mm）」分块文本注入变量上下文，
 * 模型据此理解前情（此前各轮直播间输入过什么），与 {{memory}}（我输出过什么）正交。
 */

import type { StandardEvent } from '../modules/events'
import { formatEvent } from './variables'

interface RoundSnapshot {
  ts: number
  events: StandardEvent[]
}

export class EventsHistoryStore {
  private rounds: RoundSnapshot[] = []

  constructor(private readonly maxRounds = 20) {}

  /** 存一轮触发快照（空事件轮不记，如手动唤醒未带任何输入） */
  push(events: StandardEvent[]): void {
    if (!events?.length) return
    this.rounds.push({ ts: Date.now(), events })
    if (this.rounds.length > this.maxRounds) {
      this.rounds.splice(0, this.rounds.length - this.maxRounds)
    }
  }

  recent(n = this.maxRounds): RoundSnapshot[] {
    if (n <= 0) return []
    return this.rounds.slice(-n)
  }

  count(): number {
    return this.rounds.length
  }

  /**
   * 渲染为 {{events_history}} 文本：旧→新排列（最新在最下，与事件清单惯例一致）。
   * 无记录返回空字符串（提示词中该段自然留白）。
   */
  format(n = 5): string {
    const rounds = this.recent(n)
    if (!rounds.length) return ''
    const total = this.rounds.length
    return rounds
      .map((round, idx) => {
        const seq = total - rounds.length + idx + 1
        const lines = round.events.map(formatEvent).join('\n')
        return `── 第 ${seq} 轮触发（${clock(round.ts)}，${round.events.length} 条）──\n${lines}`
      })
      .join('\n\n')
  }
}

function clock(ts: number): string {
  const d = new Date(ts)
  const pad = (v: number) => String(v).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
