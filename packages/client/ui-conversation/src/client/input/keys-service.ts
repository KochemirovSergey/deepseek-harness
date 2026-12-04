/**
 * InputKeys (`ctx.inputKeys`): the root registry of composer key consumers.
 * Registration is the whole public face; the ordered chain itself stays
 * package-internal because the composer shell polls it directly for each
 * offered gesture.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type {
  InputKeyConsumer, InputKeyGesture, InputKeysContract, InputKeyVerdict,
} from '../contract/input-keys.ts'

/** Package-internal chain face read by the composer shell. */
export interface InputKeysRegistry {
  /**
   * Poll the chain in registration order.
   * @param gesture - key code and modifiers of the intercepted gesture.
   * @returns the first consumer's 'consumed', or 'pass' when nobody claims it.
   */
  press(gesture: InputKeyGesture): InputKeyVerdict
}

/** All mutable service state in one holder (cordis wraps `this` in a caller-ctx proxy). */
interface LiveState {
  readonly consumers: InputKeyConsumer[]
}

/** The `ctx.inputKeys` consumer chain. */
export class InputKeys extends Service implements InputKeysContract, InputKeysRegistry {
  private readonly live: LiveState = { consumers: [] }

  /**
   * @param ctx - owning root context (the service registers itself as `inputKeys`).
   */
  constructor(ctx: Context) {
    super(ctx, 'inputKeys')
  }

  /**
   * Register one consumer at the end of the chain.
   * @param consumer - verdict source polled on every offered gesture.
   * @returns the disposer (idempotent; callers wrap registration in ctx.effect).
   */
  register(consumer: InputKeyConsumer): () => void {
    this.live.consumers.push(consumer)
    let active = true
    return () => {
      if (!active) return
      active = false
      const at = this.live.consumers.indexOf(consumer)
      if (at < 0) return
      this.live.consumers.splice(at, 1)
    }
  }

  /** Poll the chain; a throwing consumer is contained and counts as 'pass'. */
  press(gesture: InputKeyGesture): InputKeyVerdict {
    for (const consumer of [...this.live.consumers]) {
      try {
        if (consumer(gesture) === 'consumed') return 'consumed'
      } catch (error) {
        console.error('[ui-conversation] input key consumer failed:', error)
      }
    }
    return 'pass'
  }
}
