import type { AiProviderAdapter, AppSettings, ExtractionProposal, WikiQaResponse } from '../../types';
import {
  AiServiceError,
  EXTRACTION_SYSTEM_PROMPT_FR,
  WIKI_QA_SYSTEM_PROMPT_FR,
  type ExtractReportInput,
  type WikiContextSnippet,
  buildExtractionUserPromptFr,
  buildWikiQaUserPromptFr,
  extractJsonObjectFromText,
  normalizeExtractionProposal,
  normalizeWikiQaResponse,
  resolveFetch,
  stripBase64DataUrlPrefix,
} from './shared';

export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

const GEMINI_MAX_RETRIES = 2;
const GEMINI_RETRY_BASE_DELAY_MS = 1_000;
const GEMINI_MAX_RETRY_DELAY_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 503]);

export interface GeminiAdapterOptions {
  sleepImpl?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function computeRetryDelayMs(response: Response, attempt: number): number {
  const retryAfterRaw = response.headers.get('retry-after')?.trim();
  if (retryAfterRaw) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1_000), GEMINI_MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(GEMINI_RETRY_BASE_DELAY_MS * 2 ** attempt, GEMINI_MAX_RETRY_DELAY_MS);
}

interface GeminiPart {
  text?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
  error?: {
    message?: string;
  };
}

function buildGeminiUrl(endpointUrl: string | undefined, modelName: string): string {
  const base = (endpointUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, '');
  if (base.endsWith(':generateContent')) {
    return base;
  }
  return `${base}/models/${encodeURIComponent(modelName)}:generateContent`;
}

export function createGeminiAdapter(
  config: AppSettings['aiHelper'],
  fetchImpl?: typeof fetch,
  options?: GeminiAdapterOptions,
): AiProviderAdapter {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) {
    throw new AiServiceError(
      'MISSING_CONFIG',
      'Veuillez renseigner votre clé API Gemini dans les Paramètres avant de lancer une analyse.',
    );
  }

  const modelName = config.modelName?.trim() || DEFAULT_GEMINI_MODEL;
  const url = buildGeminiUrl(config.endpointUrl, modelName);
  const fetchFn = resolveFetch(fetchImpl);
  const sleepFn = options?.sleepImpl ?? defaultSleep;

  async function callGenerateContent(
    systemPrompt: string,
    userParts: GeminiPart[],
  ): Promise<string> {
    const requestInit: RequestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey!,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: userParts,
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    };

    let response: Response | undefined;
    for (let attempt = 0; attempt <= GEMINI_MAX_RETRIES; attempt += 1) {
      try {
        response = await fetchFn(url, requestInit);
      } catch (error) {
        throw new AiServiceError(
          'NETWORK_ERROR',
          "Impossible de joindre l'API Gemini. Veuillez vérifier votre connexion Internet.",
          { cause: error },
        );
      }

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < GEMINI_MAX_RETRIES) {
        const delayMs = computeRetryDelayMs(response, attempt);
        await sleepFn(delayMs);
        continue;
      }

      break;
    }

    if (!response) {
      throw new AiServiceError(
        'NETWORK_ERROR',
        "Impossible de joindre l'API Gemini. Veuillez vérifier votre connexion Internet.",
      );
    }

    if (!response.ok) {
      let providerDetail = '';
      try {
        const errJson = (await response.json()) as GeminiGenerateContentResponse;
        if (errJson.error?.message) {
          providerDetail = ` (${errJson.error.message})`;
        }
      } catch {
        // Ignore non-JSON error body.
      }

      if (response.status === 503) {
        throw new AiServiceError(
          'PROVIDER_ERROR',
          `Le modèle Gemini « ${modelName} » est temporairement surchargé (HTTP 503)${providerDetail}. Veuillez réessayer dans quelques secondes ou choisir un modèle plus léger (par exemple gemini-2.5-flash-lite) dans les Paramètres.`,
          { status: response.status },
        );
      }

      if (response.status === 429) {
        throw new AiServiceError(
          'PROVIDER_ERROR',
          `Limite de requêtes de l'API Gemini atteinte (HTTP 429)${providerDetail}. Veuillez patienter quelques instants avant de réessayer.`,
          { status: response.status },
        );
      }

      throw new AiServiceError(
        'PROVIDER_ERROR',
        `Erreur de l'API Gemini (HTTP ${response.status})${providerDetail}.`,
        { status: response.status },
      );
    }

    let data: GeminiGenerateContentResponse;
    try {
      data = (await response.json()) as GeminiGenerateContentResponse;
    } catch (error) {
      throw new AiServiceError(
        'INVALID_RESPONSE',
        "La réponse de l'API Gemini n'est pas un document JSON valide.",
        { cause: error },
      );
    }

    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('')
      .trim();

    if (!text) {
      throw new AiServiceError(
        'INVALID_RESPONSE',
        "L'API Gemini n'a retourné aucun contenu exploitable.",
      );
    }

    return text;
  }

  return {
    async extractFromTextOrFile(input: ExtractReportInput): Promise<ExtractionProposal> {
      const hasText = Boolean(input.text && input.text.trim().length > 0);
      const hasFile = Boolean(input.fileBase64 && input.fileBase64.trim().length > 0);

      if (!hasText && !hasFile) {
        throw new AiServiceError(
          'EMPTY_INPUT',
          'Veuillez fournir un texte ou un fichier (PDF ou image) à analyser.',
        );
      }

      const parts: GeminiPart[] = [{ text: buildExtractionUserPromptFr(input) }];

      if (hasFile && input.fileBase64) {
        const mimeType = input.mimeType?.trim() || 'application/pdf';
        parts.push({
          inlineData: {
            mimeType,
            data: stripBase64DataUrlPrefix(input.fileBase64),
          },
        });
      }

      const rawText = await callGenerateContent(EXTRACTION_SYSTEM_PROMPT_FR, parts);
      const parsed = extractJsonObjectFromText(rawText);
      return normalizeExtractionProposal(parsed);
    },

    async answerFromWikiContext(
      questionFr: string,
      contextSnippets: WikiContextSnippet[],
    ): Promise<WikiQaResponse> {
      const prompt = buildWikiQaUserPromptFr(questionFr, contextSnippets);
      const rawText = await callGenerateContent(WIKI_QA_SYSTEM_PROMPT_FR, [{ text: prompt }]);
      const parsed = extractJsonObjectFromText(rawText);
      return normalizeWikiQaResponse(parsed, contextSnippets);
    },
  };
}
