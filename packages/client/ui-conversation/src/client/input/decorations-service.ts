/**
 * InputDecorations (`ctx.inputDecorations`): the root registry of composer
 * draft-range and ghost providers. Registration is the whole public face; the
 * live roster and its change notification stay package-internal because the
 * composer runtimes subscribe to them directly.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { notifySubscribers } from '@deepseek-ai/dsh-client-store'
import type {
  InputDecorationProvider, InputDecorationsContract,
} from '../contract/input-decorations.ts'

/** Package-internal registry face read by every composer runtime. */
export interface InputDecorationRegistry {
  /**
   * Live providers in registration order.
   * @returns the current roster (a stable array mutated in place).
   */
  providers(): readonly InputDecorationProvider[]
  /**
   * Observe roster changes (registration and disposal).
   * @param listener - called after every roster change.
   * @returns the unregister disposer.
   */
  observe(listener: () => void): () => void
}

/** All mutable service state in one holder (cordis wraps `this` in a caller-ctx proxy). */
interface LiveState {
  readonly providers: InputDecorationProvider[]
  readonly listeners: Set<() => void>
}

/** The `ctx.inputDecorations` provider registry. */
export class InputDecorations extends Service implements InputDecorationsContract, InputDecorationRegistry {
  private readonly live: LiveState = { providers: [], listeners: new Set() }

  /**
   * @param ctx - owning root context (the service registers itself as `inputDecorations`).
   */
  constructor(ctx: Context) {
    super(ctx, 'inputDecorations')
  }

  /**
   * Register one decoration provider. Runtimes repaint on the roster change, so
   * a provider mounted after the composer still decorates the live draft.
   * @param provider - range and ghost source consulted on every draft snapshot.
   * @returns the disposer (idempotent; callers wrap registration in ctx.effect).
   */
  register(provider: InputDecorationProvider): () => void {
    this.live.providers.push(provider)
    this.notify()
    let active = true
    return () => {
      if (!active) return
      active = false
      const at = this.live.providers.indexOf(provider)
      if (at < 0) return
      this.live.providers.splice(at, 1)
      this.notify()
    }
  }

  /**
   * Repaint every mounted composer with the current draft and providers.
   * Text, revision and undo history stay untouched.
   * @returns nothing.
   */
  refresh(): void {
    this.notify()
  }

  providers(): readonly InputDecorationProvider[] {
    return this.live.providers
  }

  observe(listener: () => void): () => void {
    this.live.listeners.add(listener)
    return () => { this.live.listeners.delete(listener) }
  }

  private notify(): void {
    notifySubscribers(this.live.listeners, 'ui-conversation: input decorations')
  }
}
