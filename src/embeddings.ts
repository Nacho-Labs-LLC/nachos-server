import { Embedder, type EmbeddingProvider } from '@nacho-labs/nachos-embeddings';

export class EmbeddingBusyError extends Error {}

/** Single-flight initialization; a rejected attempt is evicted, not cached forever.
 * A short failure cooldown prevents readiness probes from spinning model loads. */
export function createEmbedderLoader(factory: () => EmbeddingProvider, retryMs = 1000) {
  let pending: Promise<EmbeddingProvider> | undefined;
  let retryAt = 0;
  let failure: unknown;
  return () => {
    if (!pending) {
      if (Date.now() < retryAt) return Promise.reject(failure);
      pending = Promise.resolve().then(async () => {
        const provider = factory();
        await provider.init();
        return provider;
      }).catch((err: unknown) => {
        pending = undefined;
        retryAt = Date.now() + retryMs;
        failure = err;
        throw err;
      });
    }
    return pending;
  };
}

/** One inference at a time, at most eight waiting jobs; no unbounded promise queue. */
export class EmbeddingGate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly concurrency = 1, private readonly capacity = 8) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      if (this.waiting.length >= this.capacity) throw new EmbeddingBusyError('embedding queue full');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try { return await work(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

let load: ReturnType<typeof createEmbedderLoader> | undefined;
const gate = new EmbeddingGate();
// Preserve the existing optional provider seam: the first caller selects the
// process-wide provider; subsequent callers share it, including initialization.
export function getEmbedder(provider?: EmbeddingProvider): Promise<EmbeddingProvider> {
  load ??= createEmbedderLoader(() => provider ?? new Embedder());
  return load();
}
export async function embedDocument(text: string): Promise<number[]> {
  return gate.run(async () => (await getEmbedder()).embed(text, { type: 'document' }));
}
export async function embedQuery(text: string): Promise<number[]> {
  return gate.run(async () => (await getEmbedder()).embed(text, { type: 'query' }));
}
export function toPgVectorLiteral(vec: number[]): string { return `[${vec.join(',')}]`; }
