/**
 * Frozen contract of `ctx.inputDecorations`: the core-side seat that lets a
 * client plugin paint arbitrary ranges of the composer draft without owning the
 * editor. Ranges use the detect projection (the TokenSpan plane: every chip is
 * one U+FFFC), and the shell keeps ownership of text, revision, and undo
 * history — a provider only answers with ranges, never with text.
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

/** The draft snapshot a provider reasons about. */
export interface InputDecorationSnapshot {
  /** Detect-projection text of the draft — the coordinate plane of every returned range. */
  readonly detectText: string
  /** Shell revision that advances with content, so a stale answer is recognizable. */
  readonly draftRev: number
}

/**
 * One decoration source. Called after every content/revision change, in
 * registration order; the answer is normalized (clamped, ordered, overlaps
 * dropped in favor of the earlier range) before it reaches the editor.
 * @param snapshot - current draft text and revision.
 * @returns ranges to style, or an empty list to drop this provider's markup.
 */
export type InputDecorationProvider = (
  snapshot: InputDecorationSnapshot,
) => readonly InputDecorationRange[]

/** The `ctx.inputDecorations` service face. */
export interface InputDecorationsContract {
  /**
   * Register one decoration provider.
   * @param provider - range source consulted on every draft snapshot.
   * @returns disposer removing this provider and its markup.
   */
  register(provider: InputDecorationProvider): () => void
  /**
   * Ask every mounted composer to re-consult its providers for the CURRENT
   * draft snapshot and repaint, without touching text, revision or undo.
   * A provider whose answer changed for reasons outside the document
   * (e.g. new suggestions arrived) uses this to surface its ranges.
   * @returns nothing; repaint is scheduled for the next editor commit.
   */
  refresh(): void
}
