/**
 * Composer keymap over the Lexical command layer: menu arbitration
 * (arrows/escape/enter), space adjudication, the Enter submit gesture, and
 * paste routing. Registered at CRITICAL priority so it decides before
 * @lexical/plain-text's own Enter/paste defaults; a handler returning false
 * falls through to those defaults (Shift+Enter's line break, ordinary
 * spaces, text paste the bar routes itself).
 *
 * IME guard: a composition-closing Enter/Space must not submit or adjudicate.
 * KeyboardEvent.isComposing covers most engines; Safari delivers the closing
 * keydown AFTER compositionend, so a root-element composition watch holds the
 * guard for 10ms more (the old textarea's proven window); keyCode
 * 229 is the legacy signal engines emit without isComposing.
 * The root's composition attribute suppresses placeholders until both the
 * native composition and the editor's final text reconciliation finish.
 */
import type { LexicalEditor } from 'lexical'
import {
  COMMAND_PRIORITY_CRITICAL, KEY_ARROW_DOWN_COMMAND, KEY_ARROW_UP_COMMAND, KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND, KEY_SPACE_COMMAND, KEY_TAB_COMMAND, PASTE_COMMAND,
} from 'lexical'
import { mergeRegister } from '@lexical/utils'
import type { ArbitrateKey, ArbitrateOutcome } from '../../contract/draft-editor.ts'
import type { InputKeyCode, InputKeyGesture, InputKeyVerdict } from '../../contract/input-keys.ts'

/** The bar-supplied behavior behind each intercepted gesture. */
export interface ComposerKeymapHandlers {
  /** Keyboard arbitration while the menu is open ('pass' when no pipeline). */
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome
  /** Space adjudication; true = a claim was applied — the keystroke is consumed. */
  space(): boolean
  /** Dismiss the popupSelect shell (Escape layering: an open overlay closes first). */
  dismissPopup(): void
  /** Whether Enter may submit right now (locked/busy states refuse). */
  canSubmit(): boolean
  /** Plain Enter submits; exactly Ctrl+Enter or Cmd+Enter selects accelerated delivery. */
  submit(accelerated: boolean): void
  /**
   * Pasted files with directory metadata supplied by the clipboard entry API.
   * @param files - browser files in clipboard order.
   * @param directories - known directory members; absent when no entry identifies a directory.
   */
  intakeFiles(files: readonly File[], directories?: ReadonlySet<File>): void
  /** Pasted plain text (sanitized insertion through the shell). */
  pasteText(text: string): void
  /**
   * Plugin key chain for one composer gesture, polled after the trigger menu
   * and after the shell's pending-confirmation gate, before the keymap's own
   * behavior. Absent = no chain is installed, the keymap behaves as before.
   * @param gesture - key code and modifiers (never text).
   * @returns 'consumed' when a plugin owns the key.
   */
  inputKey?(gesture: InputKeyGesture): InputKeyVerdict
}

/** The gesture shape one keymap event offers to the plugin chain. */
function gestureOf(code: InputKeyCode, event: KeyboardEvent | null): InputKeyGesture {
  return {
    code,
    shift: event?.shiftKey === true,
    control: event?.ctrlKey === true,
    alt: event?.altKey === true,
    meta: event?.metaKey === true,
  }
}

/** Composition state a keydown can trust (see the module doc's Safari note). */
function isComposingEvent(event: KeyboardEvent, recentlyComposing: () => boolean): boolean {
  // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
  // oxlint-disable-next-line typescript/no-deprecated
  return event.isComposing || event.keyCode === 229 || recentlyComposing()
}

/**
 * Register the composer keymap on one editor.
 * @param editor - the shell-owned editor.
 * @param handlers - bar-supplied behavior.
 * @returns the unregister disposer.
 */
export function registerComposerKeymap(editor: LexicalEditor, handlers: ComposerKeymapHandlers): () => void {
  // Composition watch: true through composition and for one tick after
  // compositionend (Safari's late closing keydown). The listener rides the
  // root element and re-arms on root swaps.
  let composing = false
  let composingUntil = 0
  let rootElement: HTMLElement | null = null
  const syncComposition = (): void => {
    rootElement?.toggleAttribute('data-composer-composing', composing || editor.isComposing())
  }
  const onCompositionStart = (): void => {
    composing = true
    syncComposition()
  }
  const onCompositionEnd = (): void => {
    composing = false
    composingUntil = Date.now() + 10
    // The native event can precede the committed draft, including an empty
    // cancellation. The callback also runs when no document text changed.
    editor.update(() => {}, { onUpdate: syncComposition })
  }
  const recentlyComposing = (): boolean => composing || Date.now() < composingUntil

  /** Offer one gesture to the plugin chain; true = the chain owns the key. */
  const offer = (code: InputKeyCode, event: KeyboardEvent | null): boolean => {
    if (handlers.inputKey?.(gestureOf(code, event)) !== 'consumed') return false
    event?.preventDefault()
    return true
  }

  const arrow = (key: ArbitrateKey, code: InputKeyCode) => (event: KeyboardEvent | null): boolean => {
    const inComposition = event !== null && isComposingEvent(event, recentlyComposing)
    if (handlers.arbitrate(key, inComposition) !== 'pass') {
      event?.preventDefault()
      return true
    }
    // A composing gesture belongs to the IME: the chain is never polled.
    if (inComposition) return false
    return offer(code, event)
  }

  return mergeRegister(
    editor.registerRootListener((root, prevRoot) => {
      prevRoot?.removeEventListener('compositionstart', onCompositionStart)
      prevRoot?.removeEventListener('compositionend', onCompositionEnd)
      prevRoot?.removeAttribute('data-composer-composing')
      composing = false
      composingUntil = 0
      rootElement = root
      root?.addEventListener('compositionstart', onCompositionStart)
      root?.addEventListener('compositionend', onCompositionEnd)
      syncComposition()
    }),
    editor.registerUpdateListener(syncComposition),
    editor.registerCommand(KEY_ARROW_UP_COMMAND, arrow('up', 'ArrowUp'), COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(KEY_ARROW_DOWN_COMMAND, arrow('down', 'ArrowDown'), COMMAND_PRIORITY_CRITICAL),
    // Tab settles the highlighted completion and passes without one, keeping
    // native focus traversal; Shift+Tab leaves the menu like Escape whenever it
    // is open, highlight or not, so the two Tab gestures never disagree about
    // consuming the draft.
    editor.registerCommand(
      KEY_TAB_COMMAND,
      event => arrow(event.shiftKey ? 'tabBack' : 'tab', 'Tab')(event),
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(KEY_ESCAPE_COMMAND, (event) => {
      // Escape layering: an open overlay closes; claimed without an overlay
      // does NOT release (backspacing the token is the only exit gesture).
      handlers.dismissPopup()
      const inComposition = isComposingEvent(event, recentlyComposing)
      if (handlers.arbitrate('escape', inComposition) === 'consumed') {
        event.preventDefault()
        return true
      }
      // A pass must leave the key untouched: the fixed double-Escape stop
      // watches document keydowns and ignores only consumed gestures.
      if (!inComposition && offer('Escape', event)) return true
      return false
    }, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(KEY_SPACE_COMMAND, (event) => {
      if (isComposingEvent(event, recentlyComposing)) return false
      const consumed = handlers.space()
      if (consumed) {
        event.preventDefault() // claim token already carries the trailing separator
        return true
      }
      return false
    }, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(KEY_ENTER_COMMAND, (event) => {
      // Returning true stops Lexical's fallback line break without consuming
      // the DOM event that application shortcuts need.
      if (event !== null && (event.altKey || event.getModifierState('AltGraph')
        || (event.ctrlKey && event.metaKey) || (event.shiftKey && (event.ctrlKey || event.metaKey)))) return true
      // Plain Shift+Enter keeps its native line break, including during composition.
      if (event?.shiftKey === true) return false
      if (event !== null && isComposingEvent(event, recentlyComposing)) {
        // The IME consumes this Enter (candidate pick); neither submit nor
        // break the line. No preventDefault: the browser owns the gesture.
        return true
      }
      // Menu-open Enter picks the highlight through arbitration; a
      // no-highlight menu passes down to the plugin chain, then to submit.
      if (handlers.arbitrate('enter', false) !== 'pass') {
        event?.preventDefault()
        return true
      }
      if (offer('Enter', event)) return true
      event?.preventDefault()
      if (event?.repeat === true) return true // held-down Enter must not machine-gun sends
      if (!handlers.canSubmit()) return true
      handlers.submit(event?.ctrlKey === true || event?.metaKey === true)
      return true
    }, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(PASTE_COMMAND, (event) => {
      // Duck-typed: the payload union includes InputEvent, and test engines
      // deliver clipboardData on plain events.
      const clipboardData = (event as ClipboardEvent).clipboardData ?? null
      if (clipboardData === null) return false
      const files: File[] = []
      const directories = new Set<File>()
      for (const item of clipboardData.items) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file === null) continue
        files.push(file)
        if (typeof item.webkitGetAsEntry === 'function' && item.webkitGetAsEntry()?.isDirectory === true) {
          directories.add(file)
        }
      }
      if (files.length > 0) handlers.intakeFiles(files, directories.size === 0 ? undefined : directories)
      const text = clipboardData.getData('text/plain')
      if (text === '') {
        if (files.length === 0) return false
        event.preventDefault()
        return true
      }
      event.preventDefault()
      handlers.pasteText(text)
      return true
    }, COMMAND_PRIORITY_CRITICAL),
  )
}
