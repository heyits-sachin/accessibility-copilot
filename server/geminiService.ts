import type { Response } from 'express';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { SpokenLanguage } from '../src/types/platform.ts';

export const MODEL_NAME = 'gemini-4-hydrogen';
export const FALLBACK_MODEL_NAME = 'gemini-3.1-flash-lite';

function isQuotaError(err: unknown): boolean {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return lower.includes('quota') || lower.includes('429') || lower.includes('resource_exhausted');
}

function isTemporaryServiceError(err: unknown): boolean {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    /\b(500|502|503|504)\b/.test(lower) ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('deadline exceeded')
  );
}

function isAuthError(err: unknown): boolean {
  const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('invalid api key')
  );
}

/**
 * Shared server-side content generator with a single fallback when the primary
 * model hits quota limits or temporary service overload.
 */
export async function generateContentResilient(
  ai: GoogleGenAI,
  request: Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>,
  models: { primary?: string; fallback?: string } = {}
) {
  const primaryModel = models.primary ?? MODEL_NAME;
  const fallbackModel = models.fallback ?? FALLBACK_MODEL_NAME;

  try {
    return await ai.models.generateContent({
      ...request,
      model: primaryModel,
    });
  } catch (err) {
    if (
      ((!isQuotaError(err) && !isTemporaryServiceError(err)) ||
        isAuthError(err) ||
        primaryModel === fallbackModel)
    ) {
      throw err;
    }
    console.warn(
      `[gemini] ${primaryModel} temporarily unavailable, retrying with ${fallbackModel}`
    );
    return await ai.models.generateContent({
      ...request,
      model: fallbackModel,
    });
  }
}

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface GroundedChatResult {
  reply: string;
  searchUsed: boolean;
  sources: GroundingSource[];
  searchQueries: string[];
  searchNotice?: string;
}

let cachedApiKey: string | null = null;
let cachedClient: GoogleGenAI | null = null;

/**
 * Returns a shared server-side GoogleGenAI client configured exclusively from
 * process.env.GEMINI_API_KEY (never exposed to frontend code).
 */
export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (cachedClient && cachedApiKey === apiKey) {
    return cachedClient;
  }
  cachedApiKey = apiKey;
  cachedClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedClient;
}

export function isGeminiConfigured(): boolean {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

export function languageResponseGuidance(language: SpokenLanguage): string {
  if (language === 'hindi') {
    return [
      'Respond in natural, everyday conversational Indian Hindi written in Devanagari script.',
      'Use warm, spoken phrasing like "आपके बाईं तरफ एक कुर्सी रखी हुई है" or "आपके सामने एक व्यक्ति खड़ा है"—NEVER stiff literal English-to-Hindi translations.',
    ].join(' ');
  }
  if (language === 'english') {
    return 'Respond in clear, warm, natural plain Indian English with concise spoken rhythm.';
  }
  return [
    'Respond in natural, warm, conversational Indian Hinglish (spoken Hindi with everyday English nouns written in Latin script).',
    'Examples of natural Hinglish: "Aapke baayi taraf ek kursi rakhi hui hai", "Aapke saamne ek vyakti khada hai", "Saavdhaan! Aapke saamne thodi door seedhiyan dikh rahi hain."',
    'Never sound robotic or overly formal.',
  ].join(' ');
}

export function safeParseJson<T>(rawText: string | undefined, fallback: T): T {
  if (!rawText) return fallback;
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

export function handleApiError(
  res: Response,
  tag: string,
  err: unknown,
  fallbackMsg: string
): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[${tag}] error:`, message);
  const lower = message.toLowerCase();
  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('invalid api key')
  ) {
    res.status(401).json({
      error: 'Gemini API key is invalid or unauthorized. Update GEMINI_API_KEY in Settings > Secrets.',
      code: 'API_KEY_INVALID',
    });
    return;
  }
  if (isTemporaryServiceError(err)) {
    res.status(503).json({
      error: 'The AI service is temporarily busy. Please try again in a moment.',
      code: 'SERVICE_UNAVAILABLE',
    });
    return;
  }
  if (lower.includes('quota') || lower.includes('429') || lower.includes('resource_exhausted')) {
    res.status(429).json({
      error: 'AI request quota temporarily reached. Please wait a moment and try again.',
      code: 'QUOTA_EXCEEDED',
    });
    return;
  }
  res.status(502).json({
    error: fallbackMsg,
    code: `${tag.toUpperCase()}_ERROR`,
  });
}

interface RawGroundingMetadata {
  webSearchQueries?: unknown;
  groundingChunks?: Array<{
    web?: {
      uri?: unknown;
      title?: unknown;
    };
  }>;
}

/**
 * Extracts verified, deduplicated web sources from Gemini Google Search grounding metadata.
 * Never fabricates or modifies URLs.
 */
export function extractGroundingMetadata(response: unknown): {
  sources: GroundingSource[];
  searchQueries: string[];
} {
  const meta = (
    response as {
      candidates?: Array<{ groundingMetadata?: RawGroundingMetadata }>;
    }
  )?.candidates?.[0]?.groundingMetadata;

  if (!meta) {
    return { sources: [], searchQueries: [] };
  }

  const seenUris = new Set<string>();
  const sources: GroundingSource[] = [];

  if (Array.isArray(meta.groundingChunks)) {
    for (const chunk of meta.groundingChunks) {
      const uri = typeof chunk?.web?.uri === 'string' ? chunk.web.uri.trim() : '';
      if (!uri || seenUris.has(uri)) continue;
      if (!/^https?:\/\//i.test(uri)) continue;
      seenUris.add(uri);
      const title =
        typeof chunk?.web?.title === 'string' && chunk.web.title.trim()
          ? chunk.web.title.trim()
          : new URL(uri).hostname;
      sources.push({ title, uri });
      if (sources.length >= 6) break;
    }
  }

  const searchQueries = Array.isArray(meta.webSearchQueries)
    ? meta.webSearchQueries
        .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
        .slice(0, 4)
    : [];

  return { sources, searchQueries };
}

/**
 * Runs an unrestricted conversational Gemini request with optional Google Search grounding.
 * If search grounding fails on a specific environment or multimodal request, cleanly retries
 * once without search and reports `searchUsed: false` honestly.
 */
export async function generateGroundedChat(params: {
  ai: GoogleGenAI;
  contents: unknown[];
  systemInstruction: string;
  enableSearch: boolean;
  hasImage: boolean;
}): Promise<GroundedChatResult> {
  const { ai, contents, systemInstruction, enableSearch, hasImage } = params;

  const trySearch = enableSearch && !hasImage;

  if (trySearch) {
    try {
      const response = await generateContentResilient(ai, {
        contents: contents as never,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          tools: [{ googleSearch: {} }],
          systemInstruction,
        },
      });

      const reply = (response.text ?? '').trim();
      const { sources, searchQueries } = extractGroundingMetadata(response);
      const searchUsed = sources.length > 0 || searchQueries.length > 0;

      if (reply) {
        return {
          reply,
          searchUsed,
          sources,
          searchQueries,
          searchNotice: searchUsed
            ? undefined
            : 'Answered from Gemini knowledge (no live web search needed for this query).',
        };
      }
    } catch (searchErr) {
      const msg = searchErr instanceof Error ? searchErr.message : String(searchErr);
      // Re-throw fatal auth/quota errors immediately rather than hiding them
      if (
        isAuthError(searchErr) ||
        isQuotaError(searchErr) ||
        isTemporaryServiceError(searchErr)
      ) {
        throw searchErr;
      }
      console.warn('[chat] Google Search grounding unavailable, retrying standard Gemini:', msg);
    }
  }

  const fallbackResponse = await generateContentResilient(ai, {
    contents: contents as never,
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      systemInstruction,
    },
  });

  const reply = (fallbackResponse.text ?? '').trim();
  return {
    reply,
    searchUsed: false,
    sources: [],
    searchQueries: [],
    searchNotice: enableSearch
      ? hasImage
        ? 'Answered directly from your attached image and Gemini knowledge.'
        : 'Live web search was temporarily unavailable; answered from Gemini knowledge.'
      : 'Live web search is paused; answered from Gemini knowledge.',
  };
}
