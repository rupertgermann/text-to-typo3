import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { getEnv } from "@/lib/env";
import {
  DEFAULT_CHAT_MODEL_ID,
  getModelContextWindowHint,
  isLmStudioSelected,
  MISSING_LM_STUDIO_URL,
  parseCustomModelId,
  type ModelProvider,
} from "@/lib/models";
import type {
  ResolvedCustomProvider,
  ResolvedUserSettings,
} from "@/lib/user-settings";

export class ChatProviderResolutionError extends Error {
  constructor(message: string, readonly code?: "missing_lm_studio_url") {
    super(message);
    this.name = "ChatProviderResolutionError";
  }
}

export interface ChatProviderResolution {
  configuredModelId: string;
  contextWindow: number | null;
  isChatCompletionsPath: boolean;
  model: LanguageModel;
  modelId: string;
  provider: ReturnType<typeof createOpenAI>;
  providerKind: ModelProvider;
}

export function resolveCustomProviderSelection(
  modelId: string,
  providers: ResolvedCustomProvider[],
): { provider: ResolvedCustomProvider; remoteModelId: string } | null {
  const parsed = parseCustomModelId(modelId);
  if (!parsed) {
    return null;
  }

  const provider = providers.find((entry) => entry.id === parsed.providerId);
  return provider ? { provider, remoteModelId: parsed.remoteModelId } : null;
}

const MODEL_REQUEST_TIMEOUT_MS = 5 * 60_000;

function interruptibleProvider(signal?: AbortSignal): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    async transformParams({ params }) {
      // Cancel only the provider request, leaving SDK tool execution independent.
      return {
        ...params,
        abortSignal: AbortSignal.any([
          AbortSignal.timeout(MODEL_REQUEST_TIMEOUT_MS),
          signal,
          params.abortSignal,
        ].filter((source) => source !== undefined)),
      };
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      const reader = result.stream.getReader();
      return {
        ...result,
        stream: new ReadableStream({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            } catch (error) {
              // A rejected stream would tear down the SDK's parallel tool-result
              // stream. An error part lets it drain already-dispatched writes.
              controller.enqueue({ type: "error", error });
              controller.close();
            }
          },
          cancel: (reason) => reader.cancel(reason),
        }),
      };
    },
  };
}

export function resolveChatProvider({
  envOpenAiApiKey = getEnv().OPENAI_API_KEY,
  settings,
  signal,
}: {
  envOpenAiApiKey?: string | null;
  settings: ResolvedUserSettings;
  signal?: AbortSignal;
}): ChatProviderResolution {
  const configuredModelId = settings.modelId || DEFAULT_CHAT_MODEL_ID;
  const parsedCustomModel = parseCustomModelId(configuredModelId);
  const selectedCustomProvider = resolveCustomProviderSelection(
    configuredModelId,
    settings.customProviders,
  );

  if (parsedCustomModel && !selectedCustomProvider) {
    throw new ChatProviderResolutionError(
      "The selected custom provider is no longer configured.",
    );
  }

  const useCustomProvider = Boolean(selectedCustomProvider);
  const useLmStudio = isLmStudioSelected(configuredModelId, settings.lmstudioModelId);
  if (useLmStudio && !settings.lmstudioBaseUrl?.trim()) {
    throw new ChatProviderResolutionError(MISSING_LM_STUDIO_URL, "missing_lm_studio_url");
  }
  const modelId = selectedCustomProvider?.remoteModelId ?? configuredModelId;
  const openAiApiKey =
    settings.openAiApiKey || envOpenAiApiKey || process.env.OPENAI_API_KEY;

  if (!useLmStudio && !useCustomProvider && !openAiApiKey) {
    throw new ChatProviderResolutionError(
      "Missing OpenAI API key. Add one in settings or .env.local.",
    );
  }

  const provider = createOpenAI({
    apiKey: useCustomProvider
      ? selectedCustomProvider?.provider.apiKey || "custom-provider"
      : useLmStudio
        ? "lm-studio"
        : openAiApiKey,
    baseURL: useCustomProvider
      ? selectedCustomProvider?.provider.baseUrl
      : useLmStudio
        ? settings.lmstudioBaseUrl || undefined
        : undefined,
  });
  const providerKind = useCustomProvider ? "custom" : useLmStudio ? "lmstudio" : "openai";
  const isChatCompletionsPath = providerKind !== "openai";
  const model = isChatCompletionsPath
    ? provider.chat(modelId)
    : provider.responses(modelId);

  return {
    configuredModelId,
    contextWindow:
      settings.modelContextWindow ?? getModelContextWindowHint(modelId, providerKind),
    isChatCompletionsPath,
    model: wrapLanguageModel({ model, middleware: interruptibleProvider(signal) }),
    modelId,
    provider,
    providerKind,
  };
}
