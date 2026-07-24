import os from "node:os";
import path from "node:path";
import type { OpenClawPluginApi, PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import { isSecretRef } from "openclaw/plugin-sdk/secret-input";
import { resolveSecretRefValues } from "openclaw/plugin-sdk/secret-ref-runtime";
import type { PaperlessClientHandle } from "../client.js";
import { EMBEDDING_PROVIDER_ID, EmbeddingProviderHandle } from "./embedding-provider.js";
import { searchSemantic } from "./search.js";
import { SemanticIndexStore } from "./store.js";
import { runIncrementalSync } from "./sync.js";
import type { IndexIdentity, SemanticMatch, SemanticSearchConfig } from "./types.js";
import { DEFAULT_SEMANTIC_SEARCH_CONFIG, identitiesMatch } from "./types.js";

export type SemanticSearchPluginConfig = {
  enabled?: boolean;
  indexPath?: string;
  // Gemini's embeddings API is called directly over HTTP -- these only
  // tune which model/key to use, not a provider/registry choice.
  embedding?: {
    modelPath?: string;
    // Plain string or a SecretRef object, same shape/resolution path as
    // index.ts's top-level apiToken -- see resolveApiKey below.
    apiKey?: unknown;
  };
};

// Mirrors index.ts's resolveApiToken (same SecretRef-or-plain-string
// shape, same resolution libraries), but tolerant rather than throwing:
// apiToken is a required field with no sensible "unset" behavior, whereas
// a missing/unresolvable embedding.apiKey just means the semantic backend
// stays unavailable (fail open) rather than a configuration error worth
// failing plugin setup over.
async function resolveApiKey(api: OpenClawPluginApi, value: unknown): Promise<string | undefined> {
  if (value === undefined) return undefined;
  if (!isSecretRef(value)) {
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  // TEMPORARY diagnostic: bound the SecretRef resolution call with a timeout
  // so a hang (vs. a throw vs. a clean resolve) is distinguishable in logs.
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error("[diag] resolveSecretRefValues timed out after 10s")),
      10_000,
    ),
  );
  const resolved = await Promise.race([
    resolveSecretRefValues([value], { config: api.config }),
    timeout,
  ]);
  const [resolvedValue] = resolved.values();
  return typeof resolvedValue === "string" && resolvedValue.length > 0 ? resolvedValue : undefined;
}

export type SemanticSearchHandle = {
  // False whenever the semantic backend couldn't come up for any reason
  // (disabled by config, no embedding.apiKey configured, Node runtime
  // without node:sqlite, sqlite-vec failed to load, ...). `search` still
  // exists and is always safe to call -- it just always resolves to `[]`,
  // which is exactly the pre-existing stub behavior
  // paperless_search_documents already tolerates.
  available: boolean;
  search: (searchTerm: string | undefined, limit: number) => Promise<SemanticMatch[]>;
  dispose: () => Promise<void>;
};

function unavailableHandle(): SemanticSearchHandle {
  return {
    available: false,
    search: async () => [],
    dispose: async () => {},
  };
}

function resolveConfig(raw: SemanticSearchPluginConfig | undefined): SemanticSearchConfig {
  const indexPath =
    raw?.indexPath ??
    path.join(os.homedir(), ".openclaw", "plugins", "paperless-ngx", "semantic-index.db");
  return {
    ...DEFAULT_SEMANTIC_SEARCH_CONFIG,
    enabled: raw?.enabled ?? DEFAULT_SEMANTIC_SEARCH_CONFIG.enabled,
    indexPath,
    model: raw?.embedding?.modelPath ?? DEFAULT_SEMANTIC_SEARCH_CONFIG.model,
  };
}

function candidateIdentity(config: SemanticSearchConfig): IndexIdentity {
  return {
    providerId: EMBEDDING_PROVIDER_ID,
    model: config.model,
    dimensions: config.dimensions,
    chunkTokens: config.chunkTokens,
    chunkOverlap: config.chunkOverlap,
  };
}

// Builds the semantic-search backend the same way index.ts builds the
// paperless client handle: register() stays synchronous, this kicks off
// async setup without awaiting it, and hands back a promise every tool
// execute() can await once and reuse. `clientHandlePromise` is the same
// promise threaded into the paperless tools -- sync needs the paperless
// client too, so setup here waits on it internally rather than duplicating
// client construction.
export function createSemanticSearchHandle(
  api: OpenClawPluginApi,
  clientHandlePromise: Promise<PaperlessClientHandle>,
): Promise<SemanticSearchHandle> {
  const rawConfig = (
    api.pluginConfig as { semanticSearch?: SemanticSearchPluginConfig } | undefined
  )?.semanticSearch;
  const config = resolveConfig(rawConfig);
  // Falls back to a no-op logger rather than assuming api.logger is always
  // set -- register() must never throw or produce an unhandled rejection
  // just because logging is unavailable in whatever hosted this plugin.
  const logger: PluginLogger = api.logger ?? {
    info: () => {},
    warn: () => {},
    error: () => {},
  };

  // TEMPORARY diagnostic logging -- pin down exactly where live setup
  // stalls/fails silently before removing. Never logs the actual key.
  logger.warn(
    `semantic search: [diag] createSemanticSearchHandle called, enabled=${config.enabled}, ` +
      `hasEmbeddingBlock=${rawConfig?.embedding !== undefined}, ` +
      `hasApiKeyField=${rawConfig?.embedding?.apiKey !== undefined}`,
  );

  if (!config.enabled) {
    logger.warn("semantic search: [diag] disabled by config, returning unavailable");
    return Promise.resolve(unavailableHandle());
  }

  return setup(api, clientHandlePromise, config, rawConfig?.embedding?.apiKey, logger).catch(
    (err) => {
      logger.warn(
        `semantic search: setup failed, falling back to lexical-only search: ${describe(err)}`,
      );
      return unavailableHandle();
    },
  );
}

async function setup(
  api: OpenClawPluginApi,
  clientHandlePromise: Promise<PaperlessClientHandle>,
  config: SemanticSearchConfig,
  rawApiKey: unknown,
  logger: PluginLogger,
): Promise<SemanticSearchHandle> {
  logger.warn("semantic search: [diag] setup() entered, resolving apiKey...");

  // Checked before touching the filesystem at all: without a key there's
  // nothing this backend can do, so there's no reason to create the index
  // file/directory for a user who hasn't configured Gemini access yet.
  const apiKey = await resolveApiKey(api, rawApiKey);
  logger.warn(`semantic search: [diag] apiKey resolved, present=${!!apiKey}`);
  if (!apiKey) {
    logger.warn(
      "semantic search: no semanticSearch.embedding.apiKey configured, falling back to lexical-only search",
    );
    return unavailableHandle();
  }

  logger.warn("semantic search: [diag] opening store...");
  const opened = await SemanticIndexStore.open(config.indexPath, config.dimensions);
  logger.warn(`semantic search: [diag] store open result, available=${opened.available}`);
  if (!opened.available) {
    logger.warn(
      `semantic search: index unavailable, falling back to lexical-only search: ${opened.reason}`,
    );
    return unavailableHandle();
  }
  const { store } = opened;

  const embeddingProvider = new EmbeddingProviderHandle({
    apiKey,
    model: config.model,
    dimensions: config.dimensions,
    logger,
  });

  const identity = candidateIdentity(config);
  const storedIdentity = store.getIdentity();
  if (!storedIdentity || !identitiesMatch(storedIdentity, identity)) {
    logger.info?.(
      storedIdentity
        ? "semantic search: embedding/chunking config changed, rebuilding index from scratch"
        : "semantic search: no existing index, starting a fresh backfill",
    );
    store.rebuild(identity);
  }

  let syncInFlight = false;
  const runSyncPass = async () => {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      const { client } = await clientHandlePromise;
      const summary = await runIncrementalSync({
        client,
        store,
        embeddingProvider,
        config,
        logger,
      });
      logger.info?.(
        `semantic search: sync pass complete (processed=${summary.processed}, ` +
          `skipped=${summary.skippedUnchanged}, failed=${summary.failed})`,
      );
    } catch (err) {
      logger.warn(`semantic search: sync pass failed: ${describe(err)}`);
    } finally {
      syncInFlight = false;
    }
  };

  // Kick off an initial pass in the background rather than blocking tool
  // registration on a full backfill -- the first search after plugin load
  // may simply find nothing semantic yet, which is no worse than the
  // lexical-only behavior this replaces.
  void runSyncPass();

  const interval = setInterval(() => void runSyncPass(), config.syncIntervalMs);
  interval.unref?.();

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    clearInterval(interval);
    await embeddingProvider.dispose();
    store.close();
  };

  api.lifecycle.registerRuntimeLifecycle({
    id: "paperless-ngx-semantic-search",
    description: "Closes the semantic search index and unloads the embedding provider on shutdown.",
    cleanup: () => dispose(),
  });

  return {
    available: true,
    search: (searchTerm, limit) =>
      searchSemantic(
        { store, embeddingProvider, queryTimeoutMs: config.queryTimeoutMs, logger },
        searchTerm,
        limit,
      ),
    dispose,
  };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
