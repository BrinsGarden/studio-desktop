import { useSyncExternalStore } from 'react';
import type { Doc, Layer } from './engine/types';
import { applyPatch, type PixelPatch } from './engine/brush';
import type { SelectMode, Selection } from './engine/selection';
import type { Quality, PickPoint } from './engine/aiProtocol';
import { DEFAULT_EDGES, type EdgeSettings } from './engine/cutoutPipeline';
import { DEFAULT_BG_ERASE, type BgEraseSettings } from './engine/bgerase';

export type Tool = 'move' | 'select' | 'cutout' | 'brush' | 'eraser' | 'bgeraser' | 'dodge' | 'clone' | 'heal' | 'remove' | 'swirl' | 'fire' | 'eyedropper' | 'hand';

export type TransformMode = 'free' | 'distort' | 'warp';

export interface RetouchSettings {
  dodgeMode: 'dodge' | 'burn';
  /** 1..100 — how strongly each pass lightens or darkens. */
  strength: number;
  /** Clone/heal source in the layer's own pixels. */
  source: { layerId: string; x: number; y: number } | null;
  /** Keep the same source offset between strokes (Photoshop's "Aligned"). */
  aligned: boolean;
  /** Offset from target to source, set by the first stroke after picking a source. */
  offset: { layerId: string; ox: number; oy: number } | null;
}

export type CutoutMode = 'pick' | 'add' | 'remove' | 'refine';
export type CutoutView = 'overlay' | 'black' | 'white' | 'layers';

/** UI state for the Cutout tool (heavy pixel data lives in cutout.ts). */
export interface CutoutState {
  /** Layer being cut out, or null when no cutout is in progress. */
  layerId: string | null;
  status: 'idle' | 'working' | 'ready' | 'error';
  message: string;
  progress: number | null;
  mode: CutoutMode;
  view: CutoutView;
  quality: Quality;
  edges: EdgeSettings;
  /** Brush diameter in document pixels for Add / Remove / Refine. */
  brush: number;
  decontam: boolean;
  decontamAmount: number;
  /** True once there is something to apply (AI result or brush edits). */
  hasResult: boolean;
  /** Clicked points in layer pixels, for on-canvas markers. */
  points: PickPoint[];
  device: 'webgpu' | 'wasm' | null;
}

export const DEFAULT_CUTOUT: CutoutState = {
  layerId: null,
  status: 'idle',
  message: '',
  progress: null,
  mode: 'pick',
  view: 'overlay',
  quality: 'best',
  edges: { ...DEFAULT_EDGES },
  brush: 60,
  decontam: true,
  decontamAmount: 100,
  hasResult: false,
  points: [],
  device: null,
};

export interface FireDefaults {
  preset: string;
  height: number;
  width: number;
  wild: number;
}

export interface SwirlDefaults {
  preset: string;
  width: number;
  amplitude: number;
  strands: number;
  style: 'helix' | 'trail';
}

export interface BrushSettings {
  size: number;
  hardness: number;
  opacity: number;
  color: string;
}

export interface AppState {
  doc: Doc | null;
  selectedId: string | null;
  /** When true, brush/eraser paint the selected layer's mask instead of its pixels. */
  editMask: boolean;
  tool: Tool;
  brush: BrushSettings;
  /** Brush on a mask hides (black) or reveals (white). Eraser always does the opposite. */
  maskPaint: 'hide' | 'reveal';
  /** Background Eraser options. */
  bgErase: BgEraseSettings;
  autoSelect: boolean;
  /** Active selection in document coordinates. */
  selection: Selection | null;
  selectMode: SelectMode;
  feather: number;
  swirl: SwirlDefaults;
  fire: FireDefaults;
  /** When set, the next swirl drawn replaces this swirl layer's path. */
  swirlRedrawId: string | null;
  previewHQ: boolean;
  showMask: boolean;
  cutout: CutoutState;
  retouch: RetouchSettings;
  transformMode: TransformMode;
  /** Snap layers to the page and to each other while moving. */
  snap: boolean;
  rev: number;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  toast: string | null;
}

type Entry =
  | { type: 'doc'; label: string; key?: string; time: number; before: Snapshot; after: Snapshot }
  | { type: 'pixels'; label: string; layerId: string; target: 'canvas' | 'mask'; patch: PixelPatch };

interface Snapshot {
  doc: Doc;
  selectedId: string | null;
}

function cloneLayer(l: Layer): Layer {
  return {
    ...l,
    adj: JSON.parse(JSON.stringify(l.adj)),
    fx: JSON.parse(JSON.stringify(l.fx)),
    text: l.text ? { ...l.text } : undefined,
    fill: l.fill ? { ...l.fill } : undefined,
    swirl: l.swirl ? JSON.parse(JSON.stringify(l.swirl)) : undefined,
    blendIf: l.blendIf ? JSON.parse(JSON.stringify(l.blendIf)) : undefined,
    mesh: l.mesh ? JSON.parse(JSON.stringify(l.mesh)) : undefined,
  };
}

function cloneDoc(d: Doc): Doc {
  return { ...d, layers: d.layers.map(cloneLayer) };
}

const MAX_HISTORY = 80;

/** Counts in-place pixel edits per canvas, so autosave knows which layers need re-encoding. */
export const pixelEdits = new WeakMap<HTMLCanvasElement, number>();
const markEdited = (c: HTMLCanvasElement | null | undefined) => {
  if (c) pixelEdits.set(c, (pixelEdits.get(c) ?? 0) + 1);
};

class Store {
  state: AppState = {
    doc: null,
    selectedId: null,
    editMask: false,
    tool: 'move',
    brush: { size: 60, hardness: 50, opacity: 100, color: '#ffffff' },
    bgErase: { ...DEFAULT_BG_ERASE },
    maskPaint: 'hide',
    autoSelect: true,
    selection: null,
    selectMode: 'lasso',
    feather: 0,
    swirl: { preset: 'witchy', width: 14, amplitude: 40, strands: 4, style: 'trail' },
    swirlRedrawId: null,
    fire: { preset: 'hell', height: 420, width: 70, wild: 45 },
    previewHQ: false,
    showMask: false,
    cutout: { ...DEFAULT_CUTOUT, edges: { ...DEFAULT_EDGES } },
    retouch: { dodgeMode: 'dodge', strength: 20, source: null, aligned: true, offset: null },
    transformMode: 'free',
    snap: true,
    rev: 0,
    dirty: false,
    canUndo: false,
    canRedo: false,
    toast: null,
  };
  private listeners = new Set<() => void>();
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private toastTimer: number | undefined;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  get = () => this.state;

  /** Changes whenever history changes (used by autosave to spot real edits). */
  historyMark(): { top: unknown; undo: number; redo: number } {
    return { top: this.undoStack[this.undoStack.length - 1] ?? null, undo: this.undoStack.length, redo: this.redoStack.length };
  }

  set(partial: Partial<AppState>) {
    this.state = { ...this.state, ...partial };
    this.listeners.forEach((f) => f());
  }

  /** Ask the viewport to re-render without changing history (e.g. during a brush stroke). */
  bump() {
    this.set({ rev: this.state.rev + 1 });
  }

  toast(msg: string) {
    window.clearTimeout(this.toastTimer);
    this.set({ toast: msg });
    this.toastTimer = window.setTimeout(() => this.set({ toast: null }), 2600);
  }

  selected(): Layer | null {
    const { doc, selectedId } = this.state;
    return doc?.layers.find((l) => l.id === selectedId) ?? null;
  }

  private syncFlags(extra: Partial<AppState> = {}) {
    this.set({
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      rev: this.state.rev + 1,
      ...extra,
    });
  }

  /** Load a document, clearing history. */
  load(doc: Doc, selectedId: string | null = null) {
    this.undoStack = [];
    this.redoStack = [];
    this.syncFlags({ doc, selectedId: selectedId ?? doc.layers[doc.layers.length - 1]?.id ?? null, dirty: false, editMask: false, selection: null });
  }

  /**
   * Change the document with undo support. `fn` receives a fresh copy it may mutate.
   * Changes with the same `key` within 1.5s merge into one undo step (slider drags).
   */
  mutate(label: string, fn: (doc: Doc) => void | string | null, key?: string) {
    const cur = this.state.doc;
    if (!cur) return;
    const next = cloneDoc(cur);
    const ret = fn(next);
    const selectedId = typeof ret === 'string' || ret === null ? ret : this.state.selectedId;
    const now = Date.now();
    const last = this.undoStack[this.undoStack.length - 1];
    const after: Snapshot = { doc: next, selectedId };
    if (key && last && last.type === 'doc' && last.key === key && now - last.time < 1500) {
      last.after = after;
      last.time = now;
    } else {
      this.undoStack.push({ type: 'doc', label, key, time: now, before: { doc: cur, selectedId: this.state.selectedId }, after });
      if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    }
    this.redoStack = [];
    this.syncFlags({ doc: next, selectedId, dirty: true });
  }

  updateLayer(id: string, fn: (l: Layer) => void, label = 'Edit layer', key?: string) {
    this.mutate(
      label,
      (d) => {
        const l = d.layers.find((x) => x.id === id);
        if (l) fn(l);
      },
      key ?? `${label}:${id}`,
    );
  }

  pushPixels(layerId: string, target: 'canvas' | 'mask', patch: PixelPatch, label: string) {
    this.undoStack.push({ type: 'pixels', label, layerId, target, patch });
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.redoStack = [];
    // bump version so caches refresh
    const doc = this.state.doc;
    const pl = doc?.layers.find((x) => x.id === layerId);
    markEdited(pl ? (target === 'mask' ? pl.mask : pl.canvas) : null);
    if (doc && target === 'canvas') {
      if (pl) pl.version++;
    }
    this.syncFlags({ dirty: true });
  }

  private applyEntry(e: Entry, dir: 'undo' | 'redo') {
    if (e.type === 'doc') {
      const snap = dir === 'undo' ? e.before : e.after;
      this.syncFlags({ doc: snap.doc, selectedId: snap.selectedId, dirty: true });
    } else {
      const l = this.state.doc?.layers.find((x) => x.id === e.layerId);
      const t = l ? (e.target === 'mask' ? l.mask : l.canvas) : null;
      if (l && t) {
        applyPatch(t, e.patch, dir === 'undo' ? 'before' : 'after');
        markEdited(t);
        l.version++;
      }
      this.syncFlags({ dirty: true });
    }
  }

  undo() {
    const e = this.undoStack.pop();
    if (!e) return;
    this.redoStack.push(e);
    this.applyEntry(e, 'undo');
    this.toast(`Undo ${e.label}`);
  }

  redo() {
    const e = this.redoStack.pop();
    if (!e) return;
    this.undoStack.push(e);
    this.applyEntry(e, 'redo');
    this.toast(`Redo ${e.label}`);
  }
}

export const store = new Store();

export function useStore<T>(sel: (s: AppState) => T): T {
  return useSyncExternalStore(store.subscribe, () => sel(store.state));
}
