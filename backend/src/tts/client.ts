/**
 * 兼容出口：合成/分句/错误类型已迁移到 channel.ts（渠道模板体系），引擎与既有引用经此处转发。
 */
export {
  TtsError,
  splitSpeech,
  synthesizeViaChannel as synthesize,
  renderTtsRequest,
  decodeTtsResponse,
} from './channel'
export type { TtsChannelProfile, TtsResponseSpec, TtsResult, RenderedTtsRequest } from './channel'
