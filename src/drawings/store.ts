import { sanitize, type Drawing } from './types'

const MAX_HISTORY = 100
const PERSIST_DELAY_MS = 300

/**
 * Per-symbol drawing store with undo/redo and localStorage persistence.
 * Framework-free so the Phase 5 bridge layer can drive it too.
 */
export class DrawingStore {
  symbol = ''
  drawings: Drawing[] = []
  selectedId: string | null = null
  /** In-progress drawing while placing; rendered but not persisted. */
  draft: Drawing | null = null
  /** Bumped on every change; used by React via useSyncExternalStore. */
  version = 0

  /** localStorage key prefix; the Claude layer uses its own so the two never mix. */
  private prefix: string
  constructor(prefix = 'trader.drawings.') {
    this.prefix = prefix
    // Never lose a debounced save when the window closes or is hidden.
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.flush)
      document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && this.flush())
    }
  }

  private key(symbol: string) {
    return this.prefix + symbol
  }

  private undoStack: string[] = []
  private redoStack: string[] = []
  private listeners = new Set<() => void>()

  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  getVersion = () => this.version

  private emit() {
    this.version++
    for (const l of this.listeners) l()
  }

  get canUndo() {
    return this.undoStack.length > 0
  }
  get canRedo() {
    return this.redoStack.length > 0
  }

  load(symbol: string) {
    this.flush() // a pending save belongs to the previous symbol
    this.symbol = symbol
    this.selectedId = null
    this.draft = null
    this.undoStack = []
    this.redoStack = []
    let list: Drawing[] = []
    try {
      const raw = JSON.parse(localStorage.getItem(this.key(symbol)) ?? '[]')
      if (Array.isArray(raw)) list = raw.map(sanitize).filter((d): d is Drawing => d !== null)
    } catch {
      /* corrupt or unavailable: start empty */
    }
    this.drawings = list
    this.emit()
  }

  private persistTimer: ReturnType<typeof setTimeout> | undefined
  private persistSymbol = ''

  /** Write now any save that is still waiting (also runs on symbol change and page hide). */
  flush = () => {
    if (this.persistTimer === undefined) return
    clearTimeout(this.persistTimer)
    this.persistTimer = undefined
    try {
      localStorage.setItem(this.key(this.persistSymbol), JSON.stringify(this.drawings))
    } catch {
      /* storage unavailable */
    }
  }

  /**
   * Saves are debounced: a drag emits a patch per mouse move, and writing the whole list to
   * localStorage on each one stalls the frame. The last state is written shortly after.
   */
  private persist() {
    if (!this.symbol) return
    if (this.persistTimer !== undefined) clearTimeout(this.persistTimer)
    this.persistSymbol = this.symbol
    this.persistTimer = setTimeout(this.flush, PERSIST_DELAY_MS)
  }

  /** Save the current state so the next change can be undone. Call once per user action. */
  checkpoint() {
    this.undoStack.push(JSON.stringify(this.drawings))
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift()
    this.redoStack = []
  }

  private changed() {
    this.persist()
    this.emit()
  }

  get(id: string) {
    return this.drawings.find((d) => d.id === id)
  }

  add(d: Drawing) {
    this.checkpoint()
    this.drawings = [...this.drawings, d]
    this.selectedId = d.id
    this.changed()
  }

  /** Edit without a checkpoint (use during drags after calling checkpoint once). */
  patch(id: string, fn: (d: Drawing) => Drawing) {
    this.drawings = this.drawings.map((d) => (d.id === id ? fn(d) : d))
    this.changed()
  }

  remove(id: string) {
    if (!this.get(id)) return
    this.checkpoint()
    this.drawings = this.drawings.filter((d) => d.id !== id)
    if (this.selectedId === id) this.selectedId = null
    this.changed()
  }

  removeSelected() {
    if (this.selectedId) this.remove(this.selectedId)
  }

  clear() {
    if (this.drawings.length === 0) return
    this.checkpoint()
    this.drawings = []
    this.selectedId = null
    this.changed()
  }

  select(id: string | null) {
    if (this.selectedId === id) return
    this.selectedId = id
    this.emit()
  }

  setDraft(d: Drawing | null) {
    this.draft = d
    this.emit()
  }

  undo() {
    const prev = this.undoStack.pop()
    if (prev === undefined) return
    this.redoStack.push(JSON.stringify(this.drawings))
    this.drawings = JSON.parse(prev) as Drawing[]
    if (this.selectedId && !this.get(this.selectedId)) this.selectedId = null
    this.changed()
  }

  redo() {
    const next = this.redoStack.pop()
    if (next === undefined) return
    this.undoStack.push(JSON.stringify(this.drawings))
    this.drawings = JSON.parse(next) as Drawing[]
    if (this.selectedId && !this.get(this.selectedId)) this.selectedId = null
    this.changed()
  }
}
