import type { AiProvider, AiTool, ContextSource } from './types';

type Listener = () => void;

class Keyed<T> {
  protected items = new Map<string, T>();
  private listeners = new Set<Listener>();
  constructor(private readonly keyOf: (t: T) => string, private readonly what: string) {}

  protected add(item: T): () => void {
    const k = this.keyOf(item);
    if (this.items.has(k)) throw new Error(`${this.what} "${k}" is already registered`);
    this.items.set(k, item);
    this.emit();
    return () => void this.remove(k);
  }
  protected remove(k: string): T | undefined {
    const it = this.items.get(k);
    if (it && this.items.delete(k)) this.emit();
    return it;
  }
  get(k: string): T | undefined { return this.items.get(k); }
  list(): T[] { return [...this.items.values()]; }
  get size(): number { return this.items.size; }
  /** Notified when entries are added or removed. Returns the unsubscribe function. */
  subscribe(l: Listener): () => void { this.listeners.add(l); return () => void this.listeners.delete(l); }
  get listenerCount(): number { return this.listeners.size; }
  private emit(): void { for (const l of [...this.listeners]) { try { l(); } catch { /* a listener must not break registration */ } } }
}

/** Providers in registration order. Unregistering disposes the provider (processes, listeners). */
export class ProviderRegistry extends Keyed<AiProvider> {
  constructor() { super((p) => p.id, 'AI provider'); }
  register(p: AiProvider): () => void { return this.add(p); }
  async unregister(id: string): Promise<void> {
    const p = this.remove(id);
    if (p) await p.dispose().catch(() => undefined);
  }
  async disposeAll(): Promise<void> {
    await Promise.all(this.list().map((p) => this.unregister(p.id)));
  }
}

export class ContextSourceRegistry extends Keyed<ContextSource> {
  constructor() { super((s) => s.id, 'context source'); }
  register(s: ContextSource): () => void { return this.add(s); }
  unregister(id: string): void { this.remove(id); }
}

export class ToolRegistry extends Keyed<AiTool> {
  constructor() { super((t) => t.name, 'AI tool'); }
  register(t: AiTool): () => void { return this.add(t); }
  unregister(name: string): void { this.remove(name); }
}
