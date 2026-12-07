import { Embedder, type EmbeddingProvider } from '@nacho-labs/nachos-embeddings';

/**
 * Embedding layer for nachos-server. Local Transformers.js by default (Decision 1
 * in the design doc: "configurable, default local"); pass a custom
 * `EmbeddingProvider` (e.g. BedrockProvider from
 * @nacho-labs/nachos-embeddings/bedrock) for a remote model instead.
 *
 * One Embedder instance is shared process-wide — init() downloads/loads the
 * model once, not per request.
 *
 * Memoizes the IN-FLIGHT PROMISE, not the resolved instance. Memoizing the
 * instance itself (assigned before `await init()` resolves) is a real race:
 * a second concurrent call sees the variable already truthy and returns an
 * object whose init() hasn't finished, so its first embed() throws "Embedder
 * not initialized." Caught live against the production docker-compose stack
 * (Dec 2026) when a slow first request (cold model load) overlapped a retry.
 */
let sharedProviderPromise: Promise<EmbeddingProvider> | undefined;

export async function getEmbedder(provider?: EmbeddingProvider): Promise<EmbeddingProvider> {
  if (!sharedProviderPromise) {
    sharedProviderPromise = (async () => {
      const p = provider ?? new Embedder();
      await p.init();
      return p;
    })();
  }
  return sharedProviderPromise;
}

export async function embedDocument(text: string): Promise<number[]> {
  const embedder = await getEmbedder();
  return embedder.embed(text, { type: 'document' });
}

export async function embedQuery(text: string): Promise<number[]> {
  const embedder = await getEmbedder();
  return embedder.embed(text, { type: 'query' });
}

/** pgvector wants `[0.1,0.2,...]` literal syntax, not a JS array passed as a param type pg doesn't know. */
export function toPgVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`;
}
