/** The Composer model's private Lexical editor, projections, and node operations. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { LexicalEditor, NodeKey } from 'lexical'
import {
  $addUpdateTag, $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection,
  BLUR_COMMAND, CLEAR_HISTORY_COMMAND, COMMAND_PRIORITY_CRITICAL, createEditor, HISTORY_MERGE_TAG, PASTE_TAG,
  RootNode, SELECTION_CHANGE_COMMAND, SKIP_DOM_SELECTION_TAG,
} from 'lexical'
import { registerPlainText } from '@lexical/plain-text'
import { createEmptyHistoryState, registerHistory } from '@lexical/history'
import { mergeRegister } from '@lexical/utils'
import type { Occurrence, ReferenceInsert } from '../../contract/draft-editor.ts'
import { registerReferenceActivation } from './reference-activation.ts'
import { ReferenceChipNode, $createReferenceChipNode } from './chip-node.tsx'
import { refreshClaimDecoration, registerClaimDecoration } from './claim-decor.ts'
import type { InputDecorationAnswer, InputDecorationRange, InputGhostInsertion } from '../../contract/input-decorations.ts'
import type { InputDecorationRegistry } from '../decorations-service.ts'
import {
  applyInputGhosts, inputDecorationKey, inputGhostsKey, InputDecorationTextNode, InputGhostNode,
  normalizeInputDecorationRanges, normalizeInputGhosts, refreshInputDecorations, registerInputDecorations,
  $removeInputGhosts,
} from './decorations.ts'
import { registerTextRefDecoration, rescanTextRefs, TextRefNode } from './text-ref.ts'
import type { EditorProjection } from './projection.ts'
import { $composerLayout, $projectComposer, detectOffsetOfClipboardOffset } from './projection.ts'
import { $replaceDetectSpanWithNodes, $replaceDetectSpanWithText } from './span-map.ts'
import type { DetectSpan } from './span-map.ts'

type Lexicon = ReadonlyMap<'/' | '@', readonly string[]>

/** Model callbacks read at the same editor registration and update points. */
interface DraftEditorRuntimeDeps {
  readonly onUpdate: () => void
  readonly openReference: (source: string | undefined, reference: Pick<ReferenceInsert, 'ref' | 'appearance'>) => boolean
  readonly activeClaimToken: () => string | null
  readonly lexicon: () => Lexicon
  readonly resolveLexicon: () => ObservableSnapshot<Lexicon> | undefined
  /** Current draft revision (content generation); decoration providers see it. */
  readonly draftRev?: () => number
  /** Live input-decoration registry; undefined while no decoration plugin is mounted. */
  readonly inputDecorations?: () => InputDecorationRegistry | undefined
}

/**
 * Detect-projection and legacy reference placeholders stripped from every
 * external text entering the document (paste, persisted-draft seed): a chip
 * is the only legitimate source of U+FFFC in the detect projection, so a
 * literal one in text would forge chip positions.
 */
const REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu

/** Undo merge window for contiguous typing, in ms (the old machine's mergeWindowMs). */
const HISTORY_MERGE_DELAY_MS = 1000

/** One model-owned editor; registration and disposal remain with its model. */
export class DraftEditorRuntime {
  /** The editor bound by the Composer's contenteditable host. */
  readonly editor: LexicalEditor
  private projected: EditorProjection = { detectText: '', clipboardText: '', occurrences: [], selection: null, caret: null }
  /** Stable occurrence ids per chip NodeKey (undo restores keys, so ids survive it too). */
  private readonly occurrenceIds = new Map<NodeKey, number>()
  private occurrenceSeq = 0
  /** Live lexicon subscription disposer; undefined until the controller resolves. */
  private lexiconOff: (() => void) | undefined
  /** Live decoration roster subscription disposer; undefined until the registry resolves. */
  private decorationsOff: (() => void) | undefined
  /**
   * Decoration plan: the ranges the transforms read plus the snapshot and
   * selection they were answered for. Markup is valid only for that snapshot.
   */
  private readonly decorations: {
    ranges: readonly InputDecorationRange[]
    ghosts: readonly InputGhostInsertion[]
    key: string
    ghostKey: string
    snapshotKey: string
    selectionKey: string
  } = { ranges: [], ghosts: [], key: '', ghostKey: '', snapshotKey: '', selectionKey: '' }
  /** True while the root reports an IME composition: ghost repaints wait for its end. */
  private composing = false
  private readonly onCompositionStart = (): void => { this.composing = true }
  private readonly onCompositionEnd = (): void => {
    this.composing = false
    // Let the composition commit land, then repaint the pending plan.
    this.editor.update(() => {}, { onUpdate: () => { this.syncDecorations(true) } })
  }
  /** Set by the register disposer: no decoration work outlives the registration. */
  private closed = false

  /** @param deps - model callbacks used by editor listeners and transforms. */
  constructor(private readonly deps: DraftEditorRuntimeDeps) {
    this.editor = createEditor({
      namespace: 'dsh-composer',
      nodes: [ReferenceChipNode, TextRefNode, InputDecorationTextNode, InputGhostNode],
      onError: (error) => { throw error },
    })
  }

  /**
   * Install editor behavior after the model holds this runtime.
   * @returns unregister callback that also detaches the editor root.
   */
  register(): () => void {
    // A retained draft selection must not move keyboard focus back from another control.
    const preserveExternalSelection = (): false => {
      const root = this.editor.getRootElement()
      if (root !== null && !root.contains(root.ownerDocument.activeElement)) {
        $addUpdateTag(SKIP_DOM_SELECTION_TAG)
      }
      return false
    }
    const unregister = mergeRegister(
      registerPlainText(this.editor),
      this.editor.registerCommand(BLUR_COMMAND, () => {
        // Finish this batch before an explicit focus can restore its updated selection.
        this.editor.update(preserveExternalSelection, { discrete: true })
        return false
      }, COMMAND_PRIORITY_CRITICAL),
      this.editor.registerCommand(SELECTION_CHANGE_COMMAND, preserveExternalSelection, COMMAND_PRIORITY_CRITICAL),
      this.editor.registerNodeTransform(RootNode, preserveExternalSelection),
      registerReferenceActivation(this.editor, (source, reference) =>
        this.deps.openReference(source, reference)),
      registerHistory(this.editor, createEmptyHistoryState(), HISTORY_MERGE_DELAY_MS),
      this.editor.registerUpdateListener(() => {
        this.deps.onUpdate()
        this.syncDecorations()
      }),
      registerClaimDecoration(this.editor, () => this.deps.activeClaimToken()),
      registerTextRefDecoration(this.editor, () => this.deps.lexicon(), () => this.deps.activeClaimToken()),
      registerInputDecorations(this.editor, () => this.decorations.ranges),
      this.editor.registerRootListener((root, prevRoot) => {
        if (prevRoot !== null) {
          prevRoot.removeEventListener('compositionstart', this.onCompositionStart)
          prevRoot.removeEventListener('compositionend', this.onCompositionEnd)
        }
        if (root !== null) {
          root.addEventListener('compositionstart', this.onCompositionStart)
          root.addEventListener('compositionend', this.onCompositionEnd)
        }
      }),
      () => { this.lexiconOff?.() },
    )
    return () => {
      this.closed = true
      this.decorationsOff?.()
      this.decorationsOff = undefined
      try {
        this.editor.update(() => { $removeInputGhosts() }, { tag: HISTORY_MERGE_TAG })
      } catch {
        // The editor may already be mid-teardown; the root detach below still drops the DOM.
      }
      unregister()
      this.editor.setRootElement(null)
    }
  }

  /** The latest committed editor projection. */
  get projection(): EditorProjection {
    return this.projected
  }

  /**
   * Run one editor edit whose result is observable on return. At the top
   * level this is a discrete update. Inside this editor's own update —
   * command handlers land here synchronously (space/enter picks, paste) —
   * $-functions are already legal, and wrapping them in update() would DEFER
   * them past the synchronous bail answer (and a nested discrete throws);
   * the body runs directly and the outer update commits it.
   * @param fn - the $-edit body.
   */
  private applyEdit(fn: () => void, tag?: string): void {
    if (this.editor._updating) {
      // Nested application joins the enclosing update (the PASTE_COMMAND
      // dispatch path always lands here), so the tag attaches to that update.
      if (tag !== undefined) $addUpdateTag(tag)
      fn()
      return
    }
    this.editor.update(fn, { discrete: true, ...(tag === undefined ? {} : { tag }) })
  }

  /**
   * Subscribe the text-ref re-scan to the controller's lexicon once the
   * controller resolves. The deps thunk cannot resolve at construction (the
   * shell is created inside the sessions provide materialization), so the
   * first interactive updates retry until it can.
   */
  private ensureLexiconSubscription(): void {
    if (this.lexiconOff !== undefined) return
    const lexicon = this.deps.resolveLexicon()
    if (lexicon === undefined) return
    this.lexiconOff = lexicon.subscribe(() => { rescanTextRefs(this.editor) })
  }

  /**
   * Re-project inside the existing editor update callback.
   * @returns the projection preceding this read.
   */
  refreshProjection(): EditorProjection {
    this.ensureLexiconSubscription()
    const prev = this.projected
    this.projected = this.editor.getEditorState().read(() =>
      $projectComposer(key => this.occurrenceIdOf(key)))
    return prev
  }

  private occurrenceIdOf(key: NodeKey): number {
    const existing = this.occurrenceIds.get(key)
    if (existing !== undefined) return existing
    this.occurrenceSeq += 1
    this.occurrenceIds.set(key, this.occurrenceSeq)
    return this.occurrenceSeq
  }

  // ---- input decorations ----

  /**
   * Reconcile the decoration plan with the draft snapshot. Runs after every
   * commit: a content or revision change re-asks the registered providers;
   * a selection-only change drops the markup, because a range list is valid
   * only for the snapshot (text, revision, selection) it was answered for.
   * @param force - re-ask and repaint even when the snapshot is unchanged
   * (roster change, provider registration).
   */
  private syncDecorations(force = false): void {
    if (this.closed) return
    // An IME owns the document while composing: repainting ghost nodes there
    // would split or replace leaves under the composition.
    if (this.composing || this.editor.isComposing()) return
    this.ensureDecorationsSubscription()
    const selection = this.projected.selection
    const selectionKey = selection === null ? '' : `${selection.start}:${selection.end}`
    const snapshotKey = `${this.deps.draftRev?.() ?? 0}\u0000${this.projected.detectText}`
    const state = this.decorations
    if (force || snapshotKey !== state.snapshotKey) {
      state.snapshotKey = snapshotKey
      state.selectionKey = selectionKey
      const plan = this.collectDecorations()
      this.applyDecorations(plan.ranges, plan.ghosts, true)
      return
    }
    if (selectionKey !== state.selectionKey) {
      state.selectionKey = selectionKey
      if (state.ranges.length > 0) {
        // Ghosts survive selection moves: only the snapshot-tied ranges drop.
        this.applyDecorations([], state.ghosts, false)
      }
    }
  }

  /**
   * Subscribe the decoration plan to the registry's roster once it resolves
   * (a plugin may mount after this editor).
   */
  private ensureDecorationsSubscription(): void {
    if (this.decorationsOff !== undefined) return
    const registry = this.deps.inputDecorations?.()
    if (registry === undefined) return
    this.decorationsOff = registry.observe(() => { this.syncDecorations(true) })
  }

  /**
   * Ask every registered provider about the current draft and normalize the
   * answers into one plan. Provider failures are contained: the remaining
   * providers and the editor keep working.
   * @returns the applicable ranges in draft order.
   */
  private collectDecorations(): {
    readonly ranges: readonly InputDecorationRange[]
    readonly ghosts: readonly InputGhostInsertion[]
  } {
    const registry = this.deps.inputDecorations?.()
    if (registry === undefined) return { ranges: [], ghosts: [] }
    const snapshot = {
      detectText: this.projected.detectText,
      draftRev: this.deps.draftRev?.() ?? 0,
    }
    const ranges: InputDecorationRange[] = []
    const ghosts: InputGhostInsertion[] = []
    for (const provider of registry.providers()) {
      try {
        const answer = provider(snapshot)
        if (Array.isArray(answer)) {
          ranges.push(...answer)
        } else if (answer !== null && typeof answer === 'object') {
          // Array.isArray does not narrow a readonly array out of the else branch.
          const extended = answer as InputDecorationAnswer
          if (Array.isArray(extended.ranges)) ranges.push(...extended.ranges)
          if (Array.isArray(extended.ghosts)) ghosts.push(...extended.ghosts)
        }
      } catch (error) {
        console.error('[ui-conversation] input decoration provider failed:', error)
      }
    }
    return {
      ranges: normalizeInputDecorationRanges(ranges, snapshot.detectText.length),
      ghosts: normalizeInputGhosts(ghosts, snapshot.detectText.length),
    }
  }

  /**
   * Publish one plan to the range transforms. An unchanged plan (and an empty
   * plan over undecorated text) costs no editor update, so an editor without
   * providers behaves exactly as before.
   * @param ranges - normalized plan.
   * @param force - repaint even when the plan key is unchanged (the text nodes
   * may have been rebuilt under the same plan).
   */
  private applyDecorations(
    ranges: readonly InputDecorationRange[],
    ghosts: readonly InputGhostInsertion[],
    force: boolean,
  ): void {
    if (this.closed) return
    const rangeKey = inputDecorationKey(ranges)
    const ghostKey = inputGhostsKey(ghosts)
    const rangesChanged = force || rangeKey !== this.decorations.key
    const ghostsChanged = force || ghostKey !== this.decorations.ghostKey
    if (!rangesChanged && !ghostsChanged) return
    const hadRanges = this.decorations.ranges.length > 0
    const hadGhosts = this.decorations.ghosts.length > 0
    const nextRanges = rangesChanged ? ranges : this.decorations.ranges
    const nextGhosts = ghostsChanged ? ghosts : this.decorations.ghosts
    // Nothing to clear and nothing painted: skip the commit even on a forced
    // roster replay, so an editor without providers behaves exactly as before.
    if (nextRanges.length === 0 && nextGhosts.length === 0 && !hadRanges && !hadGhosts) return
    if (rangesChanged) {
      this.decorations.ranges = nextRanges
      this.decorations.key = rangeKey
    }
    if (ghostsChanged) {
      this.decorations.ghosts = nextGhosts
      this.decorations.ghostKey = ghostKey
    }
    if (ghostsChanged) applyInputGhosts(this.editor, nextGhosts)
    if (rangesChanged) refreshInputDecorations(this.editor)
  }

  /**
   * Replace the whole draft (persisted-draft seed and programmatic writes).
   * Placeholder-sanitized; newlines split paragraphs; the caret lands at the
   * end. Merged into history so a seed is not an undoable step of its own.
   * @param text - the full next draft.
   */
  setDraft(text: string): void {
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, '')
    if (clean === this.projection.clipboardText) return
    this.editor.update(() => { this.$writeDraft(clean) }, { discrete: true, tag: HISTORY_MERGE_TAG })
  }

  /**
   * Programmatic replacement, undoable with one Ctrl+Z: the whole draft is
   * replaced as its OWN history step, unlike the merged seed via setDraft.
   * No HISTORY_MERGE_TAG here on purpose — one update becomes one undo entry.
   * @param text - the full next draft.
   * @returns true when the draft changed; false when it already equals text.
   */
  replaceDraft(text: string): boolean {
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, '')
    if (clean === this.projection.clipboardText) return false
    this.editor.update(() => { this.$writeDraft(clean) }, { discrete: true })
    return true
  }

  /**
   * Replace the document with the given plain text (placeholder-sanitized,
   * newlines split into paragraphs, caret at the end). Must run inside an
   * editor update; the caller owns the history tag choice.
   * @param clean - sanitized text.
   */
  private $writeDraft(clean: string): void {
    const root = $getRoot()
    root.clear()
    for (const line of clean.split('\n')) {
      const paragraph = $createParagraphNode()
      if (line !== '') paragraph.append($createTextNode(line))
      root.append(paragraph)
    }
    root.selectEnd()
  }

  /**
   * Insert pasted plain text over the current editor selection
   * (placeholder-sanitized). The paste event's own default is suppressed by
   * the caller; PASTE_TAG makes the paste its own history boundary, so one
   * undo never removes both the paste and typing inside the merge window.
   * @param text - pasted plain text.
   */
  paste(text: string): void {
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, '')
    if (clean === '') return
    this.applyEdit(() => {
      const selection = $getSelection()
      if ($isRangeSelection(selection)) {
        selection.insertText(clean)
        return
      }
      // No selection yet (never-focused surface): land at the document end,
      // growing the first paragraph when the tree is empty.
      const root = $getRoot()
      if (root.getChildrenSize() === 0) root.append($createParagraphNode())
      root.selectEnd().insertText(clean)
    }, PASTE_TAG)
  }

  /**
   * The live selection as a detect-coordinate span (menu-launcher synthetic
   * hits replace it on pick); an absent selection answers a collapsed span at
   * the document end.
   * @returns the ordered [start, end) span in detect coordinates.
   */
  caretSpan(): { start: number; end: number } {
    if (this.projection.selection !== null) return this.projection.selection
    const at = this.projection.detectText.length
    return { start: at, end: at }
  }

  /**
   * Replace a mapped span without applying the model's phase or revision guards.
   * @param span - detect-coordinate range.
   * @param text - inserted text.
   * @returns whether the range mapped and the edit applied.
   */
  replaceText(span: DetectSpan, text: string): boolean {
    let applied = false
    this.applyEdit(() => {
      applied = $replaceDetectSpanWithText(span, text)
    })
    return applied
  }

  /**
   * Insert an asynchronous text result as one independent undo operation.
   * @param span - owner-validated insertion range.
   * @param text - text sanitized with the same rules as paste.
   * @returns whether the range mapped and the edit applied.
   */
  insertAsyncText(span: DetectSpan, text: string): boolean {
    let applied = false
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, '')
    this.applyEdit(() => { applied = $replaceDetectSpanWithText(span, clean) }, PASTE_TAG)
    return applied
  }

  /**
   * Insert a reference chip with the existing trailing-space rule.
   * @param span - detect-coordinate range.
   * @param ref - reference fields.
   * @param tail - the character following the range before editing.
   * @returns whether the range mapped and the edit applied.
   */
  insertReference(span: DetectSpan, ref: ReferenceInsert, tail: string): boolean {
    let applied = false
    this.applyEdit(() => {
      const nodes = tail === ' '
        ? [$createReferenceChipNode(ref)]
        : [$createReferenceChipNode(ref), $createTextNode(' ')]
      applied = $replaceDetectSpanWithNodes(span, nodes)
    })
    return applied
  }

  /**
   * Insert an ordered file-reference batch after the live selection without deleting it.
   * @param references - validated references in source order.
   * @returns whether the live insertion position accepted the batch.
   */
  insertFileReferences(references: readonly ReferenceInsert[]): boolean {
    if (references.length === 0) return true
    let applied = false
    this.applyEdit(() => {
      const projection = $projectComposer(key => this.occurrenceIdOf(key))
      const at = projection.selection?.end ?? projection.detectText.length
      const before = projection.detectText.slice(0, at)
      const nodes = references.flatMap(ref => [$createReferenceChipNode(ref), $createTextNode(' ')])
      if (before !== '' && !/\s$/u.test(before)) nodes.unshift($createTextNode(' '))
      applied = $replaceDetectSpanWithNodes({ start: at, end: at }, nodes)
    }, PASTE_TAG)
    return applied
  }

  /** Refresh claim-token decoration after the model's claim changes. */
  refreshClaimDecoration(): void {
    refreshClaimDecoration(this.editor)
  }

  /**
   * Clear committed content using the model's suffix decision inside the editor update.
   * @param prefixLength - returns the clipboard-prefix length to remove, or null to clear the root.
   */
  clearCommittedDraft(prefixLength: (clipboardText: string) => number | null): void {
    this.editor.update(() => {
      const layout = $composerLayout()
      const length = prefixLength(layout.clipboardText)
      if (length !== null) {
        $replaceDetectSpanWithText(
          { start: 0, end: detectOffsetOfClipboardOffset(layout, length) }, '',
        )
        return
      }
      const root = $getRoot()
      root.clear()
      root.selectEnd()
    }, { discrete: true, tag: HISTORY_MERGE_TAG })
  }

  /**
   * Rebuild one model-selected failure snapshot, creating fresh reference nodes.
   * @param draft - clipboard text.
   * @param occurrences - reference occurrences in clipboard order.
   */
  restoreDraft(draft: string, occurrences: readonly Occurrence[]): void {
    this.editor.update(() => {
      const root = $getRoot()
      root.clear()
      let paragraph = $createParagraphNode()
      root.append(paragraph)
      const appendText = (text: string): void => {
        const lines = text.split('\n')
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]
          if (line !== '') paragraph.append($createTextNode(line))
          if (i < lines.length - 1) {
            paragraph = $createParagraphNode()
            root.append(paragraph)
          }
        }
      }
      let cursor = 0
      for (const occurrence of occurrences) {
        appendText(draft.slice(cursor, occurrence.offset))
        paragraph.append(new ReferenceChipNode({
          source: occurrence.source,
          ref: occurrence.ref,
          label: occurrence.label,
          ...(occurrence.appearance === undefined ? {} : { appearance: occurrence.appearance }),
          clipboardText: occurrence.clipboardText,
        }, occurrence.invalid === true))
        cursor = occurrence.offset + occurrence.length
      }
      appendText(draft.slice(cursor))
      root.selectEnd()
    }, { discrete: true, tag: HISTORY_MERGE_TAG })
  }

  /** Cut the editor's undo history after a committed clear or restoration. */
  clearHistory(): void {
    this.editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined)
  }
}
