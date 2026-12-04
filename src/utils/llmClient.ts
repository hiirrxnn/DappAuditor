// Drop-in replacement for the Mistral client's `chat.complete` call, backed by Google Gemini.
// It accepts the same request shape the pages already send (messages, temperature,
// maxTokens, responseFormat) and returns a Mistral-shaped response
// ({ choices: [{ message: { content } }], usage }), so page code doesn't need to change.
import { GoogleGenerativeAI } from '@google/generative-ai';

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

interface ChatRequest {
  model?: string; // ignored: the Gemini model below is used instead
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  responseFormat?: { type: string };
}

interface ChatResponse {
  choices: { message: { role: 'assistant'; content: string } }[];
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

// Tried in order; the first model the API key can use wins.
const GEMINI_MODELS = [
  process.env.NEXT_PUBLIC_GEMINI_MODEL,
  'gemini-flash-latest',
  'gemini-2.5-flash',
].filter(Boolean) as string[];

export const hasLLMKey = () => Boolean(process.env.NEXT_PUBLIC_GOOGLE_AI_API_KEY);

export class LLMClient {
  private genAI: GoogleGenerativeAI | null;

  // Never throws here: pages create the client at module load, before any key check.
  constructor(apiKey: string | undefined = process.env.NEXT_PUBLIC_GOOGLE_AI_API_KEY) {
    this.genAI = apiKey ? new GoogleGenerativeAI(apiKey) : null;
  }

  chat = {
    complete: async (req: ChatRequest): Promise<ChatResponse> => {
      if (!this.genAI) throw new Error('Gemini API key (NEXT_PUBLIC_GOOGLE_AI_API_KEY) is not configured');
      const system = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const contents = req.messages
        .filter(m => m.role !== 'system')
        .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

      let lastError: unknown;
      for (const modelName of GEMINI_MODELS) {
        try {
          const model = this.genAI!.getGenerativeModel({
            model: modelName,
            ...(system ? { systemInstruction: system } : {}),
          });
          const result = await model.generateContent({
            contents,
            generationConfig: {
              temperature: req.temperature,
              maxOutputTokens: req.maxTokens,
              ...(req.responseFormat?.type === 'json_object' ? { responseMimeType: 'application/json' } : {}),
            },
          });
          const text = result.response.text();
          const u = result.response.usageMetadata;
          return {
            choices: [{ message: { role: 'assistant', content: text } }],
            usage: {
              promptTokens: u?.promptTokenCount ?? 0,
              completionTokens: u?.candidatesTokenCount ?? 0,
              totalTokens: u?.totalTokenCount ?? 0,
            },
          };
        } catch (err) {
          lastError = err;
          const msg = String((err as Error)?.message ?? err);
          // Only fall through to the next model when this one isn't available.
          if (!/404|not found|not supported|unavailable for/i.test(msg)) throw err;
        }
      }
      throw lastError;
    },
  };
}
