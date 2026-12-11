import { redactSecrets } from './guard'

export type ToolCall = { id: string; name: string; arguments: string }

export type ChatMessageParam =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export type ChatToolDef = {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export type ChatResult = {
  content: string | null
  toolCalls: ToolCall[]
  inputTokens: number
  outputTokens: number
}

export class AiProviderError extends Error {
  constructor(public status: number | null, message: string) {
    super(message)
    this.name = 'AiProviderError'
  }
}

/**
 * Klien OpenAI-compatible minimal (POST {baseUrl}/chat/completions).
 * Sengaja tanpa SDK: kebutuhan cuma chat + function calling, dan semua yang
 * dikirim ke provider terlihat eksplisit di sini (mudah diaudit).
 */
export async function chatCompletion(opts: {
  baseUrl: string
  apiKey: string
  model: string
  messages: ChatMessageParam[]
  tools?: ChatToolDef[]
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
}): Promise<ChatResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 45_000)
  try {
    let res: Response
    try {
      res = await fetch(`${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body: JSON.stringify({
          model: opts.model,
          messages: opts.messages,
          ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools, tool_choice: 'auto' } : {}),
          max_tokens: opts.maxTokens ?? 900,
          temperature: opts.temperature ?? 0.3,
        }),
      })
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw new AiProviderError(null, 'Provider AI tidak merespons (timeout)')
      throw new AiProviderError(null, 'Tidak bisa terhubung ke provider AI')
    }

    const text = await res.text()
    if (!res.ok) {
      // Pesan error provider bisa memuat key — selalu redaksi dan potong.
      throw new AiProviderError(res.status, redactSecrets(`Provider AI merespons ${res.status}: ${text.slice(0, 200)}`))
    }

    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      throw new AiProviderError(res.status, 'Respons provider AI bukan JSON')
    }

    const message = json?.choices?.[0]?.message
    const toolCalls: ToolCall[] = Array.isArray(message?.tool_calls)
      ? message.tool_calls
          .filter((tc: any) => tc?.function?.name)
          .slice(0, 6)
          .map((tc: any, i: number) => ({
            id: tc.id || `call_${i}`,
            name: String(tc.function.name),
            // Beberapa provider mengirim object; OpenAI mengirim string.
            arguments: typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {}),
          }))
      : []

    return {
      content: typeof message?.content === 'string' ? message.content : null,
      toolCalls,
      inputTokens: Number(json?.usage?.prompt_tokens ?? 0),
      outputTokens: Number(json?.usage?.completion_tokens ?? 0),
    }
  } finally {
    clearTimeout(timer)
  }
}
