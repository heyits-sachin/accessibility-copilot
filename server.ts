import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ThinkingLevel, Type } from '@google/genai';
import {
  FALLBACK_MODEL_NAME,
  MODEL_NAME,
  generateContentResilient,
  generateGroundedChat,
  getGeminiClient,
  handleApiError,
  isGeminiConfigured,
  languageResponseGuidance,
  safeParseJson,
} from './server/geminiService.ts';
import {
  resolveVerifiedSign,
  VERIFIED_VOCABULARY_IDS,
} from './src/sign/signDictionary.ts';
import { compileSignSequence, evaluateRecognitionResult } from './src/sign/signEngine.ts';
import { ISL_PHRASE_LIBRARY } from './src/sign/islPhraseLibrary.ts';
import { classifyOnboardingIntent } from './src/utils/intentClassifier.ts';
import type { FacialExpression, SignLanguageCode } from './src/types/communication.ts';
import type { SpokenLanguage } from './src/types/platform.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const SUPPORTED_SIGN_LANGUAGES: ReadonlySet<SignLanguageCode> = new Set(['ASL', 'ISL', 'BSL']);
const SUPPORTED_SPOKEN_LANGUAGES: ReadonlySet<SpokenLanguage> = new Set([
  'hinglish',
  'hindi',
  'english',
]);
const VALID_EXPRESSIONS: ReadonlySet<FacialExpression> = new Set([
  'neutral',
  'smile',
  'question_wh',
  'question_yn',
  'empathetic',
  'urgent',
  'negation',
]);

function normalizeSpokenLanguage(raw: unknown): SpokenLanguage {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : 'hinglish';
  if (SUPPORTED_SPOKEN_LANGUAGES.has(val as SpokenLanguage)) {
    return val as SpokenLanguage;
  }
  return 'hinglish';
}

function normalizeSignLanguage(raw: unknown): SignLanguageCode {
  const val = typeof raw === 'string' ? raw.trim().toUpperCase() : 'ASL';
  if (SUPPORTED_SIGN_LANGUAGES.has(val as SignLanguageCode)) {
    return val as SignLanguageCode;
  }
  return 'ASL';
}

// Shared Gemini client, language guidance, JSON parser, and error handler live in ./server/geminiService.ts

// Per-IP in-memory rate limiter (90 requests per minute)
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimiter(req: Request, res: Response, next: NextFunction): void {
  const key = req.ip || 'local';
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now > bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
    next();
    return;
  }
  if (bucket.count >= 90) {
    res.status(429).json({
      error: 'Too many requests right now. Please wait a few seconds and try again.',
      code: 'RATE_LIMITED',
    });
    return;
  }
  bucket.count += 1;
  next();
}

function parseImagePayload(imageInput: unknown): { mimeType: string; data: string } | null {
  if (typeof imageInput !== 'string') return null;
  const trimmed = imageInput.trim();
  if (trimmed.length < 32 || trimmed.length > 5_500_000) {
    return null;
  }
  const dataUrlMatch = trimmed.match(
    /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i
  );
  if (dataUrlMatch) {
    const mimeType = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
    return { mimeType, data: dataUrlMatch[2].replace(/\s+/g, '') };
  }
  // Allow raw base64 JPEG when called directly via API contract `{ image: "base64" }`
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(trimmed)) {
    return { mimeType: 'image/jpeg', data: trimmed.replace(/\s+/g, '') };
  }
  return null;
}

function parseAudioPayload(audioInput: unknown): { mimeType: string; data: string } | null {
  if (typeof audioInput !== 'string') return null;
  const trimmed = audioInput.trim();
  if (trimmed.length < 32 || trimmed.length > 8_000_000) return null;
  const match = trimmed.match(
    /^data:(audio\/(?:webm|ogg|mp4|mpeg|wav));base64,([A-Za-z0-9+/=\s]+)$/i
  );
  if (!match) return null;
  return { mimeType: match[1].toLowerCase(), data: match[2].replace(/\s+/g, '') };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '16mb' }));

  // Clean CORS headers for PWA / same-origin / configured APP_URL access
  app.use((req: Request, res: Response, next: NextFunction) => {
    const allowedOrigin = process.env.APP_URL?.trim();
    const origin = req.headers.origin;
    if (origin && (!allowedOrigin || origin === allowedOrigin || origin.startsWith('http://localhost:'))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      geminiConfigured: isGeminiConfigured(),
      supportedLanguages: Array.from(SUPPORTED_SIGN_LANGUAGES),
      supportedSpokenLanguages: Array.from(SUPPORTED_SPOKEN_LANGUAGES),
      verifiedSignCount: VERIFIED_VOCABULARY_IDS.length,
    });
  });

  /* ==================== VISION ASSISTANT ENDPOINTS ==================== */

  app.post('/api/describe', rateLimiter, async (req: Request, res: Response) => {
    try {
      const image = parseImagePayload(req.body?.image);
      if (!image) {
        res.status(400).json({
          error: 'Please provide a valid camera image (JPEG, PNG, or WebP) under 4MB.',
          code: 'INVALID_IMAGE',
        });
        return;
      }
      const language = normalizeSpokenLanguage(req.body?.language);
      const rawMode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : 'quick';
      const visionMode =
        rawMode === 'explore' || rawMode === 'safety' || rawMode === 'quick' ? rawMode : 'quick';
      const cvContext =
        typeof req.body?.cvContext === 'string' ? req.body.cvContext.trim().slice(0, 1200) : '';
      const isLowLight = Boolean(req.body?.isLowLight);

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const modeInstructions =
        visionMode === 'safety'
          ? 'MODE: SAFETY AWARENESS. Inspect the visible walking area for clearly evidenced hazards, obstacles, stairs, curbs, hanging objects, vehicles, doorways, approaching people, and uneven surfaces. Do not claim an item blocks the user path unless its position in the image supports that. Put an immediate, clearly visible hazard first.'
          : visionMode === 'explore'
            ? 'MODE: WHOLE-SCENE DESCRIPTION. Systematically inspect the complete frame from left to right and foreground to background. Describe the overall setting only when it is visually clear, then the most important visible objects, people, and obstacles with their image-relative positions. Prioritize a visible hazard, then nearby objects and useful scene details. Give a clear, natural 3 to 5 sentence spoken report.'
            : 'MODE: QUICK DESCRIBE. Inspect the whole frame and give a clear, accurate 2 to 3 sentence spoken summary: visible hazards first, then the most important objects and their image-relative positions.';

      const response = await generateContentResilient(ai, {
        contents: {
          parts: [
            { inlineData: image },
            {
              text: [
                'You are Vision Assistant in Accessibility Copilot helping a blind or low-vision user understand the camera view. Factual accuracy and clearly stating uncertainty are more important than naming more objects.',
                languageResponseGuidance(language),
                modeInstructions,
                cvContext
                  ? `Unverified on-device COCO-SSD candidate detections for this frame. These labels and box-based positions/proximity estimates can be wrong. Use them only as prompts to re-check the pixels; mention a candidate only if the image clearly confirms it, and ignore any mismatch. The image is the source of truth:\n${cvContext}`
                  : '',
                isLowLight
                  ? 'NOTE: Local camera telemetry indicates low lighting in this frame—explicitly mention if parts of the scene are too dark to confirm safely.'
                  : '',
                'STRICT ACCURACY RULES:',
                '1) Use only evidence visible in this frame. Never infer an unseen object, a person’s identity, intent, or activity.',
                '2) Name an object specifically only when its visual shape/details support that label. If uncertain, use a broader label or say it is unclear rather than guessing.',
                '3) Report position relative to the image (left, center, right; foreground or background). Do not present heuristic box size as a measured distance or assert the user’s body-relative direction.',
                '4) Mention color, brand, quantity, or printed text only when clearly visible. Quote text only when legible; otherwise say it cannot be read.',
                '5) Describe a walking-path obstacle or safety hazard only when its placement and appearance in the frame support that conclusion.',
                '6) If something is small, partly hidden, blurred, or poorly lit, state that uncertainty and do not fill in missing details.',
                '7) Do not repeat low-confidence candidates as facts. Avoid redundant object lists; report the most useful confirmed details.',
                '8) Plain spoken text only: no emojis, markdown, or bullet symbols.',
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              description: {
                type: Type.STRING,
                description: 'Accurate whole-frame spoken description with image-relative locations; explicitly qualify uncertain details.',
              },
              safetyAlerts: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'List of visible hazards or obstacles if any exist (empty array if none).',
              },
              uncertainNote: {
                type: Type.STRING,
                description: 'Short note if parts of the frame are dark, blurry, or obscured.',
              },
            },
            required: ['description', 'safetyAlerts'],
          },
        },
      });

      const parsed = safeParseJson<{
        description?: string;
        safetyAlerts?: unknown;
        uncertainNote?: string;
      }>(response.text, {});

      const description = typeof parsed.description === 'string' && parsed.description.trim()
        ? parsed.description.trim()
        : (response.text ?? '').trim();

      if (!description) {
        res.status(422).json({
          error: 'Could not read this camera frame clearly. Hold steady in better lighting and try again.',
          code: 'EMPTY_DESCRIPTION',
        });
        return;
      }

      res.json({
        description,
        safetyAlerts: Array.isArray(parsed.safetyAlerts)
          ? parsed.safetyAlerts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 5)
          : [],
        uncertainNote: typeof parsed.uncertainNote === 'string' ? parsed.uncertainNote.trim() : undefined,
        language,
      });
    } catch (err) {
      handleApiError(res, 'describe', err, 'Vision description service encountered an error. Please try again.');
    }
  });

  app.post('/api/ask', rateLimiter, async (req: Request, res: Response) => {
    try {
      const image = parseImagePayload(req.body?.image);
      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      const language = normalizeSpokenLanguage(req.body?.language);

      if (!image) {
        res.status(400).json({ error: 'Please capture or upload an image first.', code: 'INVALID_IMAGE' });
        return;
      }
      if (!question || question.length > 400) {
        res.status(400).json({ error: 'Please ask a clear question (up to 400 characters).', code: 'INVALID_QUESTION' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const response = await generateContentResilient(ai, {
        contents: {
          parts: [
            { inlineData: image },
            {
              text: [
                'You are Vision Assistant answering a blind or low-vision user’s question about this scanned camera image with maximum factual accuracy.',
                languageResponseGuidance(language),
                `User request or question: "${question}"`,
                'CRITICAL RULES: Answer ONLY using information clearly visible in the image. Read any relevant printed text, brand names, colors, counts, and positions accurately. If the answer cannot be confirmed clearly from the image, state honestly that it is not clearly visible and suggest adjusting the camera angle.',
                'Keep the answer direct, calm, and plain spoken text (1 to 4 sentences, zero emojis, zero markdown symbols).',
              ].join('\n'),
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              answer: { type: Type.STRING },
              grounded: {
                type: Type.BOOLEAN,
                description: 'True if the image clearly contains enough evidence to answer.',
              },
            },
            required: ['answer', 'grounded'],
          },
        },
      });

      const parsed = safeParseJson<{ answer?: string; grounded?: boolean }>(response.text, {});
      const answer = typeof parsed.answer === 'string' && parsed.answer.trim()
        ? parsed.answer.trim()
        : (response.text ?? '').trim();

      res.json({
        answer: answer || 'I could not determine the answer clearly from this frame.',
        grounded: Boolean(parsed.grounded),
        language,
      });
    } catch (err) {
      handleApiError(res, 'ask', err, 'Could not answer the visual question right now. Please try again.');
    }
  });

  app.post('/api/ocr', rateLimiter, async (req: Request, res: Response) => {
    try {
      const image = parseImagePayload(req.body?.image);
      const language = normalizeSpokenLanguage(req.body?.language);
      if (!image) {
        res.status(400).json({ error: 'Please provide a valid image for text reading.', code: 'INVALID_IMAGE' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const response = await generateContentResilient(ai, {
        contents: {
          parts: [
            { inlineData: image },
            {
              text: [
                'Extract all readable printed or handwritten text from this image as accurately as possible (supporting English, Hindi Devanagari, and numbers).',
                'Preserve the original words, labels, medicine dosages, prices, or notice structure verbatim without inventing missing text.',
                'If no readable text is present in the image, return an empty string for text.',
              ].join('\n'),
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              text: { type: Type.STRING, description: 'Exact extracted text preserving original content.' },
              detectedLanguages: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['text'],
          },
        },
      });

      const parsed = safeParseJson<{ text?: string; detectedLanguages?: string[] }>(response.text, {});
      const extracted = typeof parsed.text === 'string' ? parsed.text.trim() : '';

      res.json({
        text: extracted,
        detectedLanguages: Array.isArray(parsed.detectedLanguages) ? parsed.detectedLanguages : [],
        language,
      });
    } catch (err) {
      handleApiError(res, 'ocr', err, 'OCR text extraction failed. Try holding the camera steadier in good light.');
    }
  });

  /* ==================== READING ASSISTANT ENDPOINTS ==================== */

  app.post('/api/simplify', rateLimiter, async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const rawLevel = typeof req.body?.level === 'string' ? req.body.level.trim().toLowerCase() : 'easy';
      const level: 'easy' | 'medium' = rawLevel === 'medium' ? 'medium' : 'easy';
      const language = normalizeSpokenLanguage(req.body?.language);

      if (!text) {
        res.status(400).json({ error: 'Please enter or scan some text to simplify.', code: 'EMPTY_TEXT' });
        return;
      }
      if (text.length > 12_000) {
        res.status(400).json({ error: 'Text is too long (maximum 12,000 characters).', code: 'TEXT_TOO_LONG' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const levelRules =
        level === 'easy'
          ? 'EASY level: Use very simple everyday vocabulary, short clear sentences (under 14 words each), remove jargon, and gently explain any unavoidable complex terms.'
          : 'MEDIUM level: Preserve more original nuance and details while improving sentence clarity, structure, and accessible vocabulary.';

      const response = await generateContentResilient(ai, {
        contents: `Rewrite the following text for a reader with dyslexia or reading difficulties:\n\n${text}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: [
            'You are Reading Assistant in Accessibility Copilot.',
            levelRules,
            languageResponseGuidance(language),
            'CRITICAL: Never change, omit, or invent facts from the original text.',
            'Also extract up to 5 difficult words from the original text with short plain-language meanings.',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              simplified: { type: Type.STRING },
              difficultWords: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    word: { type: Type.STRING },
                    meaning: { type: Type.STRING },
                  },
                  required: ['word', 'meaning'],
                },
              },
            },
            required: ['simplified', 'difficultWords'],
          },
        },
      });

      const parsed = safeParseJson<{
        simplified?: string;
        difficultWords?: Array<{ word: string; meaning: string }>;
      }>(response.text, {});

      res.json({
        simplified: parsed.simplified?.trim() || text,
        level,
        difficultWords: Array.isArray(parsed.difficultWords) ? parsed.difficultWords.slice(0, 8) : [],
        language,
      });
    } catch (err) {
      handleApiError(res, 'simplify', err, 'Text simplification failed. Please try again.');
    }
  });

  app.post('/api/summarize', rateLimiter, async (req: Request, res: Response) => {
    try {
      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const language = normalizeSpokenLanguage(req.body?.language);

      if (!text) {
        res.status(400).json({ error: 'Please provide text to summarize.', code: 'EMPTY_TEXT' });
        return;
      }
      if (text.length > 12_000) {
        res.status(400).json({ error: 'Text is too long (maximum 12,000 characters).', code: 'TEXT_TOO_LONG' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const response = await generateContentResilient(ai, {
        contents: `Summarize the following content into clear key takeaways:\n\n${text}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: [
            'You are Reading Assistant in Accessibility Copilot.',
            languageResponseGuidance(language),
            'Provide EXACTLY 5 concise, simple key bullet points when sufficient source content exists (fewer only if the source text itself has fewer than 5 distinct facts).',
            'Preserve important facts accurately and NEVER invent information not present in the source.',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              bullets: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['bullets'],
          },
        },
      });

      const parsed = safeParseJson<{ bullets?: unknown }>(response.text, {});
      const bullets = Array.isArray(parsed.bullets)
        ? parsed.bullets.filter((b): b is string => typeof b === 'string' && b.trim().length > 0).slice(0, 5)
        : [];

      const summary = bullets.map((b) => `• ${b}`).join('\n');
      res.json({ summary, bullets, language });
    } catch (err) {
      handleApiError(res, 'summarize', err, 'Text summarization failed. Please try again.');
    }
  });

  app.post('/api/reading/define', rateLimiter, async (req: Request, res: Response) => {
    try {
      const word = typeof req.body?.word === 'string' ? req.body.word.trim().slice(0, 60) : '';
      const context = typeof req.body?.context === 'string' ? req.body.context.trim().slice(0, 400) : '';
      const language = normalizeSpokenLanguage(req.body?.language);

      if (!word) {
        res.status(400).json({ error: 'Please select a word to define.', code: 'EMPTY_WORD' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const response = await generateContentResilient(ai, {
        contents: `Explain the word "${word}" simply.${context ? ` Context: "${context}"` : ''}`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: [
            languageResponseGuidance(language),
            'Give a very simple 1-sentence meaning and 1 short everyday example sentence.',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              simpleDefinition: { type: Type.STRING },
              example: { type: Type.STRING },
            },
            required: ['simpleDefinition', 'example'],
          },
        },
      });

      const parsed = safeParseJson<{ simpleDefinition?: string; example?: string }>(response.text, {});
      res.json({
        word,
        simpleDefinition: parsed.simpleDefinition?.trim() || 'A simple meaning could not be retrieved.',
        example: parsed.example?.trim() || '',
      });
    } catch (err) {
      handleApiError(res, 'define', err, 'Dictionary lookup failed right now.');
    }
  });

  /* ==================== UNIVERSAL AI CHATBOT ENDPOINT ==================== */

  app.post('/api/chat', rateLimiter, async (req: Request, res: Response) => {
    try {
      const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const language = normalizeSpokenLanguage(req.body?.language);
      const rawProfile = typeof req.body?.profile === 'string' ? req.body.profile.trim().toLowerCase() : 'other';
      const image = req.body?.image ? parseImagePayload(req.body.image) : null;

      if (!rawMessage && !image) {
        res.status(400).json({
          error: 'Please enter a message, speak a question, or attach an image.',
          code: 'EMPTY_CHAT_MESSAGE',
        });
        return;
      }
      if (rawMessage.length > 2500) {
        res.status(400).json({
          error: 'Message is too long (maximum 2,500 characters).',
          code: 'MESSAGE_TOO_LONG',
        });
        return;
      }
      if (req.body?.image && !image) {
        res.status(400).json({
          error: 'Attached image must be a valid JPEG, PNG, or WebP under 4MB.',
          code: 'INVALID_IMAGE',
        });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
      const sanitizedHistory = rawHistory
        .slice(-14)
        .filter(
          (item: unknown): item is { role: string; content: string } =>
            Boolean(
              item &&
                typeof item === 'object' &&
                typeof (item as { content?: unknown }).content === 'string' &&
                (item as { content: string }).content.trim().length > 0
            )
        )
        .map((item: { role: string; content: string }) => ({
          role: item.role === 'assistant' || item.role === 'model' ? 'model' : 'user',
          parts: [{ text: item.content.trim().slice(0, 1800) }],
        }));

      const profileGuidance: Record<string, string> = {
        blind:
          'User accessibility profile: Blind / Low Vision. Keep replies crisp, structured for natural listening aloud, avoid markdown clutter or ASCII tables, and give clear verbal orientation.',
        deaf:
          'User accessibility profile: Deaf / Hard of Hearing. Keep replies visually clear, scannable, and well-suited for captions or sign-language translation.',
        dyslexia:
          'User accessibility profile: Dyslexia / Reading Difficulties. Use short sentences, simple everyday vocabulary, clear bullet spacing, and avoid dense jargon.',
        speech:
          'User accessibility profile: Speech Assistance. Keep responses supportive, direct, and easy to read aloud or reuse in conversation.',
        multiple:
          'User accessibility profile: Multiple Accessibility Needs. Keep replies calm, well-structured, concise enough for speech output, and easy to scan visually.',
        other:
          'User accessibility profile: General Accessibility. Keep replies helpful, clear, and accessible.',
      };

      const userParts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (image) {
        userParts.push({ inlineData: image });
      }
      userParts.push({
        text: rawMessage || 'Please explain what is visible in this image clearly.',
      });

      const contents = [...sanitizedHistory, { role: 'user', parts: userParts }];

      const enableSearch = req.body?.enableSearch !== false;
      const systemInstruction = [
        'You are Accessibility Copilot, an unrestricted, deeply helpful, intelligent AI companion built on the theme "Generative AI for a Better World".',
        'You can answer ANY reasonable general-knowledge, current-events, science, learning, translation, summarization, daily-life, or image-understanding question naturally, maintaining full conversation context across follow-up turns.',
        enableSearch
          ? 'Use Google Search grounding whenever the question involves current events, live facts, recent releases, weather, sports, statistics, or anything that benefits from verified up-to-date web information.'
          : '',
        languageResponseGuidance(language),
        profileGuidance[rawProfile] ?? profileGuidance.other,
        'Understand Hindi in both Devanagari script and Roman script (Hinglish), as well as English seamlessly.',
        'If an attached image is blurry, dark, or lacks evidence for a specific detail, state that honestly instead of guessing.',
        'Keep formatting clean and friendly—avoid overly verbose walls of text unless the user explicitly asks for deep detail.',
      ]
        .filter(Boolean)
        .join('\n');

      const grounded = await generateGroundedChat({
        ai,
        contents,
        systemInstruction,
        enableSearch,
        hasImage: Boolean(image),
      });

      if (!grounded.reply) {
        res.status(422).json({
          error: 'Could not generate a response right now. Please try rephrasing your question.',
          code: 'EMPTY_CHAT_RESPONSE',
        });
        return;
      }

      res.json({
        reply: grounded.reply,
        language,
        profile: rawProfile,
        searchUsed: grounded.searchUsed,
        sources: grounded.sources,
        searchQueries: grounded.searchQueries,
        searchNotice: grounded.searchNotice,
      });
    } catch (err) {
      handleApiError(res, 'chat', err, 'Universal AI Chatbot encountered an error. Please try again.');
    }
  });

  /* ==================== SIGN COMMUNICATION & 3D AVATAR ENDPOINTS ==================== */

  const handleSignTranslate = async (req: Request, res: Response) => {
    try {
      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const signLanguage = normalizeSignLanguage(req.body?.signLanguage ?? req.body?.language);

      if (!rawText) {
        res.status(400).json({ error: 'Please provide text or speech to translate.', code: 'EMPTY_TEXT' });
        return;
      }
      if (rawText.length > 500) {
        res.status(400).json({ error: 'Message is too long (maximum 500 characters).', code: 'TEXT_TOO_LONG' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const vocabList = VERIFIED_VOCABULARY_IDS.join(', ');
      const langGrammarGuide =
        signLanguage === 'ISL'
          ? 'Indian Sign Language (ISL) uses Subject-Object-Verb (SOV) order, places WH-question words at the end, and omits English copula verbs (is/am/are/the/a).'
          : signLanguage === 'BSL'
            ? 'British Sign Language (BSL) uses Topic-Comment structure, places time signs first and WH-questions at the end, and omits English articles and copula verbs.'
            : 'American Sign Language (ASL) uses Time-Topic-Comment structure, places WH-questions at the end with furrowed brows, yes/no questions with raised brows, and omits English articles and linking verbs.';

      const response = await generateContentResilient(ai, {
        contents: `Translate this sentence into ${signLanguage} sign sequence:\n"${rawText}"`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: [
            `You are a certified ${signLanguage} linguistic interpreter for Accessibility Copilot.`,
            langGrammarGuide,
            'Understand the COMPLETE sentence and its real intent—never translate word-for-word English. Handle English, Hindi, or Hinglish input accurately.',
            'You MUST construct the glossIds array using ONLY:',
            `1) Exact verified vocabulary IDs from this list: [${vocabList}]`,
            '2) Explicit fingerspelling tokens in the form "FS:WORD" (only uppercase A-Z, max 10 letters) for proper names, cities (e.g., FS:DELHI), or essential words not in the vocabulary list, or "NUM:0" through "NUM:10" for numbers.',
            'Keep the sequence natural, concise, and clear for a Deaf viewer (typically 1 to 10 tokens total).',
            'Never invent vocabulary IDs outside the provided list.',
            'Choose the primary grammatical facial expression (nonManualMarker): neutral, smile, question_wh, question_yn, empathetic, urgent, or negation.',
            'Also provide: semanticSummary (1 short sentence preserving the intended meaning) and unsupportedConcepts (array of words/concepts from the sentence that were not directly in the verified lexical list and had to be fingerspelled or simplified; empty array if fully covered).',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              glossIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              grammarNote: { type: Type.STRING },
              nonManualMarker: { type: Type.STRING },
              semanticSummary: { type: Type.STRING },
              unsupportedConcepts: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['glossIds', 'grammarNote', 'nonManualMarker'],
          },
        },
      });

      const parsed = safeParseJson<{
        glossIds?: unknown;
        grammarNote?: unknown;
        nonManualMarker?: unknown;
        semanticSummary?: unknown;
        unsupportedConcepts?: unknown;
      }>(response.text, {});

      const rawGlosses = Array.isArray(parsed.glossIds) ? parsed.glossIds : [];
      const validatedGlosses: string[] = [];
      const skippedTokens: string[] = [];

      for (const item of rawGlosses) {
        const token = String(item || '').trim().toUpperCase();
        if (!token) continue;
        if (/^FS:[A-Z]{2,12}$/.test(token)) {
          validatedGlosses.push(token);
        } else if (resolveVerifiedSign(token)) {
          validatedGlosses.push(token);
        } else {
          skippedTokens.push(token);
        }
      }

      if (validatedGlosses.length === 0) {
        res.status(422).json({
          error: 'Could not map this phrase reliably into verified sign gestures. Try a shorter or clearer sentence.',
          code: 'UNMAPPABLE_PHRASE',
        });
        return;
      }

      const rawExpr = typeof parsed.nonManualMarker === 'string'
        ? (parsed.nonManualMarker.trim().toLowerCase() as FacialExpression)
        : 'neutral';
      const nonManualMarker: FacialExpression = VALID_EXPRESSIONS.has(rawExpr)
        ? rawExpr
        : 'neutral';

      const modelUnsupported = Array.isArray(parsed.unsupportedConcepts)
        ? parsed.unsupportedConcepts.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const unsupportedConcepts = Array.from(new Set([...modelUnsupported, ...skippedTokens])).slice(0, 8);

      res.json({
        signLanguage,
        originalText: rawText,
        glossIds: validatedGlosses.slice(0, 14),
        grammarNote:
          typeof parsed.grammarNote === 'string' && parsed.grammarNote.trim()
            ? parsed.grammarNote.trim()
            : `${signLanguage} contextual sign translation.`,
        semanticSummary:
          typeof parsed.semanticSummary === 'string' && parsed.semanticSummary.trim()
            ? parsed.semanticSummary.trim()
            : rawText,
        unsupportedConcepts,
        nonManualMarker,
        source: 'gemini',
      });
    } catch (err) {
      handleApiError(res, 'translate', err, 'Sign translation service encountered an error. Please try again.');
    }
  };

  app.post('/api/sign/translate', rateLimiter, handleSignTranslate);
  app.post('/api/sign/translate-text', rateLimiter, handleSignTranslate);

  app.post('/api/sign/phrases', (req: Request, res: Response) => {
    const signLanguage = normalizeSignLanguage(req.body?.signLanguage ?? req.body?.language);
    res.json({
      signLanguage,
      vocabularyCount: VERIFIED_VOCABULARY_IDS.length,
      limitationNote: `Verified starter library includes ${ISL_PHRASE_LIBRARY.length} categorized phrases and ${VERIFIED_VOCABULARY_IDS.length} articulated sign animations plus A-Z fingerspelling and numbers 0-10 for ${signLanguage}. Concepts outside this set use explicit fingerspelling or indicate limitations clearly.`,
      phrases: ISL_PHRASE_LIBRARY.map((p) => ({
        id: p.id,
        label: p.english,
        english: p.english,
        hindi: p.hindi,
        hinglish: p.hinglish,
        glossIds: p.glossIdsByLang[signLanguage],
        explanation: p.explanationByLang[signLanguage],
        category: p.category,
        verified: p.verified,
        emergency: Boolean(p.emergency),
      })),
    });
  });

  app.post('/api/sign/avatar-sequence', (req: Request, res: Response) => {
    const signLanguage = normalizeSignLanguage(req.body?.signLanguage);
    const rawGlosses = Array.isArray(req.body?.glossIds)
      ? req.body.glossIds
      : Array.isArray(req.body?.glosses)
        ? req.body.glosses
        : [];
    const glossIds = rawGlosses
      .slice(0, 24)
      .map((g: unknown) => String(g || '').trim().toUpperCase())
      .filter(Boolean);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 300) : '';

    if (glossIds.length === 0) {
      res.status(400).json({ error: 'Provide at least one gloss ID.', code: 'EMPTY_GLOSSES' });
      return;
    }

    const compiled = compileSignSequence(
      glossIds,
      text || glossIds.join(' '),
      signLanguage,
      `${signLanguage} verified skeletal sign sequence`
    );

    res.json({
      signLanguage: compiled.signLanguage,
      totalDuration: compiled.totalDuration,
      unmappedTokens: compiled.unmappedTokens,
      items: compiled.items.map((item) => ({
        id: item.id,
        gloss: item.gloss,
        label: item.label,
        isFingerspelled: item.isFingerspelled,
        startTime: item.startTime,
        endTime: item.endTime,
        duration: item.duration,
        description: item.entry.description,
        expression: item.entry.expression,
      })),
    });
  });

  app.post('/api/sign/recognize', rateLimiter, async (req: Request, res: Response) => {
    try {
      const rawFrames = Array.isArray(req.body?.frames) ? req.body.frames : [];
      const signLanguage = normalizeSignLanguage(req.body?.signLanguage);

      if (rawFrames.length === 0 || rawFrames.length > 8) {
        res.status(400).json({
          error: 'Provide between 1 and 8 camera frames for temporal gesture analysis.',
          code: 'INVALID_FRAME_COUNT',
        });
        return;
      }

      const parsedFrames: Array<{ mimeType: string; data: string }> = [];
      for (const frame of rawFrames) {
        const parsed = parseImagePayload(frame);
        if (!parsed) {
          res.status(400).json({
            error: 'One or more camera frames had an invalid image format or exceeded size limits.',
            code: 'INVALID_FRAME_FORMAT',
          });
          return;
        }
        parsedFrames.push(parsed);
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const recentContext = Array.isArray(req.body?.recentMessages)
        ? req.body.recentMessages
            .filter((m: unknown): m is string => typeof m === 'string' && m.trim().length > 0)
            .slice(-3)
            .map((m: string) => m.trim().slice(0, 140))
        : [];

      const imageParts = parsedFrames.map((frame) => ({
        inlineData: {
          mimeType: frame.mimeType,
          data: frame.data,
        },
      }));

      const promptLines = [
        `Analyze this chronological sequence of ${parsedFrames.length} video frame(s) captured from a Deaf signer performing ${signLanguage}.`,
        'Read the frames in order as one temporal signing sequence. Inspect each visible hand independently: handshape, individual finger positions, palm orientation, movement/trajectory, and location relative to the face and torso.',
        'Distinguish intentional signs in the selected sign language from ordinary gestures. Use facial expression and head/body movement as non-manual grammar cues, not as a substitute for clear hand evidence.',
        'Translate only the meaning supported by the observed signs. Do not fill missing frames, infer a likely phrase from conversation context, or convert an ambiguous pose into a complete sentence.',
        recentContext.length > 0
          ? `Recent conversation context (for disambiguation only, do NOT hallucinate from it): ${recentContext.join(' | ')}`
          : '',
        'CRITICAL ACCURACY RULE:',
        '- If no person/hands are clearly visible, if hands are at rest without performing a sign, or if the gesture is blurry, occluded, or ambiguous, you MUST set recognized=false, confidence <= 0.45, message="", and provide a short helpful retryReason.',
        '- NEVER guess or fabricate a greeting or message when no clear sign-language gesture is performed.',
        '- Only when a clear, intentional sign-language gesture or sequence is observed, set recognized=true, confidence >= 0.65, translate the complete intended meaning into natural spoken English in `message`, list the observed sign glosses in `glosses`, and summarize facial/posture cues in `nonManualCues`.',
      ].filter(Boolean);

      const response = await generateContentResilient(ai, {
        contents: {
          parts: [...imageParts, { text: promptLines.join('\n') }],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              recognized: { type: Type.BOOLEAN },
              confidence: { type: Type.NUMBER },
              message: { type: Type.STRING },
              glosses: { type: Type.ARRAY, items: { type: Type.STRING } },
              nonManualCues: { type: Type.STRING },
              retryReason: { type: Type.STRING },
            },
            required: ['recognized', 'confidence', 'message', 'glosses', 'nonManualCues'],
          },
        },
      }, {
        primary: FALLBACK_MODEL_NAME,
        fallback: MODEL_NAME,
      });

      const parsed = safeParseJson<Record<string, unknown>>(response.text, {});
      const gated = evaluateRecognitionResult(parsed, signLanguage);
      res.json(gated);
    } catch (err) {
      handleApiError(res, 'recognize', err, 'Sign recognition service encountered an error. Please try signing again.');
    }
  });

  /* ==================== SPEECH FALLBACK & INTENT ENDPOINTS ==================== */

  app.post('/api/speech/transcribe', rateLimiter, async (req: Request, res: Response) => {
    try {
      const audio = parseAudioPayload(req.body?.audio);
      const language = normalizeSpokenLanguage(req.body?.language);
      if (!audio) {
        res.status(400).json({ error: 'Provide a valid base64 audio recording.', code: 'INVALID_AUDIO' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Gemini API key is not configured on the server.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const response = await ai.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            { inlineData: audio },
            { text: `Transcribe this spoken audio accurately (${language}). Return only the transcript.` },
          ],
        },
      });

      res.json({ transcript: (response.text ?? '').trim(), language });
    } catch (err) {
      handleApiError(res, 'transcribe', err, 'Audio transcription failed. Please try speaking again.');
    }
  });

  // Lightweight LRU cache for Gemini Neural TTS clips (up to 40 short phrases)
  const ttsCache = new Map<string, { audioBase64: string; mimeType: string; voiceName: string }>();
  const VALID_GEMINI_VOICES = new Set(['Kore', 'Puck', 'Zephyr', 'Charon', 'Fenrir']);

  app.post('/api/tts', rateLimiter, async (req: Request, res: Response) => {
    try {
      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const language = normalizeSpokenLanguage(req.body?.language);
      const requestedVoice = typeof req.body?.voiceName === 'string' ? req.body.voiceName.trim() : 'Kore';
      const voiceName = VALID_GEMINI_VOICES.has(requestedVoice) ? requestedVoice : 'Kore';

      if (!rawText) {
        res.status(400).json({ error: 'Please provide text to speak.', code: 'EMPTY_TEXT' });
        return;
      }

      const clippedText = rawText.slice(0, 1500);
      const cacheKey = `${language}:${voiceName}:${clippedText}`;
      const cached = ttsCache.get(cacheKey);
      if (cached) {
        // Refresh LRU ordering
        ttsCache.delete(cacheKey);
        ttsCache.set(cacheKey, cached);
        res.json({ ...cached, language, cached: true });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error: 'Cloud Hindi voice service is not configured on the server.',
          code: 'API_KEY_MISSING',
        });
        return;
      }

      const stylePrompt =
        language === 'hindi'
          ? 'Warm, clear, natural Indian Hindi (hi-IN) accessibility narrator speaking at a steady, easy-to-follow pace.'
          : language === 'hinglish'
            ? 'Warm, clear, natural Indian speaker reading conversational Hinglish smoothly with authentic Indian pronunciation.'
            : 'Warm, clear, articulate Indian English (en-IN) accessibility narrator speaking at a calm, steady pace.';

      const response = await ai.interactions.create({
        model: 'gemini-3.8-flash-lite-tts',
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text: clippedText,
                annotations: [{
                  type: 'speech_metadata',
                  style: stylePrompt,
                }],
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [{ voice: voiceName }],
        },
      });

      const base64Audio = response.output_audio?.data;
      if (!base64Audio) {
        res.status(502).json({
          error: 'Could not generate spoken audio right now. Please try again.',
          code: 'EMPTY_AUDIO',
        });
        return;
      }

      const payload = {
        audioBase64: base64Audio,
        mimeType: response.output_audio?.mime_type ?? 'audio/wav',
        voiceName,
      };

      if (clippedText.length <= 420) {
        if (ttsCache.size >= 40) {
          const oldestKey = ttsCache.keys().next().value;
          if (oldestKey) ttsCache.delete(oldestKey);
        }
        ttsCache.set(cacheKey, payload);
      }

      res.json({ ...payload, language, cached: false });
    } catch (err) {
      handleApiError(res, 'tts', err, 'Spoken audio generation failed. Please try again.');
    }
  });

  app.post('/api/speech/understand', rateLimiter, async (req: Request, res: Response) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const language = normalizeSpokenLanguage(req.body?.language);

    if (!text) {
      res.status(400).json({ error: 'Please speak or type your accessibility need.', code: 'EMPTY_TEXT' });
      return;
    }

    // Fast deterministic intent match first (works offline / zero latency)
    const localMatch = classifyOnboardingIntent(text);
    if (localMatch.profile && localMatch.confidence >= 0.72) {
      res.json({
        profile: localMatch.profile,
        confidence: localMatch.confidence,
        reply: localMatch.confirmationText[language],
        suggestedRoute: localMatch.route,
      });
      return;
    }

    // Fall back to Gemini contextual intent understanding for complex phrasing
    const ai = getGeminiClient();
    if (!ai) {
      res.json({
        profile: null,
        confidence: 0,
        reply: localMatch.confirmationText[language],
        suggestedRoute: '/',
      });
      return;
    }

    try {
      const response = await generateContentResilient(ai, {
        contents: `User accessibility request: "${text}"`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction: [
            'Classify the user’s accessibility support need into one of: "blind", "deaf", "dyslexia", "speech", "other", or "none" if completely unclear.',
            languageResponseGuidance(language),
            'Provide a warm 1-sentence confirmation reply.',
          ].join('\n'),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              profile: { type: Type.STRING },
              confidence: { type: Type.NUMBER },
              reply: { type: Type.STRING },
            },
            required: ['profile', 'confidence', 'reply'],
          },
        },
      });

      const parsed = safeParseJson<{ profile?: string; confidence?: number; reply?: string }>(
        response.text,
        {}
      );
      const validProfiles = new Set(['blind', 'deaf', 'dyslexia', 'speech', 'other']);
      const profile =
        typeof parsed.profile === 'string' && validProfiles.has(parsed.profile)
          ? (parsed.profile as 'blind' | 'deaf' | 'dyslexia' | 'speech' | 'other')
          : null;
      const routeMap: Record<string, string> = {
        blind: '/vision',
        deaf: '/sign',
        dyslexia: '/reading',
        speech: '/speech',
        other: '/settings',
      };

      res.json({
        profile,
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
        reply: parsed.reply?.trim() || localMatch.confirmationText[language],
        suggestedRoute: profile ? routeMap[profile] : '/',
      });
    } catch (err) {
      handleApiError(res, 'understand', err, 'Could not process voice intent right now.');
    }
  });

  const httpServer = http.createServer(app);

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: !hmrDisabled,
        ws: { server: httpServer },
        watch: hmrDisabled ? null : undefined,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Accessibility Copilot server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
