import type { PublicCustomProvider, ResolvedCustomProvider } from "@/lib/user-settings";

type OpenAIModelsResponse = {
  data?: Array<{ id?: string }>;
};

type OpenAICompatibleModelsResponse = {
  data?: Array<{
    id?: string;
    name?: string;
    object?: string;
    context_length?: number;
    max_context_length?: number;
  }>;
};

export type ModelProvider = "openai" | "lmstudio" | "custom";

export function normalizeProviderBaseUrl(value: string): string | null {
  try {
    return new URL(value.trim()).href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export interface AvailableModel {
  id: string;
  name: string;
  provider: ModelProvider;
  providerId?: string | null;
  providerName?: string | null;
  remoteModelId?: string | null;
  contextWindow: number | null;
  baseUrl?: string | null;
  description?: string | null;
}

export type ModelProviderStatus = "ok" | "unavailable";

export interface ProviderCatalog {
  providerId: string;
  providerName: string;
  provider: ModelProvider;
  status: ModelProviderStatus;
  models: AvailableModel[];
}

export interface UserModelCatalog {
  models: AvailableModel[];
  providers: ProviderCatalog[];
  selectedModelId: string | null;
  lmstudioBaseUrl: string | null;
  hasOpenAIKey: boolean;
  customProviders: PublicCustomProvider[];
}

const DEFAULT_MODEL_CATALOG_TIMEOUT_MS = 4000;

export function getModelCatalogTimeoutMs(): number {
  const raw = Number(process.env.MODEL_CATALOG_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MODEL_CATALOG_TIMEOUT_MS;
}

export const DEFAULT_CHAT_MODEL_ID = "gpt-5.4-mini";

export const MISSING_LM_STUDIO_URL =
  "Enter the LM Studio base URL in Settings or select a model from another provider.";

export function parseCustomModelId(
  modelId: string,
): { providerId: string; remoteModelId: string } | null {
  const match = /^custom:([^:]+):(.+)$/.exec(modelId);
  return match ? { providerId: match[1], remoteModelId: match[2] } : null;
}

// Removing the URL does not change the editor's choice of provider.
export function isLmStudioSelected(
  modelId: string | null | undefined,
  lmstudioModelId: string | null | undefined,
): boolean {
  const id = modelId || DEFAULT_CHAT_MODEL_ID;
  return id === lmstudioModelId && !parseCustomModelId(id);
}

export interface SelectedModelSummary {
  id: string;
  name: string;
  providerName: string;
}

// Stable chat model IDs from https://developers.openai.com/api/docs/models
const LATEST_OPENAI_MODELS = [
  {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    description: "For complex reasoning, coding, and multi-step projects.",
    contextWindow: 1_050_000,
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    description: "For everyday coding and workflows that use tools.",
    contextWindow: 1_050_000,
  },
  {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    description: "For interpreting images and drafting or revising text.",
    contextWindow: 1_050_000,
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    description: "For focused tasks where cost and throughput matter.",
    contextWindow: 1_050_000,
  },
];

// Keep names and context limits for existing saved selections.
const KNOWN_OPENAI_MODELS = [
  ...LATEST_OPENAI_MODELS,
  { id: "gpt-5.5", name: "GPT-5.5", contextWindow: 1_050_000 },
  { id: "gpt-5.4", name: "GPT-5.4", contextWindow: 1_050_000 },
  { id: "gpt-5.4-mini", name: "GPT-5.4 mini", contextWindow: 400_000 },
];

function normalizeModelId(id: string): string {
  return id.trim();
}

export function getModelContextWindowHint(id: string, provider: ModelProvider): number | null {
  const normalized = id.toLowerCase();
  if (provider === "openai") {
    const knownWindow = getOpenAIModelContextWindowHint(normalized);
    if (knownWindow !== null) return knownWindow;
  }

  const hints: Array<[RegExp, number]> = [
    [/gpt-5/, 400000],
    [/gpt-4\.1/, 1000000],
    [/gpt-4o/, 128000],
    [/gpt-4/, 128000],
    [/o1/, 200000],
    [/o3/, 200000],
    [/o4/, 200000],
  ];

  for (const [pattern, contextWindow] of hints) {
    if (pattern.test(normalized)) {
      return contextWindow;
    }
  }

  return null;
}

export function getOpenAIModelContextWindowHint(id: string): number | null {
  const normalized = normalizeModelId(id);
  return KNOWN_OPENAI_MODELS.find((model) => model.id === normalized)?.contextWindow ?? null;
}

function buildDisplayName(id: string): string {
  return id.replaceAll("-", " ");
}

export function getSelectedModelSummary({
  customProviders = [],
  lmstudioModelId,
  modelId,
}: {
  customProviders?: Pick<PublicCustomProvider, "displayName" | "id">[];
  lmstudioBaseUrl?: string | null;
  lmstudioModelId?: string | null;
  modelId?: string | null;
}): SelectedModelSummary {
  const id = normalizeModelId(modelId || DEFAULT_CHAT_MODEL_ID);
  const customModelMatch = parseCustomModelId(id);
  if (customModelMatch) {
    const { providerId, remoteModelId } = customModelMatch;
    const provider = customProviders.find((entry) => entry.id === providerId);

    return {
      id,
      name: buildDisplayName(remoteModelId),
      providerName: provider?.displayName ?? "Custom",
    };
  }

  if (isLmStudioSelected(id, lmstudioModelId)) {
    return { id, name: buildDisplayName(id), providerName: "LM Studio" };
  }

  const openAIModel = KNOWN_OPENAI_MODELS.find((model) => model.id === id);
  return {
    id,
    name: openAIModel?.name ?? buildDisplayName(id),
    providerName: "OpenAI",
  };
}

type LmStudioModelCandidate = {
  id: string;
  name: string;
  provider: "lmstudio" | "custom";
  providerId: string;
  providerName: string;
  remoteModelId: string;
  contextWindow: number | null;
  baseUrl: string;
} | null;

type OpenAICompatibleProviderConfig = {
  apiKey?: string | null;
  baseUrl: string;
  displayName: string;
  id: string;
  provider: "lmstudio" | "custom";
};

async function fetchJson<T>(
  url: string,
  init: Omit<RequestInit, "signal"> & { signal: AbortSignal },
): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`Failed to fetch models from ${url}`);
  }
  return response.json() as Promise<T>;
}

export async function fetchOpenAIModels(
  apiKey: string,
  signal?: AbortSignal,
): Promise<AvailableModel[]> {
  const json = await fetchJson<OpenAIModelsResponse>("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: signal ?? AbortSignal.timeout(getModelCatalogTimeoutMs()),
  });

  const rawModels = Array.isArray(json?.data)
    ? json.data
    : [];

  const availableModelIds = new Set(
    rawModels
      .map((entry) => entry.id?.trim())
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .map((id) => normalizeModelId(id).toLowerCase()),
  );

  return LATEST_OPENAI_MODELS
    .filter((model) => availableModelIds.has(model.id))
    .map((model) => ({
      id: model.id,
      name: model.name,
      provider: "openai" as const,
      providerId: "openai",
      providerName: "OpenAI",
      remoteModelId: model.id,
      contextWindow: model.contextWindow,
      description: model.description,
    }));
}

export async function listOpenAIModels(
  apiKey: string,
): Promise<AvailableModel[]> {
  if (!apiKey) {
    return [];
  }

  try {
    return await fetchOpenAIModels(apiKey);
  } catch {
    return [];
  }
}

export async function listLmStudioModels(
  baseUrl: string,
): Promise<AvailableModel[]> {
  if (!baseUrl) {
    return [];
  }

  return listOpenAICompatibleModels({
    baseUrl,
    displayName: "LM Studio",
    id: "lmstudio",
    provider: "lmstudio",
  });
}

export async function listCustomProviderModels(
  providers: ResolvedCustomProvider[],
): Promise<AvailableModel[]> {
  const providerModels = await Promise.all(
    providers.map((provider) =>
      listOpenAICompatibleModels({
        apiKey: provider.apiKey,
        baseUrl: provider.baseUrl,
        displayName: provider.displayName,
        id: provider.id,
        provider: "custom",
      }),
    ),
  );

  return providerModels.flat().sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchOpenAICompatibleModels(
  providerConfig: OpenAICompatibleProviderConfig,
  signal?: AbortSignal,
): Promise<AvailableModel[]> {
  const { apiKey, baseUrl, displayName, id: providerId, provider } = providerConfig;
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, "");

  const json = await fetchJson<OpenAICompatibleModelsResponse>(
    `${normalizedBaseUrl}/models`,
    {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: signal ?? AbortSignal.timeout(getModelCatalogTimeoutMs()),
    },
  );
  const rawModels = Array.isArray(json?.data) ? json.data : [];

  return rawModels
    .map<LmStudioModelCandidate>((entry) => {
      const id = entry.id?.trim();
      if (!id) {
        return null;
      }
      const remoteModelId = normalizeModelId(id);

      return {
        id:
          provider === "custom"
            ? `custom:${providerId}:${remoteModelId}`
            : remoteModelId,
        name: entry.name?.trim() || buildDisplayName(id),
        provider,
        providerId,
        providerName: displayName,
        remoteModelId,
        contextWindow:
          entry.context_length ??
          entry.max_context_length ??
          getModelContextWindowHint(id, provider),
        baseUrl: normalizedBaseUrl,
      };
    })
    .filter((model): model is Exclude<LmStudioModelCandidate, null> => model !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function listOpenAICompatibleModels(
  providerConfig: OpenAICompatibleProviderConfig,
): Promise<AvailableModel[]> {
  try {
    return await fetchOpenAICompatibleModels(providerConfig);
  } catch {
    return [];
  }
}

export function getModelContextWindowLabel(
  contextWindow: number | null,
): string {
  if (!contextWindow) {
    return "Context window unknown";
  }

  return `Context window ${contextWindow.toLocaleString("en-US")} tokens`;
}

export function getModelContextWindowShortLabel(
  contextWindow: number | null,
): string {
  if (!contextWindow) {
    return "Context unknown";
  }

  if (contextWindow >= 1_000_000) {
    return `${Number((contextWindow / 1_000_000).toFixed(2))}M ctx`;
  }

  if (contextWindow >= 1_000) {
    return `${Math.round(contextWindow / 1_000)}k ctx`;
  }

  return `${contextWindow} ctx`;
}
