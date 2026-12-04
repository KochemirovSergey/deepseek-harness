// @vitest-environment jsdom
/** Composer input ghosts: display-only insertions that never enter the draft. */
import type { ElementNode } from 'lexical'
import {
  $createParagraphNode, $createTextNode, $getRoot, $isElementNode, UNDO_COMMAND,
} from 'lexical'
import { expect, it, onTestFinished, vi } from 'vitest'
import type {
  InputDecorationAnswer, InputDecorationProvider, InputDecorationRange, InputGhostInsertion,
} from '../src/client/contract/input-decorations.ts'
import { INPUT_GHOST_LIMITS } from '../src/client/contract/input-decorations.ts'
import type { InputDecorationRegistry } from '../src/client/input/decorations-service.ts'
import {
  $isInputGhostNode, normalizeInputGhosts,
} from '../src/client/input/editor/decorations.ts'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'
import { ReferenceChipNode } from '../src/client/input/editor/chip-node.tsx'

type Answer = readonly InputDecorationRange[] | InputDecorationAnswer

/** Let the editor settle: a restyle is a queued (non-discrete) update. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

/** The registry double: driven answers plus optional extra providers. */
function registryDouble(extra: readonly InputDecorationProvider[] = []) {
  let registered = true
  let answer: Answer = []
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const registry: InputDecorationRegistry = {
    providers: () => (registered ? [...extra, () => answer] : [...extra]),
    observe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    registry,
    answer: (next: Answer) => { answer = next; notify() },
    mount: (next: boolean) => { registered = next; notify() },
  }
}

/**
 * One live composer runtime over a jsdom contenteditable, with a fake shell
 * revision that advances exactly when the draft content changes.
 */
function bench(options: {
  registry?: boolean,
  extraProviders?: readonly InputDecorationProvider[],
  manual?: boolean,
  lexicon?: ReadonlyMap<'/' | '@', readonly string[]>
} = {}) {
  const double = registryDouble(options.extraProviders ?? [])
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
  if (options.manual !== true) onTestFinished(() => { dispose(); root.remove() })

  const ghostNodes = (): Array<{ text: string, className: string }> => editor.getEditorState().read(() => {
    const found: Array<{ text: string, className: string }> = []
    const walk = (element: ElementNode): void => {
      for (const child of element.getChildren()) {
        if ($isInputGhostNode(child)) found.push({ text: child.__text, className: child.__className })
        else if ($isElementNode(child)) walk(child)
      }
    }
    walk($getRoot())
    return found
  })
  const ghostDom = (): Array<{ text: string | null, className: string, editable: string | null, hidden: string | null }> =>
    [...root.querySelectorAll('[data-composer-ghost]')].map((element) => ({
      text: element.textContent,
      className: (element as HTMLElement).className,
      editable: element.getAttribute('contenteditable'),
      hidden: element.getAttribute('aria-hidden'),
    }))
  const blockTypes = (): string[] => editor.getEditorState().read(() => {
    const block = $getRoot().getFirstChild()
    if (block === null || !$isElementNode(block)) return []
    return block.getChildren().map(child => child.getType())
  })
  const text = (): string => editor.getEditorState().read(() => $getRoot().getTextContent())

  return {
    runtime, editor, root, updates, ghostNodes, ghostDom, blockTypes, text, dispose,
    answer: double.answer, mount: double.mount,
  }
}

/** The chip document shared by the before/after tests. */
function seedChip(f: ReturnType<typeof bench>): void {
  f.runtime.setDraft('alpha')
  f.editor.update(() => {
    const root = $getRoot()
    root.clear()
    root.append($createParagraphNode().append(
      $createTextNode('alpha'),
      new ReferenceChipNode({
        source: 'reference', ref: '@a.md', label: 'a.md', appearance: 'file', clipboardText: '@a.md',
      }),
      $createTextNode(' tail'),
    ))
    root.selectEnd()
  }, { discrete: true })
}

it('inserts a ghost between leaves without changing the draft or its projections', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  expect(f.text()).toBe('alpha beta')

  f.answer({ ghosts: [{ at: 5, text: ' NEW', className: 'composer-ghost-add', data: { kind: 'add' } }] })
  await flush()

  expect(f.ghostDom()).toEqual([{ text: ' NEW', className: 'composer-ghost-add', editable: 'false', hidden: 'true' }])
  const [element] = [...f.root.querySelectorAll('[data-composer-ghost]')]
  expect(element?.getAttribute('data-kind')).toBe('add')
  // Ghost text is display-only: text, detect and clipboard projections stay put.
  expect(f.text()).toBe('alpha beta')
  expect(f.runtime.projection.detectText).toBe('alpha beta')
  expect(f.runtime.projection.clipboardText).toBe('alpha beta')
  expect(f.ghostNodes()).toEqual([{ text: ' NEW', className: 'composer-ghost-add' }])
})

it('moves and clears the ghost as answers and draft snapshots change', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer({ ghosts: [{ at: 5, text: 'X', className: 'composer-ghost-add' }] })
  await flush()
  expect(f.blockTypes()).toEqual(['text', 'composer-input-ghost', 'text'])

  f.answer({ ghosts: [{ at: 0, text: 'X', className: 'composer-ghost-add' }] })
  await flush()
  expect(f.blockTypes()).toEqual(['composer-input-ghost', 'text'])

  // A new draft re-asks the provider and rebuilds the ghost against it.
  f.runtime.setDraft('gamma')
  await flush()
  expect(f.ghostDom().map(ghost => ghost.text)).toEqual(['X'])
  expect(f.text()).toBe('gamma')

  f.answer({ ghosts: [] })
  await flush()
  expect(f.ghostDom()).toEqual([])
})

it('keeps the ghost while the caret and selection move', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer({ ghosts: [{ at: 5, text: 'X', className: 'composer-ghost-add' }] })
  await flush()
  expect(f.ghostDom()).toHaveLength(1)

  f.editor.update(() => {
    $getRoot().getAllTextNodes()[0]?.select(4, 4)
  }, { discrete: true })
  await flush()
  expect(f.runtime.projection.caret).toBe(4)
  expect(f.ghostDom()).toHaveLength(1)

  f.editor.update(() => {
    $getRoot().getAllTextNodes()[0]?.select(1, 3)
  }, { discrete: true })
  await flush()
  expect(f.runtime.projection.selection).toEqual({ start: 1, end: 3 })
  expect(f.ghostDom()).toHaveLength(1)
})

it('places ghosts before and after chips and never splits them', async () => {
  const f = bench()
  seedChip(f)
  expect(f.runtime.projection.detectText).toBe('alpha\uFFFC tail')

  f.answer({ ghosts: [
    { at: 0, text: '[', className: 'composer-ghost-add' },
    { at: 6, text: ']', className: 'composer-ghost-add' },
    { at: 11, text: '...', className: 'composer-ghost-add' },
  ] })
  await flush()

  expect(f.blockTypes()).toEqual([
    'composer-input-ghost', 'text', 'reference-chip', 'composer-input-ghost', 'text', 'composer-input-ghost',
  ])
  expect(f.ghostDom().map(ghost => ghost.text)).toEqual(['[', ']', '...'])
  expect(f.runtime.projection.detectText).toBe('alpha\uFFFC tail')
  expect(f.runtime.projection.clipboardText).toBe('alpha@a.md tail')
  expect(f.text()).toBe('alpha@a.md tail')
})

it('waits for an IME composition to end before painting ghosts', async () => {
  const f = bench()
  f.runtime.setDraft('alpha')

  f.root.dispatchEvent(new Event('compositionstart'))
  f.answer({ ghosts: [{ at: 2, text: 'ghost', className: 'composer-ghost-add' }] })
  await flush()
  expect(f.ghostDom()).toEqual([])
  expect(f.runtime.projection.detectText).toBe('alpha')

  f.root.dispatchEvent(new Event('compositionend'))
  await flush()
  expect(f.ghostDom().map(ghost => ghost.text)).toEqual(['ghost'])
  expect(f.text()).toBe('alpha')
})

it('keeps a ghost change out of the undo stack', async () => {
  const f = bench()
  f.runtime.setDraft('alpha')
  f.answer({ ghosts: [{ at: 0, text: 'proposal ', className: 'composer-ghost-add' }] })
  await flush()
  expect(f.ghostDom()).toHaveLength(1)

  expect(f.runtime.insertAsyncText({ start: 5, end: 5 }, '!')).toBe(true)
  await flush()
  expect(f.text()).toBe('alpha!')

  f.editor.dispatchCommand(UNDO_COMMAND, undefined)
  await flush()
  // One undo restores the text; the ghost is a re-collected display layer, not a history entry.
  expect(f.text()).toBe('alpha')
  expect(f.ghostDom()).toHaveLength(1)
  expect(f.runtime.projection.clipboardText).toBe('alpha')
})

it('never lets ghost text reach the submit-side projections', async () => {
  const f = bench()
  f.runtime.setDraft('alpha beta')
  f.answer({
    ranges: [{ start: 6, end: 10, className: 'composer-diff-remove' }],
    ghosts: [{ at: 5, text: ' (new words)', className: 'composer-ghost-add' }],
  })
  await flush()

  expect(f.ghostDom().map(ghost => ghost.text)).toEqual([' (new words)'])
  expect(f.runtime.projection.clipboardText).toBe('alpha beta')
  expect(f.runtime.projection.detectText).toBe('alpha beta')
  expect(f.text()).toBe('alpha beta')
})

it('clears ghosts on an empty answer, on provider removal and on dispose', async () => {
  const f = bench({ manual: true })
  try {
    f.runtime.setDraft('alpha')
    f.answer({ ghosts: [{ at: 0, text: 'one', className: 'composer-ghost-add' }] })
    await flush()
    expect(f.ghostDom()).toHaveLength(1)

    f.answer([])
    await flush()
    expect(f.ghostDom()).toEqual([])

    f.answer({ ghosts: [{ at: 0, text: 'two', className: 'composer-ghost-add' }] })
    await flush()
    expect(f.ghostDom()).toHaveLength(1)

    f.mount(false)
    await flush()
    expect(f.ghostDom()).toEqual([])
    expect(f.text()).toBe('alpha')

    f.mount(true)
    f.answer({ ghosts: [{ at: 0, text: 'three', className: 'composer-ghost-add' }] })
    await flush()
    expect(f.ghostDom()).toHaveLength(1)
    f.dispose()
    expect(f.ghostNodes()).toEqual([])
  } finally {
    f.root.remove()
  }
})

it('leaves the DOM exactly as before without a provider', async () => {
  const f = bench({ registry: false })
  f.runtime.setDraft('alpha beta')
  expect(f.ghostDom()).toEqual([])
  expect(f.blockTypes()).toEqual(['text'])
  expect(f.text()).toBe('alpha beta')
})

it('contains a throwing provider and drops invalid or oversized ghosts', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const f = bench({ extraProviders: [() => { throw new Error('boom') }] })
    f.runtime.setDraft('alpha')
    f.answer({ ghosts: [
      { at: 0, text: 'ok', className: 'composer-ghost-add' },
      { at: Number.NaN, text: 'bad-offset', className: 'composer-ghost-add' },
      { at: 1, text: '', className: 'composer-ghost-add' },
      { at: 1, text: 'x'.repeat(INPUT_GHOST_LIMITS.maxTextChars + 1), className: 'composer-ghost-add' },
    ] })
    await flush()
    expect(f.ghostDom().map(ghost => ghost.text)).toEqual(['ok'])
    expect(f.text()).toBe('alpha')
    expect(error).toHaveBeenCalled()
  } finally {
    error.mockRestore()
  }
})

it('normalizes ghost answers: clamped, ordered, count- and length-limited', () => {
  const normalized = normalizeInputGhosts([
    { at: 99, text: 'end', className: 'g' },
    { at: -3, text: 'start', className: 'g' },
  ], 10)
  expect(normalized.map(ghost => ghost.at)).toEqual([0, 10])

  const many: readonly InputGhostInsertion[] = Array.from({ length: 40 }, (_, index) => ({
    at: 0, text: `g${index}`, className: 'g',
  }))
  expect(normalizeInputGhosts(many, 10)).toHaveLength(INPUT_GHOST_LIMITS.maxInsertions)

  const long = normalizeInputGhosts([
    { at: 0, text: 'x'.repeat(1800), className: 'g' },
    { at: 1, text: 'y'.repeat(1800), className: 'g' },
    { at: 2, text: 'z'.repeat(1800), className: 'g' },
  ], 10)
  expect(long).toHaveLength(2)
  expect(normalizeInputGhosts([{ at: 0, text: 'x', className: '' }], 10)).toEqual([])
})
