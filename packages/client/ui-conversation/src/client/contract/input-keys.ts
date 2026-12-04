/**
 * Frozen contract of `ctx.inputKeys`: the core-side seat that lets a client
 * plugin take composer gestures (Tab, Enter, arrows, Escape) while the focus
 * sits in the draft editor, without owning the editor or the keymap.
 *
 * A gesture carries only the key code and the modifiers — never the text, the
 * draft, or the selection. The chain is consulted after the completion menu
 * and after a business interaction awaiting the user (those standard paths keep
 * priority), after IME composition (a composing gesture is never intercepted),
 * and before the composer's own submit/menu behavior. A consumer that answers
 * 'consumed' owns the key; 'pass' hands it to the next consumer and finally to
 * the standard keymap.
 */

/** Key codes the composer offers to the plugin chain. */
export type InputKeyCode = 'Tab' | 'Enter' | 'Escape' | 'ArrowUp' | 'ArrowDown'

/** One intercepted gesture: the key code plus modifiers, nothing else. */
export interface InputKeyGesture {
  /** Key code (KeyboardEvent.code spelling) the chain may claim. */
  readonly code: InputKeyCode
  /** Shift held (distinguishes Tab from the menu's Shift+Tab exit). */
  readonly shift: boolean
  /** Control held. */
  readonly control: boolean
  /** Alt held (AltGraph reported as Alt). */
  readonly alt: boolean
  /** Meta (Cmd/Win) held. */
  readonly meta: boolean
}

/** A consumer's verdict for one gesture. */
export type InputKeyVerdict = 'consumed' | 'pass'

/**
 * One chain consumer. Called in registration order until one answers
 * 'consumed'; errors are contained and count as 'pass'.
 * @param gesture - the key code and modifiers of the intercepted gesture.
 * @returns 'consumed' to own the key, 'pass' to leave it to the next consumer.
 */
export type InputKeyConsumer = (gesture: InputKeyGesture) => InputKeyVerdict

/** The `ctx.inputKeys` service face. */
export interface InputKeysContract {
  /**
   * Register one chain consumer.
   * @param consumer - verdict source polled on every offered gesture.
   * @returns disposer removing this consumer from the chain.
   */
  register(consumer: InputKeyConsumer): () => void
}
