// @vitest-environment jsdom
/** Programmatic draft replacement: one Ctrl+Z step, unlike the merged seed. */
import { $getRoot, UNDO_COMMAND } from 'lexical'
import { expect, it, onTestFinished } from 'vitest'
import { DraftEditorRuntime } from '../src/client/input/editor/runtime.ts'

/** Let the editor commit its queued update. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

/** One live composer runtime over a jsdom contenteditable. */
function bench() {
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
    },
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => new Map(),
    resolveLexicon: () => undefined,
    draftRev: () => rev,
  })
  const dispose = runtime.register()
  const root = document.createElement('div')
  root.contentEditable = 'true'
  document.body.append(root)
  runtime.editor.setRootElement(root)
  onTestFinished(() => { dispose(); root.remove() })
  const text = (): string => runtime.editor.getEditorState().read(() => $getRoot().getTextContent())
  const undo = (): void => { runtime.editor.dispatchCommand(UNDO_COMMAND, undefined) }
  return { runtime, editor: runtime.editor, text, undo }
}

it('replaceDraft changes the text and creates exactly one undo step', async () => {
  const f = bench()
  f.runtime.setDraft('старый')
  await flush()
  expect(f.text()).toBe('старый')

  expect(f.runtime.replaceDraft('новый')).toBe(true)
  await flush()
  expect(f.text()).toBe('новый')
  expect(f.runtime.projection.clipboardText).toBe('новый')

  f.undo()
  await flush()
  expect(f.text()).toBe('старый')
  // The seed itself never became an undo step: a second undo changes nothing.
  f.undo()
  await flush()
  expect(f.text()).toBe('старый')
})

it('keeps setDraft a merged seed without an undo step of its own', async () => {
  const f = bench()
  f.runtime.setDraft('первый')
  await flush()
  f.runtime.setDraft('второй')
  await flush()
  expect(f.text()).toBe('второй')

  f.undo()
  await flush()
  // No entry existed for either seed: the draft stays as it is.
  expect(f.text()).toBe('второй')
})

it('replaces the draft with empty text as one undoable step', async () => {
  const f = bench()
  f.runtime.setDraft('текст')
  await flush()
  expect(f.runtime.replaceDraft('')).toBe(true)
  await flush()
  expect(f.text()).toBe('')

  f.undo()
  await flush()
  expect(f.text()).toBe('текст')
})

it('is a no-op for the same text and does not add a second step', async () => {
  const f = bench()
  f.runtime.setDraft('один')
  await flush()
  expect(f.runtime.replaceDraft('два')).toBe(true)
  await flush()
  expect(f.runtime.replaceDraft('два')).toBe(false)
  await flush()

  f.undo()
  await flush()
  expect(f.text()).toBe('один')
  f.undo()
  await flush()
  expect(f.text()).toBe('один')
})
