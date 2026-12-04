// @vitest-environment jsdom
/** Composer input decorations: provider ranges style the draft without owning it. */
import { Context } from '@deepseek-ai/cordis'
import {
  $createParagraphNode, $createTextNode, $getRoot, $isElementNode, UNDO_COMMAND,
} from 'lexical'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { InputDecorationRange } from '../src/client/contract/input-decorations.ts'
import { InputDecorations } from '../src/client/input/decorations-service.ts'
import type { InputDecorationRegistry } from '../src/client/input/decorations-service.ts'
import {
  $isInputDecorationTextNode, normalizeInputDecorationRanges,
} from '../src/client/input/editor/decorations.ts'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'
import { ReferenceChipNode } from '../src/client/input/editor/chip-node.tsx'
import { TextRefNode } from '../src/client/input/editor/text-ref.ts'

/** One text leaf as the tests read it. */
interface LeafView {
  readonly type: string
  readonly text: string
  readonly className: string | null
}

/**
 * Let the editor settle: a restyle is a queued (non-discrete) update, so its
 * commit lands on the microtask queue after the triggering call.
 */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

/** The registry double: one provider whose answer and presence the test drives. */
function registryDouble() {
  let registered = true
  let ranges: readonly InputDecorationRange[] = []
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const registry: InputDecorationRegistry = {
    providers: () => registered ? [() => ranges] : [],
    observe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    registry,
    /** Publish a new provider answer (a roster-style repaint request). */
    answer: (next: readonly InputDecorationRange[]) => { ranges = next; notify() },
    /** Mount or unmount the provider without touching the draft. */
    mount: (next: boolean) => { registered = next; notify() },
  }
}

/**
 * One live composer runtime over a jsdom contenteditable, with a fake shell
 * revision that advances exactly when the draft content changes.
 */
function bench(options: { registry?: boolean, lexicon?: ReadonlyMap<'/' | '@', readonly string[]> } = {}) {
  const double = registryDouble()
  const lexicon = options.lexicon ?? new Map<'/' | '@', readonly string[]>()
  const updates = vi.fn()
  let rev = 0
  let lastText = ''
  const runtime: DraftEditorRuntime = new DraftEditorRuntime({
    onUpdate: () => {
      runtime.refreshProjection()
      const text = runtime.projection.detectText
      if (text !== lastText) {
        lastText = text
        rev += 1
      }
      updates()
    },
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => lexicon,
    resolveLexicon: () => undefined,
    draftRev: () => rev,
    ...(options.registry === false ? {} : { inputDecorations: () => double.registry }),
  })
  const dispose = runtime.register()
  const { editor } = runtime
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  editor.setRootElement(root)
  onTestFinished(() => { dispose(); root.remove() })
  const leaves = (): LeafView[] => editor.getEditorState().read(() =>
    $getRoot().getAllTextNodes().map(node => ({
      type: node.getType(),
      text: node.getTextContent(),
      className: $isInputDecorationTextNode(node) ? node.getClassName() : null,
    })))
  const decorated = (): LeafView[] => leaves().filter(leaf => leaf.className !== null)
  const text = (): string => editor.getEditorState().read(() => $getRoot().getTextContent())
  const detectText = (): string => runtime.projection.detectText
  const decoratedDom = (): Array<{ text: string | null, className: string }> =>
    [...root.querySelectorAll('[data-composer-decoration]')].map(element => ({
      text: element.textContent,
      className: element.className,
    }))
  const types = (): string[] => editor.getEditorState().read(() => {
    const block = $getRoot().getFirstChild()
    if (block === null || !$isElementNode(block)) return []
    return block.getChildren().map(child => child.getType())
  })
  return {
    runtime, editor, root, updates, types, leaves, decorated, text, detectText, decoratedDom,
    answer: double.answer, mount: double.mount,
  }
}

it('applies a provider range to the draft leaves and clears it when the answer empties', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta gamma')
  expect(f.text()).toBe('alpha beta gamma')
  expect(f.decorated()).toEqual([])

  f.answer([{ start: 0, end: 5, className: 'composer-suggested' }])
  await flush()
  expect(f.decorated()).toEqual([{ type: 'composer-input-decoration', text: 'alpha', className: 'composer-suggested' }])
  // The text and both projections are untouched by the markup.
  expect(f.text()).toBe('alpha beta gamma')
  expect(f.detectText()).toBe('alpha beta gamma')
  expect(f.decoratedDom()).toEqual([{ text: 'alpha', className: 'composer-suggested' }])

  f.answer([])
  await flush()
  expect(f.decorated()).toEqual([])
  expect(f.leaves().every(leaf => leaf.type === 'text')).toBe(true)
  expect(f.text()).toBe('alpha beta gamma')
  expect(f.decoratedDom()).toEqual([])
})

it('carries the optional data payload as data attributes on the decorated leaves', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer([{ start: 6, end: 10, className: 'composer-suggested', data: { editId: 'e-1' } }])
  await flush()
  const [element] = [...f.root.querySelectorAll('[data-composer-decoration]')]
  expect(element?.textContent).toBe('beta')
  expect(element?.getAttribute('data-editId')).toBe('e-1')
})

it('splits a leaf on the range boundaries without changing the text', async () => {
  const f = bench()
  f.runtime.setDraft('one two three')
  f.answer([{ start: 4, end: 7, className: 'composer-suggested' }])
  await flush()
  expect(f.leaves().map(leaf => leaf.text)).toEqual(['one ', 'two', ' three'])
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['two'])
  expect(f.text()).toBe('one two three')
})

it('never splits chips or text references while decorating around them', async () => {
  const lexicon = new Map<'/' | '@', readonly string[]>([['/', ['review']]])
  const f = bench({ lexicon })
  f.runtime.setDraft('alpha')
  f.editor.update(() => {
    const root = $getRoot()
    root.clear()
    root.append($createParagraphNode().append(
      $createTextNode('alpha'),
      new ReferenceChipNode({
        source: 'reference', ref: '@a.md', label: 'a.md', appearance: 'file', clipboardText: '@a.md',
      }),
      $createTextNode(' '),
      new TextRefNode('/review'),
      $createTextNode(' tail'),
    ))
    root.selectEnd()
  }, { discrete: true })
  await flush()
  expect(f.detectText()).toBe('alpha\uFFFC /review tail')

  f.answer([{ start: 0, end: 30, className: 'composer-suggested' }])
  await flush()
  // Only the plain text leaves are restyled: the chip and the text reference
  // keep their own node classes untouched.
  expect(f.types()).toEqual([
    'composer-input-decoration', 'reference-chip', 'composer-input-decoration',
    'composer-text-ref', 'composer-input-decoration',
  ])
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['alpha', ' ', ' tail'])
  // The atomic projections and the persisted text stay exactly as they were.
  expect(f.detectText()).toBe('alpha\uFFFC /review tail')
  expect(f.runtime.projection.clipboardText).toBe('alpha@a.md /review tail')

  f.answer([])
  await flush()
  expect(f.types()).toEqual(['text', 'reference-chip', 'text', 'composer-text-ref', 'text'])
  expect(f.decorated()).toEqual([])
})

it('keeps the decoration out of the undo stack: one undo restores text and markup', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer([{ start: 0, end: 5, className: 'composer-suggested' }])
  await flush()
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['alpha'])

  expect(f.runtime.insertAsyncText({ start: 10, end: 10 }, '!')).toBe(true)
  await flush()
  expect(f.text()).toBe('alpha beta!')
  // A provider answer alone must merge into the previous history entry.
  f.answer([{ start: 6, end: 10, className: 'composer-suggested' }])
  await flush()
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['beta'])

  f.editor.dispatchCommand(UNDO_COMMAND, undefined)
  await flush()
  expect(f.text()).toBe('alpha beta')
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['beta'])
})

it('re-splits a decorated leaf when typing lands inside it', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer([{ start: 0, end: 5, className: 'composer-suggested' }])
  await flush()
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['alpha'])

  expect(f.runtime.insertAsyncText({ start: 2, end: 2 }, 'Z')).toBe(true)
  await flush()
  expect(f.text()).toBe('alZpha beta')
  // The provider answer (still 0..5) now covers the first five characters.
  expect(f.decorated().map(leaf => leaf.text)).toEqual(['alZph'])
  expect(f.leaves().map(leaf => leaf.text).join('')).toBe('alZpha beta')
})

it('drops the markup when only the selection changes', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer([{ start: 0, end: 5, className: 'composer-suggested' }])
  await flush()
  expect(f.decorated()).toHaveLength(1)

  f.editor.update(() => {
    const [leaf] = $getRoot().getAllTextNodes()
    if (leaf === undefined) throw new Error('Expected the seeded draft leaf')
    leaf.select(2, 4)
  }, { discrete: true })
  await flush()
  expect(f.decorated()).toEqual([])
  expect(f.text()).toBe('alpha beta')
})

it('leaves the editor exactly as before without a registered provider', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  expect(f.leaves().every(leaf => leaf.type === 'text')).toBe(true)
  const commits = f.updates.mock.calls.length

  // A roster event with no provider costs no editor commit at all.
  f.mount(false)
  await flush()
  expect(f.updates.mock.calls.length).toBe(commits)
  expect(f.leaves().every(leaf => leaf.type === 'text')).toBe(true)
  expect(f.decoratedDom()).toEqual([])

  f.runtime.paste('X')
  expect(f.text()).toBe('alpha betaX')
  f.editor.dispatchCommand(UNDO_COMMAND, undefined)
  await flush()
  expect(f.text()).toBe('alpha beta')
})

it('works without any decoration registry at all', () => {
  const f = bench({ registry: false })
  f.runtime.setDraft('alpha beta')
  expect(f.leaves().every(leaf => leaf.type === 'text')).toBe(true)
  f.runtime.paste('Y')
  expect(f.text()).toBe('alpha betaY')
})

it('normalizes provider answers: clamped, ordered, earlier range wins an overlap', () => {
  const ranges = normalizeInputDecorationRanges([
    { start: 6, end: 12, className: 'late' },
    { start: 2, end: 8, className: 'middle' },
    { start: -4, end: 99, className: 'wide' },
    { start: 5, end: 5, className: 'empty' },
    { start: Number.NaN, end: 3, className: 'broken' },
    { start: 0, end: 2, className: '' },
  ], 10)
  expect(ranges).toEqual([{ start: 0, end: 10, className: 'wide' }])
})

it('publishes ctx.inputDecorations with one register/unregister pair', () => {
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const service = new InputDecorations(ctx)
  expect(typeof (ctx.get('inputDecorations') as { register?: unknown } | undefined)?.register).toBe('function')
  const observed = vi.fn()
  const stopObserving = service.observe(observed)
  const ranges = [{ start: 0, end: 1, className: 'composer-suggested' }]
  const off = service.register(() => ranges)
  expect(service.providers()).toHaveLength(1)
  expect(observed).toHaveBeenCalledTimes(1)
  off()
  expect(service.providers()).toHaveLength(0)
  expect(observed).toHaveBeenCalledTimes(2)
  off()
  expect(observed).toHaveBeenCalledTimes(2)
  stopObserving()
})

it('refresh repaints through the observer without touching the roster', () => {
  // The runtime repaints on every observer notification (proven above by the
  // provider-answer test), so refresh() is exactly that notification without
  // a roster change: it lets a provider surface ranges after its own state
  // changed, while text, revision and undo stay untouched.
  const ctx = new Context()
  onTestFinished(() => { void ctx.fiber.dispose() })
  const service = new InputDecorations(ctx)
  const observed = vi.fn()
  const stopObserving = service.observe(observed)
  const off = service.register(() => [{ start: 0, end: 1, className: 'composer-suggested' }])
  expect(observed).toHaveBeenCalledTimes(1)
  service.refresh()
  expect(observed).toHaveBeenCalledTimes(2)
  expect(service.providers()).toHaveLength(1)
  service.refresh()
  expect(observed).toHaveBeenCalledTimes(3)
  off()
  expect(service.providers()).toHaveLength(0)
  stopObserving()
})
