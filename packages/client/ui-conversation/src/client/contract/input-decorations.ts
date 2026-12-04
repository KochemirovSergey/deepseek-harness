/**
 * Frozen contract of `ctx.inputDecorations`: the core-side seat that lets a
 * client plugin paint arbitrary ranges of the composer draft without owning the
 * editor. Ranges use the detect projection (the TokenSpan plane: every chip is
 * one U+FFFC), and the shell keeps ownership of text, revision, and undo
 * history — a provider never supplies draft text.
 *
 * A provider may also ask for ghost insertions: proposed text shown between
 * draft leaves, which is NOT part of the document, the clipboard projection,
 * the submit payload, or the undo stack. Ghosts are display-only; the shell
 * re-asks the provider on every snapshot and drops them when the answer is
 * empty, the provider is disposed, or the draft moves to another snapshot.
 */

/** One styled range in detect coordinates (half-open `[start, end)`). */
export interface InputDecorationRange {
  /** First offset of the range (inclusive). */
  readonly start: number
  /** Last offset of the range (exclusive). */
  readonly end: number
  /** CSS class (space-separated list allowed) carried by the leaves covering the range. */
  readonly className: string
  /** Optional data attributes: each entry renders as `data-<key>` on the decorated leaves. */
  readonly data?: Readonly<Record<string, string>>
}

/**
 * One ghost insertion: display-only text at a detect offset. The shell clamps
 * `at` to the current draft and draws `text` between the document leaves; the
 * text never enters the draft, the clipboard, the submit payload, or undo.
 */
export interface InputGhostInsertion {
  /** Detect offset the ghost is anchored at (0…detectText.length). */
  readonly at: number
  /** Display text; the shell drops entries above the per-ghost limit. */
  readonly text: string
  /** CSS class (space-separated list allowed) carried by the ghost element. */
  readonly className: string
  /** Optional data attributes: each entry renders as `data-<key>` on the ghost. */
  readonly data?: Readonly<Record<string, string>>
}

/**
 * One provider's answer. A legacy provider returns the range list directly;
 * the extended form adds ghost insertions. The shell normalizes both parts
 * independently and merges answers in registration order.
 */
export interface InputDecorationAnswer {
  /** Ranges to style (the legacy answer shape). */
  readonly ranges?: readonly InputDecorationRange[]
  /** Display-only insertions; omitted or empty drops this provider's ghosts. */
  readonly ghosts?: readonly InputGhostInsertion[]
}

/** The draft snapshot a provider reasons about. */
export interface InputDecorationSnapshot {
  /** Detect-projection text of the draft — the coordinate plane of every returned range and ghost. */
  readonly detectText: string
  /** Shell revision that advances with content, so a stale answer is recognizable. */
  readonly draftRev: number
}

/** Hard display limits: the shell drops answers above them instead of truncating silently. */
export const INPUT_GHOST_LIMITS: Readonly<{
  /** Longest single ghost text in characters. */
  readonly maxTextChars: number
  /** Most ghost insertions accepted per provider round. */
  readonly maxInsertions: number
  /** Most ghost characters accepted per provider round. */
  readonly maxTotalChars: number
}> = Object.freeze({
  maxTextChars: 2000,
  maxInsertions: 32,
  maxTotalChars: 4000,
})

/**
 * One decoration source. Called after every content/revision change, in
 * registration order; ranges are normalized (clamped, ordered, overlaps
 * dropped in favor of the earlier range) and ghosts are clamped, limited and
 * kept in draft order before they reach the editor. A throwing provider is
 * contained: its whole answer is ignored and the remaining providers work.
 * @param snapshot - current draft text and revision.
 * @returns ranges to style and, optionally, display-only ghosts; an empty
 * answer drops this provider's markup and ghosts.
 */
export type InputDecorationProvider = (
  snapshot: InputDecorationSnapshot,
) => readonly InputDecorationRange[] | InputDecorationAnswer

/** The `ctx.inputDecorations` service face. */
export interface InputDecorationsContract {
  /**
   * Register one decoration provider.
   * @param provider - range/ghost source consulted on every draft snapshot.
   * @returns disposer removing this provider and its markup and ghosts.
   */
  register(provider: InputDecorationProvider): () => void
  /**
   * Ask every mounted composer to re-consult its providers for the CURRENT
   * draft snapshot and repaint, without touching text, revision or undo.
   * A provider whose answer changed for reasons outside the document
   * (e.g. new suggestions arrived) uses this to surface its ranges and ghosts.
   * @returns nothing; repaint is scheduled for the next editor commit.
   */
  refresh(): void
}
