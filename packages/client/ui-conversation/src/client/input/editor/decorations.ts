/**
 * Input decorations: arbitrary styled ranges inside the composer draft. A
 * provider answers with detect-coordinate ranges; this module keeps the
 * document in step with them by splitting text leaves on the range boundaries
 * and carrying the class/data on a text-node subclass.
 *
 * Text is never touched: only leaf boundaries and the decoration attributes
 * change. The subclass is not "simple text", so normalization never merges it
 * back into a plain sibling and the decorated bounds survive typing. Chips are
 * not TextNodes and text references have their own node class, so neither is
 * ever split or restyled here.
 *
 * Ghost insertions are display-only DecoratorNodes placed between text leaves.
 * They are inlined into the editor state (so Lexical keeps the caret and IME
 * around them) but contribute nothing to either projection, the clipboard, the
 * submit payload, or undo: their text lives in the node's DOM, not in
 * `getTextContent()`.
 */
import type {
  EditorConfig, ElementNode, LexicalEditor, LexicalNode, NodeKey, SerializedLexicalNode, SerializedTextNode,
} from 'lexical'
import {
  $createParagraphNode, $createTextNode, $getRoot, $isElementNode, $isTextNode, DecoratorNode,
  HISTORY_MERGE_TAG, TextNode,
} from 'lexical'
import { mergeRegister } from '@lexical/utils'
import type { InputDecorationRange, InputGhostInsertion } from '../../contract/input-decorations.ts'
import { INPUT_GHOST_LIMITS } from '../../contract/input-decorations.ts'
import { $composerLayout } from './projection.ts'

/** Stable Lexical type tag of a range-decorated text leaf. */
export const INPUT_DECORATION_TYPE = 'composer-input-decoration'

/** JSON form of one decorated text leaf. */
export type SerializedInputDecorationTextNode = SerializedTextNode & {
  readonly className: string
  readonly data?: Readonly<Record<string, string>>
}

/**
 * A text leaf whose DOM carries one provider class (and optional data
 * attributes). Its type tag is not `text`, so it is never treated as simple
 * text: normalization leaves its bounds alone.
 */
export class InputDecorationTextNode extends TextNode {
  /** CSS class list carried by the leaf. */
  __className: string
  /** Optional `data-*` payload carried by the leaf. */
  __data: Readonly<Record<string, string>> | undefined

  /**
   * @param text - leaf text.
   * @param className - CSS class list for the leaf element.
   * @param data - optional `data-*` payload.
   * @param key - existing NodeKey (clones only).
   */
  constructor(text: string, className: string, data?: Readonly<Record<string, string>>, key?: NodeKey) {
    super(text, key)
    this.__className = className
    this.__data = data
  }

  /** Lexical node registry type tag. */
  static override getType(): string {
    return INPUT_DECORATION_TYPE
  }

  /**
   * Clone with identity (Lexical writable-copy contract).
   * @param node - node to clone.
   * @returns a copy carrying the same NodeKey.
   */
  static override clone(node: InputDecorationTextNode): InputDecorationTextNode {
    return new InputDecorationTextNode(node.__text, node.__className, node.__data, node.__key)
  }

  /**
   * Rebuild one decorated leaf from its JSON form.
   * @param json - serialized node.
   * @returns a fresh node.
   */
  static override importJSON(json: SerializedInputDecorationTextNode): InputDecorationTextNode {
    const node = new InputDecorationTextNode(json.text, json.className, json.data)
    node.setFormat(json.format)
    node.setDetail(json.detail)
    node.setMode(json.mode)
    node.setStyle(json.style)
    return node
  }

  /** Serialize to the JSON node form. */
  override exportJSON(): SerializedInputDecorationTextNode {
    return {
      ...super.exportJSON(),
      type: INPUT_DECORATION_TYPE,
      className: this.__className,
      ...(this.__data === undefined ? {} : { data: this.__data }),
    }
  }

  /**
   * The class list this leaf renders with.
   * @returns the provider-supplied class list.
   */
  getClassName(): string {
    return this.getLatest().__className
  }

  /**
   * The optional data payload this leaf renders with.
   * @returns the provider-supplied `data-*` payload.
   */
  getDecorationData(): Readonly<Record<string, string>> | undefined {
    return this.getLatest().__data
  }

  /** Style the span the base TextNode mounts. */
  override createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config)
    const node = this.getLatest()
    addClasses(dom, node.__className)
    dom.setAttribute('data-composer-decoration', '')
    if (node.__data !== undefined) {
      for (const [attribute, value] of Object.entries(node.__data)) dom.setAttribute(`data-${attribute}`, value)
    }
    return dom
  }

  /** Keep the decoration attributes in step when the node updates in place. */
  override updateDOM(prevNode: this, dom: HTMLElement, config: EditorConfig): boolean {
    if (super.updateDOM(prevNode, dom, config)) return true
    const node = this.getLatest()
    if (prevNode.__className !== node.__className) {
      removeClasses(dom, prevNode.__className)
      addClasses(dom, node.__className)
    }
    if (prevNode.__data !== node.__data) {
      if (prevNode.__data !== undefined) {
        for (const attribute of Object.keys(prevNode.__data)) dom.removeAttribute(`data-${attribute}`)
      }
      if (node.__data !== undefined) {
        for (const [attribute, value] of Object.entries(node.__data)) dom.setAttribute(`data-${attribute}`, value)
      }
    }
    return false
  }
}

/**
 * Create one decorated text leaf.
 * @param text - leaf text.
 * @param className - CSS class list.
 * @param data - optional data payload.
 * @returns the new node.
 */
export function $createInputDecorationTextNode(
  text: string, className: string, data?: Readonly<Record<string, string>>,
): InputDecorationTextNode {
  return new InputDecorationTextNode(text, className, data)
}

/**
 * Type guard for {@link InputDecorationTextNode}.
 * @param node - candidate node.
 * @returns whether the node is a decorated text leaf.
 */
export function $isInputDecorationTextNode(
  node: LexicalNode | null | undefined,
): node is InputDecorationTextNode {
  return node instanceof InputDecorationTextNode
}

/**
 * Normalize one provider round before it reaches the editor: integer offsets
 * clamped to the draft, empty and malformed ranges dropped, ranges ordered by
 * start, and any range overlapping an accepted earlier one dropped whole (the
 * earlier provider owns the overlap).
 * @param ranges - raw provider answers in registration order.
 * @param textLength - detect length of the draft the ranges answer about.
 * @returns the applicable ranges in draft order.
 */
export function normalizeInputDecorationRanges(
  ranges: readonly InputDecorationRange[], textLength: number,
): readonly InputDecorationRange[] {
  const candidates: InputDecorationRange[] = []
  for (const range of ranges) {
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) continue
    if (typeof range.className !== 'string' || range.className.trim() === '') continue
    const start = Math.max(0, Math.trunc(range.start))
    const end = Math.min(textLength, Math.trunc(range.end))
    if (end <= start) continue
    candidates.push({
      start, end, className: range.className,
      ...(range.data === undefined ? {} : { data: range.data }),
    })
  }
  candidates.sort((left, right) => left.start - right.start)
  const accepted: InputDecorationRange[] = []
  for (const candidate of candidates) {
    const previous = accepted[accepted.length - 1]
    if (previous !== undefined && candidate.start < previous.end) continue
    accepted.push(candidate)
  }
  return accepted
}

/**
 * Stable identity of one normalized range list, so an unchanged plan triggers
 * no editor update.
 * @param ranges - normalized ranges.
 * @returns a comparable key.
 */
export function inputDecorationKey(ranges: readonly InputDecorationRange[]): string {
  return ranges.map(range => `${range.start}:${range.end}:${range.className}:${dataKey(range.data)}`).join('\u0001')
}

/**
 * Register the range transforms. They run for plain text leaves (style the
 * range) and for decorated leaves (drop or replace stale markup); text
 * references and chips have their own node classes and are never visited.
 * @param editor - the shell-owned editor.
 * @param rangesOf - live plan accessor (empty while no provider answers).
 * @returns the unregister disposer.
 */
export function registerInputDecorations(
  editor: LexicalEditor,
  rangesOf: () => readonly InputDecorationRange[],
): () => void {
  const sync = (node: TextNode): void => { $syncInputDecorationLeaf(node, rangesOf()) }
  return mergeRegister(
    editor.registerNodeTransform(TextNode, sync),
    editor.registerNodeTransform(InputDecorationTextNode, sync),
  )
}

/**
 * Nudge every text leaf dirty so the range transforms re-run after a plan or
 * roster change (transforms only visit dirty nodes). Merged into the previous
 * history entry: a restyle is never an undo step of its own.
 * @param editor - the shell-owned editor.
 */
export function refreshInputDecorations(editor: LexicalEditor): void {
  editor.update(() => {
    for (const node of $getRoot().getAllTextNodes()) node.markDirty()
  }, { tag: HISTORY_MERGE_TAG })
}

/**
 * Bring one text leaf in step with the plan: split it on the range boundaries
 * crossing it, then decorate (or strip) each resulting part.
 * @param node - the dirty leaf.
 * @param ranges - normalized plan.
 */
function $syncInputDecorationLeaf(node: TextNode, ranges: readonly InputDecorationRange[]): void {
  const decorated = $isInputDecorationTextNode(node)
  if (ranges.length === 0 || node.getTextContent() === '') {
    if (decorated) $replaceWithPlain(node)
    return
  }
  const layout = $composerLayout()
  const segment = layout.byKey.get(node.getKey())
  if (segment === undefined || segment.kind !== 'text' || segment.detectLength === 0) return
  const start = segment.detectStart
  const end = start + segment.detectLength
  const cuts: number[] = []
  for (const range of ranges) {
    if (range.start > start && range.start < end) cuts.push(range.start - start)
    if (range.end > start && range.end < end) cuts.push(range.end - start)
  }
  const leaves = cuts.length === 0
    ? [node]
    : node.splitText(...new Set(cuts.sort((left, right) => left - right)))
  let offset = start
  for (const leaf of leaves) {
    const length = leaf.getTextContentSize()
    $applyLeafDecoration(leaf, coveringRange(ranges, offset, offset + length))
    offset += length
  }
}

/**
 * One detect offset resolved to its covering range.
 * @param ranges - normalized, start-ordered plan.
 * @param start - part's first detect offset.
 * @param end - part's exclusive detect end.
 * @returns the range covering the whole part, or undefined.
 */
function coveringRange(
  ranges: readonly InputDecorationRange[], start: number, end: number,
): InputDecorationRange | undefined {
  for (const range of ranges) {
    if (range.start > start) return undefined
    if (range.end >= end) return range
  }
  return undefined
}

/**
 * Style one leaf part for its range (or drop markup that no range covers).
 * @param leaf - part produced by the boundary split.
 * @param hit - range covering the whole part.
 */
function $applyLeafDecoration(leaf: TextNode, hit: InputDecorationRange | undefined): void {
  const decorated = $isInputDecorationTextNode(leaf)
  if (hit === undefined) {
    if (decorated) $replaceWithPlain(leaf)
    return
  }
  if (decorated && leaf.getClassName() === hit.className
    && sameDecorationData(leaf.getDecorationData(), hit.data)) return
  const replacement = $createInputDecorationTextNode(leaf.getTextContent(), hit.className, hit.data)
  copyTextAttributes(replacement, leaf)
  leaf.replace(replacement)
}

/**
 * Drop the decoration while keeping text and text attributes.
 * @param node - decorated leaf.
 * @returns the plain replacement node.
 */
function $replaceWithPlain(node: InputDecorationTextNode): TextNode {
  const plain = $createTextNode(node.getTextContent())
  copyTextAttributes(plain, node)
  return node.replace(plain)
}

/**
 * Carry the plain-text attributes across a node replacement (format, style,
 * detail, mode) so decoration never restyles the text itself.
 * @param target - replacement node.
 * @param source - node being replaced.
 */
function copyTextAttributes(target: TextNode, source: TextNode): void {
  target.setFormat(source.getFormat())
  target.setDetail(source.getDetail())
  target.setMode(source.getMode())
  target.setStyle(source.getStyle())
}

/** Comparable form of one data payload. */
function dataKey(data: Readonly<Record<string, string>> | undefined): string {
  if (data === undefined) return ''
  return Object.keys(data).sort().map(key => `${key}=${data[key] ?? ''}`).join(',')
}

/** Equality of two data payloads (undefined = no payload). */
function sameDecorationData(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every(key => right[key] === left[key])
}

/** Add a space-separated class list to an element. */
function addClasses(element: HTMLElement, classNames: string): void {
  for (const name of classNames.split(/\s+/u)) if (name !== '') element.classList.add(name)
}

/** Remove a space-separated class list from an element. */
function removeClasses(element: HTMLElement, classNames: string): void {
  for (const name of classNames.split(/\s+/u)) if (name !== '') element.classList.remove(name)
}
/** Stable Lexical type tag of a display-only ghost insertion. */
export const INPUT_GHOST_TYPE = 'composer-input-ghost'

/** JSON form of one ghost insertion. */
export type SerializedInputGhostNode = SerializedLexicalNode & {
  readonly text: string
  readonly className: string
  readonly data?: Readonly<Record<string, string>>
}

/**
 * A display-only insertion between draft leaves. Its DOM carries the text; its
 * Lexical text content is empty, so both projections, the clipboard and submit
 * never see it. `contenteditable=false` keeps the caret and IME out of the ghost.
 */
export class InputGhostNode extends DecoratorNode<null> {
  /** Display text; not part of the draft. */
  __text: string
  /** CSS class list carried by the ghost element. */
  __className: string
  /** Optional `data-*` payload carried by the ghost element. */
  __data: Readonly<Record<string, string>> | undefined

  /**
   * @param text - display text.
   * @param className - CSS class list for the ghost element.
   * @param data - optional `data-*` payload.
   * @param key - existing NodeKey (clones only).
   */
  constructor(text: string, className: string, data?: Readonly<Record<string, string>>, key?: NodeKey) {
    super(key)
    this.__text = text
    this.__className = className
    this.__data = data
  }

  /** Lexical node registry type tag. */
  static override getType(): string {
    return INPUT_GHOST_TYPE
  }

  /**
   * Clone with identity (Lexical writable-copy contract).
   * @param node - node to clone.
   * @returns a copy carrying the same NodeKey.
   */
  static override clone(node: InputGhostNode): InputGhostNode {
    return new InputGhostNode(node.__text, node.__className, node.__data, node.getKey())
  }

  /**
   * Rebuild one ghost from its JSON form.
   * @param json - serialized node.
   * @returns a fresh node.
   */
  static override importJSON(json: SerializedInputGhostNode): InputGhostNode {
    return new InputGhostNode(json.text, json.className, json.data)
  }

  /** Serialize to the JSON node form. */
  override exportJSON(): SerializedInputGhostNode {
    return {
      type: INPUT_GHOST_TYPE,
      version: 1,
      text: this.__text,
      className: this.__className,
      ...(this.__data === undefined ? {} : { data: this.__data }),
    }
  }

  /** Build the non-editable inline span carrying the ghost text. */
  override createDOM(_config: EditorConfig): HTMLElement {
    const dom = document.createElement('span')
    dom.setAttribute('data-composer-ghost', '')
    dom.setAttribute('contenteditable', 'false')
    dom.setAttribute('aria-hidden', 'true')
    dom.style.userSelect = 'none'
    dom.className = this.__className
    dom.textContent = this.__text
    if (this.__data !== undefined) {
      for (const [attribute, value] of Object.entries(this.__data)) dom.setAttribute(`data-${attribute}`, value)
    }
    return dom
  }

  /** Keep the span in step when the node updates in place. */
  override updateDOM(prevNode: InputGhostNode, dom: HTMLElement): boolean {
    const node = this.getLatest()
    if (prevNode.__className !== node.__className) dom.className = node.__className
    if (prevNode.__text !== node.__text) dom.textContent = node.__text
    if (prevNode.__data !== node.__data) {
      if (prevNode.__data !== undefined) {
        for (const attribute of Object.keys(prevNode.__data)) dom.removeAttribute(`data-${attribute}`)
      }
      if (node.__data !== undefined) {
        for (const [attribute, value] of Object.entries(node.__data)) dom.setAttribute(`data-${attribute}`, value)
      }
    }
    return false
  }

  /** Inline so Lexical keeps the caret and IME in the surrounding text flow. */
  override isInline(): boolean {
    return true
  }

  /** Empty on purpose: projections, clipboard and submit must not see ghost text. */
  override getTextContent(): string {
    return ''
  }

  /** DOM-only decorator: no React payload. */
  override decorate(): null {
    return null
  }
}

/**
 * Create one ghost insertion.
 * @param text - display text.
 * @param className - CSS class list.
 * @param data - optional data payload.
 * @returns the new node.
 */
export function $createInputGhostNode(
  text: string, className: string, data?: Readonly<Record<string, string>>,
): InputGhostNode {
  return new InputGhostNode(text, className, data)
}

/** Type guard for {@link InputGhostNode}. */
export function $isInputGhostNode(node: LexicalNode | null | undefined): node is InputGhostNode {
  return node instanceof InputGhostNode
}

/** Keep only string data entries; an empty payload becomes undefined. */
function ghostData(data: unknown): Readonly<Record<string, string>> | undefined {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return undefined
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (typeof value === 'string') result[key] = value
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/**
 * Normalize one provider's ghost answer before it reaches the editor: offsets
 * clamped to the draft, non-finite offsets and empty or oversized texts
 * dropped, count and total length limited, order restored to draft order.
 * @param ghosts - raw provider ghosts.
 * @param textLength - detect length of the draft they answer about.
 * @returns applicable ghosts in draft order.
 */
export function normalizeInputGhosts(
  ghosts: readonly InputGhostInsertion[], textLength: number,
): readonly InputGhostInsertion[] {
  const accepted: InputGhostInsertion[] = []
  let total = 0
  if (!Array.isArray(ghosts)) return accepted
  for (const raw of ghosts) {
    if (accepted.length >= INPUT_GHOST_LIMITS.maxInsertions) break
    if (raw === null || typeof raw !== 'object') continue
    if (!Number.isFinite(raw.at)) continue
    if (typeof raw.text !== 'string' || raw.text === '') continue
    if (typeof raw.className !== 'string' || raw.className.trim() === '') continue
    if (raw.text.length > INPUT_GHOST_LIMITS.maxTextChars) continue
    if (total + raw.text.length > INPUT_GHOST_LIMITS.maxTotalChars) continue
    const at = Math.max(0, Math.min(textLength, Math.trunc(raw.at)))
    const data = ghostData(raw.data)
    accepted.push(Object.freeze({
      at, text: raw.text, className: raw.className, ...(data === undefined ? {} : { data }),
    }))
    total += raw.text.length
  }
  accepted.sort((left, right) => left.at - right.at)
  return accepted
}

/**
 * Stable identity of one normalized ghost list, so an unchanged plan costs no
 * editor update.
 * @param ghosts - normalized ghosts.
 * @returns a comparable key.
 */
export function inputGhostsKey(ghosts: readonly InputGhostInsertion[]): string {
  return ghosts
    .map(ghost => `${ghost.at}:${ghost.text}:${ghost.className}:${dataKey(ghost.data)}`)
    .join('\u0002')
}

/**
 * Remove every ghost node from the document. Only display nodes disappear; the
 * draft text, its leaves and the undo stack are untouched.
 */
export function $removeInputGhosts(): void {
  const removeFrom = (element: ElementNode): void => {
    for (const child of [...element.getChildren()]) {
      if ($isInputGhostNode(child)) child.remove()
      else if ($isElementNode(child)) removeFrom(child)
    }
  }
  removeFrom($getRoot())
}

/**
 * Place one ghost at a detect offset: before a leaf starting there, after a
 * text leaf split at the offset, or at the document end. Ghosts between blocks
 * land at the end of the preceding block.
 * @param at - clamped detect offset.
 * @param ghost - node to insert.
 */
function $placeGhost(at: number, ghost: InputGhostNode): void {
  const layout = $composerLayout()
  if (layout.segments.length === 0) {
    const root = $getRoot()
    const block = root.getFirstChild()
    if (block !== null && $isElementNode(block)) block.append(ghost)
    else root.append($createParagraphNode().append(ghost))
    return
  }
  let previous: LexicalNode | null = null
  for (const segment of layout.segments) {
    if (segment.node === null) {
      if (at === segment.detectStart && previous !== null) {
        previous.insertAfter(ghost)
        return
      }
      continue
    }
    const start = segment.detectStart
    const end = start + segment.detectLength
    if (at === start) {
      segment.node.insertBefore(ghost)
      return
    }
    const leaf = segment.node
    if (at > start && at < end && segment.kind === 'text' && $isTextNode(leaf)) {
      const [left] = leaf.splitText(at - start)
      ;(left ?? leaf).insertAfter(ghost)
      return
    }
    previous = segment.node
  }
  if (previous !== null) previous.insertAfter(ghost)
}

/**
 * Bring the document's ghost nodes in step with the plan. Runs inside an
 * editor update; the changes carry the history merge tag, so a ghost restyle
 * never becomes an undo step of its own.
 * @param ghosts - normalized plan.
 */
function $syncInputGhosts(ghosts: readonly InputGhostInsertion[]): void {
  $removeInputGhosts()
  if (ghosts.length === 0) return
  const anchored = new Map<number, InputGhostNode>()
  for (const ghost of ghosts) {
    const node = $createInputGhostNode(ghost.text, ghost.className, ghost.data)
    const previous = anchored.get(ghost.at)
    if (previous !== undefined) previous.insertAfter(node)
    else $placeGhost(ghost.at, node)
    anchored.set(ghost.at, node)
  }
}

/**
 * Repaint the ghost insertions without touching the draft. Merged into the
 * previous history entry so a ghost change is never an undo step.
 * @param editor - the shell-owned editor.
 * @param ghosts - normalized plan (empty clears every ghost).
 */
export function applyInputGhosts(
  editor: LexicalEditor, ghosts: readonly InputGhostInsertion[],
): void {
  editor.update(() => { $syncInputGhosts(ghosts) }, { tag: HISTORY_MERGE_TAG })
}
