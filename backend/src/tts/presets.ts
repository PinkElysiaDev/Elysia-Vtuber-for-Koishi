/**
 * TTS 渠道预设库：纯数据（每条 = 预填好的请求模板档案），不是代码分支。
 * 字段形状以各厂商公开文档为准；用户可在 WebUI 中改任何字段，或用「AI 解析文档」从厂商文档生成新渠道。
 */
import type { TtsChannelProfile } from './channel'

export interface TtsPresetVarDoc {
  label: string
  required?: boolean
  /** 密钥类变量在 UI 中以 password 输入框呈现 */
  password?: boolean
  placeholder?: string
}

export interface TtsPreset {
  id: string
  label: string
  description: string
  /** 去哪里拿密钥 / 音色 ID 的提示 */
  docsHint?: string
  /** 模板档案（voice / 密钥类 customVars 留空待填；enabled 由新建时置 true） */
  profile: Omit<TtsChannelProfile, 'enabled'>
  /** customVars 各变量的展示说明（UI 渲染成带标签输入框；未列出的落回通用 KV 行） */
  varDocs: Record<string, TtsPresetVarDoc>
}

function json(obj: unknown): string {
  return JSON.stringify(obj, null, 2)
}

export const TTS_PRESETS: TtsPreset[] = [
  {
    id: 'volcengine',
    label: '火山方舟 TTS',
    description: '字节 openspeech 一问一答接口；音色 ID 也可填「声音复刻」控制台克隆出的 S_ 开头音色',
    docsHint: '控制台 console.volcengine.com/speech → 语音技术 → 语音合成大模型；appid/token 在应用管理页',
    profile: {
      preset: 'volcengine',
      urlTemplate: '{{baseURL}}/api/v1/tts',
      method: 'POST',
      headers: { Authorization: 'Bearer;{{token}}' },
      bodyTemplate: json({
        app: { appid: '{{appId}}', token: '{{token}}', cluster: '{{cluster}}' },
        user: { uid: 'vtuber' },
        audio: {
          voice_type: '{{voice}}',
          encoding: '{{format}}',
          speed_ratio: '{{speed}}',
          volume_ratio: '{{volume}}',
          pitch_ratio: '{{pitch}}',
        },
        request: { reqid: '{{reqid}}', text: '{{text}}', text_type: 'plain', operation: 'query' },
      }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'https://openspeech.bytedance.com',
        appId: '',
        token: '',
        cluster: 'volcano_tts',
      },
      response: {
        kind: 'json',
        format: 'mp3',
        audioPath: 'data',
        encoding: 'base64',
        durationPath: 'addition.duration',
        successPath: 'code',
        successValue: 3000,
        errorPath: 'message',
      },
      maxTextLength: 200,
      timeoutMs: 30000,
    },
    varDocs: {
      baseURL: { label: '接口地址' },
      appId: { label: 'App ID', required: true },
      token: { label: '访问令牌 Token', required: true, password: true },
      cluster: { label: '集群', placeholder: 'volcano_tts' },
    },
  },
  {
    id: 'openai',
    label: 'OpenAI 兼容',
    description: 'POST {baseURL}/audio/speech：OpenAI 官方、硅基流动、Groq 及一切兼容网关；音色名视端点而定',
    docsHint: 'OpenAI：platform.openai.com/docs/api-reference/audio；硅基流动：siliconflow.cn 的 FunAudioLLM/CosyVoice 系列',
    profile: {
      preset: 'openai',
      urlTemplate: '{{baseURL}}/audio/speech',
      method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: json({
        model: '{{model}}',
        input: '{{text}}',
        voice: '{{voice}}',
        speed: '{{speed}}',
        response_format: '{{format}}',
      }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini-tts',
      },
      response: { kind: 'binary', format: 'mp3' },
      maxTextLength: 800,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '接口地址', placeholder: 'https://api.openai.com/v1' },
      apiKey: { label: 'API Key', required: true, password: true },
      model: { label: '模型', required: true, placeholder: 'gpt-4o-mini-tts / FunAudioLLM/CosyVoice2-0.5B' },
    },
  },
  {
    id: 'gptsovits',
    label: 'GPT-SoVITS（本地）',
    description: '本地推理 WebUI 的 api_v2 接口（GPT_SoVITS/api_v2.py），克隆音色 = 参考音频 + 参考文本',
    docsHint: '启动 api_v2.py 后默认 http://127.0.0.1:9880；refAudioPath 填参考音频绝对路径，promptText 填参考音频说的话',
    profile: {
      preset: 'gptsovits',
      urlTemplate: '{{baseURL}}/?text={{text:url}}&text_lang={{lang}}&ref_audio_path={{refAudioPath:url}}&prompt_text={{promptText:url}}&prompt_lang={{lang}}&text_split_method=cut0&speed_factor={{speed}}&streaming_mode=false',
      method: 'GET',
      headers: {},
      bodyTemplate: '',
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'http://127.0.0.1:9880',
        lang: 'zh',
        refAudioPath: '',
        promptText: '',
      },
      response: { kind: 'binary', format: 'wav' },
      maxTextLength: 200,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '服务地址', placeholder: 'http://127.0.0.1:9880' },
      lang: { label: '文本语言', placeholder: 'zh' },
      refAudioPath: { label: '参考音频路径', required: true, placeholder: 'D:\\models\\ref.wav' },
      promptText: { label: '参考音频文本', required: true, placeholder: '参考音频里说的话' },
    },
  },
  {
    id: 'fish',
    label: 'Fish Audio',
    description: '在线音色克隆 + TTS；音色字段填 reference_id（控制台「我的音色」或模型音色 ID）',
    docsHint: 'docs.fish.audio；API Key 在 fish.audio 控制台 → API Keys',
    profile: {
      preset: 'fish',
      urlTemplate: '{{baseURL}}/v1/tts',
      method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: json({
        text: '{{text}}',
        reference_id: '{{voice}}',
        format: '{{format}}',
        normalize: true,
        latency: 'normal',
      }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: { baseURL: 'https://api.fish.audio', apiKey: '' },
      response: { kind: 'binary', format: 'mp3' },
      maxTextLength: 500,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '接口地址', placeholder: 'https://api.fish.audio' },
      apiKey: { label: 'API Key', required: true, password: true },
    },
  },
  {
    id: 'minimax',
    label: 'MiniMax 语音大模型',
    description: 'speech 系列在线合成；voice_id 填控制台音色列表或「声音复刻」克隆出的音色 ID',
    docsHint: 'platform.minimaxi.com → 语音合成 / 声音复刻；GroupId 在控制台「账户管理」页',
    profile: {
      preset: 'minimax',
      urlTemplate: '{{baseURL}}/v1/t2a_v2?GroupId={{groupId}}',
      method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: json({
        model: '{{model}}',
        text: '{{text}}',
        stream: false,
        voice_setting: { voice_id: '{{voice}}', speed: '{{speed}}', vol: '{{volume}}' },
        audio_setting: { sample_rate: 32000, bitrate: 128000, format: '{{format}}', channel: 1 },
      }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'https://api.minimaxi.chat',
        apiKey: '',
        groupId: '',
        model: 'speech-02-hd',
      },
      response: {
        kind: 'json',
        format: 'mp3',
        audioPath: 'data.audio',
        encoding: 'hex',
        successPath: 'base_resp.status_code',
        successValue: 0,
        errorPath: 'base_resp.status_msg',
      },
      maxTextLength: 500,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '接口地址', placeholder: 'https://api.minimaxi.chat' },
      apiKey: { label: 'API Key', required: true, password: true },
      groupId: { label: 'GroupId', required: true },
      model: { label: '模型', placeholder: 'speech-02-hd' },
    },
  },
  {
    id: 'cosyvoice',
    label: 'CosyVoice（本地）',
    description: '本地 CosyVoice runtime/api.py；speaker 填模型内置说话人（如中文女）或复刻的说话人名',
    docsHint: 'FunAudioLLM/CosVoice 仓库 runtime/api.py，默认端口以启动日志为准',
    profile: {
      preset: 'cosyvoice',
      urlTemplate: '{{baseURL}}/tts?text={{text:url}}&speaker={{voice:url}}&stream=false',
      method: 'GET',
      headers: {},
      bodyTemplate: '',
      voice: '中文女',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: { baseURL: 'http://127.0.0.1:50000' },
      response: { kind: 'binary', format: 'wav' },
      maxTextLength: 200,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '服务地址', placeholder: 'http://127.0.0.1:50000' },
    },
  },
  {
    id: 'qwen-tts',
    label: '阿里百炼 Qwen-TTS（OpenAI 兼容模式）',
    description: '百炼兼容模式端点 + qwen-tts / cosyvoice 系列模型；音色如 Cherry / Ethan（以模型音色列表为准）',
    docsHint: 'help.aliyun.com/zh/model-studio → 通义语音生成；与 OpenAI 兼容预设同构，仅端点与模型不同',
    profile: {
      preset: 'qwen-tts',
      urlTemplate: '{{baseURL}}/audio/speech',
      method: 'POST',
      headers: { Authorization: 'Bearer {{apiKey}}' },
      bodyTemplate: json({
        model: '{{model}}',
        input: '{{text}}',
        voice: '{{voice}}',
        response_format: '{{format}}',
      }),
      voice: 'Cherry',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKey: '',
        model: 'qwen-tts',
      },
      response: { kind: 'binary', format: 'mp3' },
      maxTextLength: 500,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '接口地址', placeholder: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      apiKey: { label: '百炼 API Key', required: true, password: true },
      model: { label: '模型', required: true, placeholder: 'qwen-tts' },
    },
  },
  {
    id: 'elevenlabs',
    label: 'ElevenLabs',
    description: '国际厂商；音色字段填 voice_id（含 Instant Voice Cloning 克隆音色）',
    docsHint: 'elevenlabs.io/docs/api-reference；xi-api-key 在 Profile → API Keys',
    profile: {
      preset: 'elevenlabs',
      urlTemplate: '{{baseURL}}/text-to-speech/{{voice}}',
      method: 'POST',
      headers: { 'xi-api-key': '{{apiKey}}' },
      bodyTemplate: json({ text: '{{text}}', model_id: '{{model}}' }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: {
        baseURL: 'https://api.elevenlabs.io/v1',
        apiKey: '',
        model: 'eleven_multilingual_v2',
      },
      response: { kind: 'binary', format: 'mp3' },
      maxTextLength: 800,
      timeoutMs: 60000,
    },
    varDocs: {
      baseURL: { label: '接口地址', placeholder: 'https://api.elevenlabs.io/v1' },
      apiKey: { label: 'xi-api-key', required: true, password: true },
      model: { label: '模型', placeholder: 'eleven_multilingual_v2' },
    },
  },
  {
    id: 'custom',
    label: '自定义 HTTP 渠道',
    description: '任意「发文本收音频」的自建/第三方端点（沿用旧版音色克隆契约）；也可粘贴文档用 AI 解析生成',
    profile: {
      preset: 'custom',
      urlTemplate: '{{baseURL}}',
      method: 'POST',
      headers: { Authorization: 'Bearer {{token}}' },
      bodyTemplate: json({
        text: '{{text}}',
        voice_id: '{{voice}}',
        speed: '{{speed}}',
        volume: '{{volume}}',
        pitch: '{{pitch}}',
      }),
      voice: '',
      speed: 1,
      volume: 1,
      pitch: 1,
      customVars: { baseURL: '', token: '' },
      response: { kind: 'json', format: 'mp3', audioPath: 'audio', encoding: 'base64', durationPath: 'duration' },
      maxTextLength: 200,
      timeoutMs: 30000,
    },
    varDocs: {
      baseURL: { label: '接口地址', required: true },
      token: { label: 'Bearer Token（可选）', password: true },
    },
  },
]

export function findTtsPreset(id: string): TtsPreset | undefined {
  return TTS_PRESETS.find((preset) => preset.id === id)
}

/** 供配置迁移与 UI 新建使用：深拷贝预设档案并按需置为启用 */
export function presetProfile(id: string): TtsChannelProfile | undefined {
  const preset = findTtsPreset(id)
  if (!preset) return undefined
  return { enabled: true, ...JSON.parse(JSON.stringify(preset.profile)) as Omit<TtsChannelProfile, 'enabled'> }
}
