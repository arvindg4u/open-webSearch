interface CircuitState {
    failures: number;
    openUntil: number;
}

/**
 * Per-engine circuit breaker, held in module memory.
 *
 * It previously used KV, which wrote on EVERY successful call — 3-5 writes per
 * search against KV's ~1,000 writes/day free tier. That is the wrong tool: a
 * breaker is ephemeral, best-effort health state, not durable data. An isolate
 * normally serves many requests, so an in-memory breaker still saves the upstream
 * from a rate-limited engine for the duration of the isolate; the worst case on a
 * cold isolate is one set of probing requests, which the engine timeout covers.
 */
const state = new Map<string, CircuitState>();

export class CircuitBreaker {
    private readonly threshold: number;
    private readonly cooldownSeconds: number;

    // Plain fields, not TypeScript parameter properties: Node's strip-only TS
    // loader (used by `node --test`) rejects parameter properties.
    constructor(threshold = 3, cooldownSeconds = 60) {
        this.threshold = threshold;
        this.cooldownSeconds = cooldownSeconds;
    }

    isOpen(engine: string): boolean {
        const entry = state.get(engine);
        return Boolean(entry && entry.openUntil > Date.now());
    }

    recordSuccess(engine: string): void {
        // Only touch the map when there is something to clear, so a healthy
        // engine does no work at all.
        if (state.has(engine)) {
            state.delete(engine);
        }
    }

    recordFailure(engine: string): void {
        const previous = state.get(engine);
        const failures = (previous?.failures ?? 0) + 1;
        const openUntil = failures >= this.threshold ? Date.now() + this.cooldownSeconds * 1000 : 0;
        state.set(engine, { failures, openUntil });
    }

    /** Test seam: drop all breaker state. */
    static reset(): void {
        state.clear();
    }
}
