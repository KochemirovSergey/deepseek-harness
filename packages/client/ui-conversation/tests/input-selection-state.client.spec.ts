/** Selection publication: caret and range selection reach InputState without moving draftRev. */
import { Context } from '@deepseek-ai/cordis'
import { $getRoot, $isElementNode, $isTextNode, $setSelection } from 'lexical'
import { expect, it, vi } from 'vitest'
import { SessionInputShell, type SessionInputDeps } from '../src/client/input/facade.ts'

/** Registry stub: one inert provider, so the shell publishes selection changes. */
function selectionRegistry(): NonNullable<SessionInputDeps['inputDecorations']> {
  return () => ({
    providers: () => [() => []],
    observe: () => () => {},
  }) as never
}

function shell(publishSelection = true): SessionInputShell {
  return new SessionInputShell({
    actx: new Context(),
    defaultSink: vi.fn(),
    commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: () => '' },
    ...(publishSelection ? { inputDecorations: selectionRegistry() } : {}),
  })
}

it('publishes the caret after a draft seed at the current revision', async () => {
  const input = shell()
  try {
    input.setDraft('alpha beta')
    await vi.waitFor(() => { expect(input.state.getSnapshot().draft).toBe('alpha beta') })
    const snapshot = input.state.getSnapshot()
    expect(snapshot.caret).toBe(10)
    expect(snapshot.selection?.start).toBe(10)
    expect(snapshot.selection?.end).toBe(10)
    expect(snapshot.selection?.draftRev).toBe(snapshot.draftRev)
  } finally { input.dispose() }
})

it('publishes a range selection without changing the draft revision', async () => {
  const input = shell()
  try {
    input.setDraft('alpha beta')
    await vi.waitFor(() => { expect(input.state.getSnapshot().draft).toBe('alpha beta') })
    const before = input.state.getSnapshot()
    input.editor.update(() => {
      const block = $getRoot().getFirstChild()
      if (block === null || !$isElementNode(block)) return
      const leaf = block.getFirstChild()
      if (leaf === null || !$isTextNode(leaf)) return
      const selection = leaf.select(0, 0)
      selection.focus.set(selection.anchor.key, 5, selection.anchor.type)
      $setSelection(selection)
    })
    await vi.waitFor(() => {
      const snapshot = input.state.getSnapshot()
      expect(snapshot.selection?.start).toBe(0)
      expect(snapshot.selection?.end).toBe(5)
    })
    const after = input.state.getSnapshot()
    expect(after.caret).toBeNull()
    expect(after.draftRev).toBe(before.draftRev)
  } finally { input.dispose() }
})

it('keeps the no-publish-per-caret contract while no provider is mounted', async () => {
  const input = shell(false)
  try {
    input.setDraft('hello')
    await vi.waitFor(() => { expect(input.state.getSnapshot().draft).toBe('hello') })
    const before = input.state.getSnapshot()
    input.editor.update(() => {
      const block = $getRoot().getFirstChild()
      if (block === null || !$isElementNode(block)) return
      const leaf = block.getFirstChild()
      if (leaf === null || !$isTextNode(leaf)) return
      leaf.select(1, 1)
    }, { discrete: true })
    expect(input.state.getSnapshot()).toBe(before)
  } finally { input.dispose() }
})
