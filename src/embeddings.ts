import { Embedder, type EmbeddingProvider } from '@nacho-labs/nachos-embeddings';

/**
 * Embedding layer for nachos-server. Local Transformers.js by default (Decision 1
 * in the design doc: "configurable, default local"); pass a custom
 * `EmbeddingProvider` (e.g. BedrockProvider from
 * @nacho-labs/nachos-embeddings/bedrock) for a remote model instead.
 *
 * One Embedder instance is shared process-wide — init() downloads/loads the
 * model once, not per request.
 */
let sharedProvider: EmbeddingProvider | undefined;

export async function getEmbedder(provider?: EmbeddingProvider): Promise<EmbeddingProvider> {
  if (sharedProvider) return sharedProvider;
  sharedProvider = provider ?? new Embedder();
  await sharedProvider.init();
  return sharedProvider;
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
