// @vitest-environment jsdom
/**
 * Composer plugin key chain: Tab, Enter, the arrows, and Escape are offered to
 * registered consumers after the completion menu, after a pending business
 * confirmation, and never during IME composition.
 */
import { fireEvent } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import type { Context as CordisContext } from '@deepseek-ai/cordis'
import { $createParagraphNode, $createTextNode, $getRoot, createEditor } from 'lexical'
import { registerPlainText } from '@lexical/plain-text'
import { expect, it, onTestFinished, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type {
  ArbitrateKey, ArbitrateOutcome, ComposerKeyboard,
} from '../src/client/contract/draft-editor.ts'
import type {
  InputKeyConsumer, InputKeyGesture, InputKeyVerdict,
} from '../src/client/contract/input-keys.ts'
import { SessionInputShell } from '../src/client/input/facade.ts'
import { registerComposerKeymap } from '../src/client/input/editor/keymap.ts'
import { installDraftKeymap } from '../src/client/input/editor/view-binding.ts'
import { InputKeys } from '../src/client/input/keys-service.ts'
import { zh } from '../src/client/locales.ts'

/** The gesture a plain (unmodified) key offers. */
function gesture(code: InputKeyGesture['code'], overrides: Partial<InputKeyGesture> = {}): InputKeyGesture {
  return { code, shift: false, control: false, alt: false, meta: false, ...overrides }
}

/** One editor with the keymap registered over caller-supplied handler behavior. */
function keymapBench(options: {
  arbitrate?: (key: ArbitrateKey, composing: boolean) => ArbitrateOutcome
  inputKey?: (gesture: InputKeyGesture) => InputKeyVerdict
} = {}) {
  const editor = createEditor({ namespace: 'input-keys', onError: (error) => { throw error } })
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  editor.setRootElement(root)
  onTestFinished(() => { editor.setRootElement(null); root.remove() })
  onTestFinished(registerPlainText(editor))
  editor.update(() => {
    const paragraph = $createParagraphNode().append($createTextNode('alpha'))
    $getRoot().append(paragraph)
    paragraph.selectEnd()
  }, { discrete: true })
  const arbitrate = vi.fn((key: ArbitrateKey, composing: boolean) => options.arbitrate?.(key, composing) ?? 'pass')
  const inputKey = vi.fn((offered: InputKeyGesture): InputKeyVerdict => options.inputKey?.(offered) ?? 'pass')
  const submit = vi.fn()
  onTestFinished(registerComposerKeymap(editor, {
    arbitrate,
    space: () => false,
    dismissPopup: () => {},
    canSubmit: () => true,
    submit,
    intakeFiles: () => {},
    pasteText: () => {},
    inputKey,
  }))
  const text = (): string => editor.getEditorState().read(() => $getRoot().getTextContent())
  return { editor, root, arbitrate, inputKey, submit, text }
}

/** A keymap without any chain handler at all (the pre-patch shape). */
function keymapWithoutChain() {
  const editor = createEditor({ namespace: 'input-keys-plain', onError: (error) => { throw error } })
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  editor.setRootElement(root)
  onTestFinished(() => { editor.setRootElement(null); root.remove() })
  onTestFinished(registerPlainText(editor))
  onTestFinished(registerComposerKeymap(editor, {
    arbitrate: () => 'pass', space: () => false, dismissPopup: () => {},
    canSubmit: () => true, submit: () => {}, intakeFiles: () => {}, pasteText: () => {},
  }))
  return { root }
}

/** One composer shell over a jsdom root, with its keymap installed as the bar does. */
function shellBench(options: {
  consumers?: readonly InputKeyConsumer[]
  pendingInteraction?: () => boolean
  arbitrate?: (key: ArbitrateKey, composing: boolean) => ArbitrateOutcome
} = {}) {
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const keys = new InputKeys(ctx)
  for (const consumer of options.consumers ?? []) keys.register(consumer)
  const shell = new SessionInputShell({
    actx: {} as CordisContext,
    defaultSink: () => Promise.resolve({ kind: 'success' }),
    commandAttachments: {
      serialize: () => Promise.resolve([]),
      release: () => {},
      unsupportedNotice: (token: string) => token,
    },
    inputKeys: () => keys,
    ...(options.pendingInteraction === undefined ? {} : { pendingInteraction: options.pendingInteraction }),
    ...(options.arbitrate === undefined
      ? {}
      : {
        inputTriggers: (() => ({
          arbitrate: options.arbitrate,
          track: () => {},
          lexicon: { getSnapshot: () => new Map(), subscribe: () => () => {} },
        })) as unknown as NonNullable<ConstructorParameters<typeof SessionInputShell>[0]['inputTriggers']>,
      }),
  })
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  shell.editor.setRootElement(root)
  onTestFinished(() => { shell.editor.setRootElement(null); root.remove() })
  const gate = {
    current: {
      locked: false, machineBusy: false, canSteerQueue: false, running: false,
      steeringAvailable: true, busyEnter: 'queue' as const, intakeFiles: () => {},
      uploadsPending: false, showToast: () => {}, t: makeTranslate(zh, {}), canAcceptDrop: true,
    },
  }
  onTestFinished(installDraftKeymap(shell.editor, shell as unknown as ComposerKeyboard, gate))
  shell.setDraft('alpha')
  return { shell, keys, root }
}

it('offers Tab to the chain, which owns the key while the text stays untouched', () => {
  const f = keymapBench({ inputKey: () => 'consumed' })
  const prevented = fireEvent.keyDown(f.root, { key: 'Tab', keyCode: 9 })
  expect(prevented).toBe(false) // consumed: preventDefault fired, no focus traversal
  expect(f.arbitrate).toHaveBeenCalledWith('tab', false)
  expect(f.inputKey).toHaveBeenCalledWith(gesture('Tab'))
  expect(f.text()).toBe('alpha')
})

it('keeps native Tab traversal without a chain or a consumer', () => {
  const plain = keymapWithoutChain()
  expect(fireEvent.keyDown(plain.root, { key: 'Tab', keyCode: 9 })).toBe(true)
  const passing = keymapBench({ inputKey: () => 'pass' })
  expect(fireEvent.keyDown(passing.root, { key: 'Tab', keyCode: 9 })).toBe(true)
  expect(passing.inputKey).toHaveBeenCalledWith(gesture('Tab'))
})

it('lets the open completion menu win before the chain', () => {
  const f = keymapBench({ arbitrate: () => 'consumed', inputKey: () => 'consumed' })
  expect(fireEvent.keyDown(f.root, { key: 'Tab', keyCode: 9 })).toBe(false)
  expect(f.inputKey).not.toHaveBeenCalled()
  expect(fireEvent.keyDown(f.root, { key: 'Enter', keyCode: 13 })).toBe(false)
  expect(f.inputKey).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
})

it('never polls the chain during IME composition', () => {
  const f = keymapBench({ inputKey: () => 'consumed' })
  fireEvent.compositionStart(f.root)
  fireEvent.keyDown(f.root, { key: 'Enter', keyCode: 229 })
  expect(f.inputKey).not.toHaveBeenCalled()
  expect(f.submit).not.toHaveBeenCalled()
  // Tab stays native while the IME owns the keyboard: no consumer verdict.
  expect(fireEvent.keyDown(f.root, { key: 'Tab', keyCode: 9 })).toBe(true)
  expect(f.inputKey).not.toHaveBeenCalled()
})

it('offers Enter to the chain before submitting and keeps the IME guard first', () => {
  const consumed = keymapBench({ inputKey: (offered) => offered.code === 'Enter' ? 'consumed' : 'pass' })
  expect(fireEvent.keyDown(consumed.root, { key: 'Enter', keyCode: 13 })).toBe(false)
  expect(consumed.submit).not.toHaveBeenCalled()
  expect(consumed.text()).toBe('alpha')

  const passing = keymapBench()
  expect(fireEvent.keyDown(passing.root, { key: 'Enter', keyCode: 13 })).toBe(false)
  expect(passing.submit).toHaveBeenCalledWith(false)
})

it('leaves a passing Escape untouched for the fixed double-Escape stop', () => {
  const passing = keymapBench({ inputKey: () => 'pass' })
  expect(fireEvent.keyDown(passing.root, { key: 'Escape', keyCode: 27 })).toBe(true)
  expect(passing.inputKey).toHaveBeenCalledWith(gesture('Escape'))

  const consumed = keymapBench({ inputKey: () => 'consumed' })
  expect(fireEvent.keyDown(consumed.root, { key: 'Escape', keyCode: 27 })).toBe(false)
})

it('passes Shift and the modifiers through the offered gesture', () => {
  const f = keymapBench({ inputKey: () => 'pass' })
  fireEvent.keyDown(f.root, { key: 'Tab', keyCode: 9, shiftKey: true })
  expect(f.arbitrate).toHaveBeenLastCalledWith('tabBack', false)
  expect(f.inputKey).toHaveBeenLastCalledWith(gesture('Tab', { shift: true }))

  // Lexical dispatches its arrow commands for unmodified/Shift/Alt presses
  // only; Ctrl/Meta+Arrow stays with the browser and never reaches the chain.
  const arrows = keymapBench({ inputKey: (offered) => offered.code === 'ArrowDown' ? 'consumed' : 'pass' })
  expect(fireEvent.keyDown(arrows.root, { key: 'ArrowDown', keyCode: 40, shiftKey: true })).toBe(false)
  expect(arrows.inputKey).toHaveBeenLastCalledWith(gesture('ArrowDown', { shift: true }))
  // A passed arrow keeps the native caret movement.
  expect(fireEvent.keyDown(arrows.root, { key: 'ArrowUp', keyCode: 38 })).toBe(true)
})

it('keeps a pending business interaction ahead of the shell chain', () => {
  const consumer = vi.fn((): InputKeyVerdict => 'consumed')
  const pending = shellBench({ consumers: [consumer], pendingInteraction: () => true })
  expect(pending.shell.inputKey(gesture('Tab'))).toBe('pass')
  expect(fireEvent.keyDown(pending.root, { key: 'Tab', keyCode: 9 })).toBe(true)
  expect(consumer).not.toHaveBeenCalled()
})

it('routes a shell consumer end to end and leaves the draft unchanged', () => {
  const consumer = vi.fn((offered: InputKeyGesture): InputKeyVerdict => offered.code === 'Tab' ? 'consumed' : 'pass')
  const f = shellBench({ consumers: [consumer] })
  expect(fireEvent.keyDown(f.root, { key: 'Tab', keyCode: 9 })).toBe(false)
  expect(consumer).toHaveBeenCalledWith(gesture('Tab'))
  expect(f.shell.snapshot.draft).toBe('alpha')
  // Escape passes: the fixed stop shortcut still sees an untouched keydown.
  expect(fireEvent.keyDown(f.root, { key: 'Escape', keyCode: 27 })).toBe(true)
})

it('publishes ctx.inputKeys as an ordered, disposable consumer chain', () => {
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const first = vi.fn((): InputKeyVerdict => 'pass')
  const second = vi.fn((): InputKeyVerdict => 'consumed')
  const third = vi.fn((): InputKeyVerdict => 'pass')
  const service = new InputKeys(ctx)
  expect(typeof (ctx.get('inputKeys') as { register?: unknown } | undefined)?.register).toBe('function')
  const offFirst = service.register(first)
  const offSecond = service.register(second)
  const offThird = service.register(third)
  expect(service.press(gesture('Tab'))).toBe('consumed')
  expect(first).toHaveBeenCalledOnce()
  expect(second).toHaveBeenCalledOnce()
  expect(third).not.toHaveBeenCalled() // the chain stops at the first consumer

  offSecond()
  offSecond()
  expect(service.press(gesture('Tab'))).toBe('pass')
  expect(third).toHaveBeenCalledOnce()
  offFirst()
  offThird()
  expect(service.press(gesture('Tab'))).toBe('pass')
})

it('contains a throwing consumer and keeps the rest of the chain working', () => {
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const service = new InputKeys(ctx)
  const failing = vi.fn((): InputKeyVerdict => { throw new Error('broken consumer') })
  service.register(failing)
  const after = vi.fn((): InputKeyVerdict => 'consumed')
  service.register(after)
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => { error.mockRestore() })
  expect(service.press(gesture('Tab'))).toBe('consumed')
  expect(after).toHaveBeenCalledOnce()
  expect(error).toHaveBeenCalledOnce()
})
