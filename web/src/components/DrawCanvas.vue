<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BOARD_BG, CANVAS_H, CANVAS_W, MAX_COORDS, drawStroke, newStrokeId, type PeerCursor, type Stroke,
} from '../lib/strokes.js';

const props = defineProps<{
  strokes: Stroke[];
  cursors: PeerCursor[];
  user: string;
  color: string;
  width: number;
  eraser: boolean;
}>();

const emit = defineEmits<{
  (e: 'live', s: Stroke): void;
  (e: 'stroke', s: Stroke): void;
  (e: 'cursor', x: number, y: number): void;
}>();

// Two stacked canvases: `base` holds committed + peer live strokes (redrawn
// coalesced via rAF), `overlay` holds only your own in-progress stroke so local
// pointer feedback stays at full pointer rate with zero network round trip.
const base = ref<HTMLCanvasElement | null>(null);
const overlay = ref<HTMLCanvasElement | null>(null);
let current: Stroke | null = null;

function ctxOf(c: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  return c ? c.getContext('2d') : null;
}

function renderAll(): void {
  const ctx = ctxOf(base.value);
  if (!ctx) return;
  ctx.fillStyle = BOARD_BG;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  for (const s of props.strokes) drawStroke(ctx, s);
}

let rafId = 0;
function scheduleRenderAll(): void {
  if (rafId) return; // already queued this frame — batch bursts into one redraw
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    renderAll();
  });
}

function renderLive(): void {
  const ctx = ctxOf(overlay.value);
  if (!ctx) return;
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  if (current) drawStroke(ctx, current);
}

watch(() => props.strokes, scheduleRenderAll, { flush: 'post' });
onMounted(renderAll);

// ---- pointer handling ------------------------------------------------------
const LIVE_INTERVAL_MS = 33; // stream stroke progress & pointer position at ~30 Hz
let lastLiveSentAt = 0;
let lastCursorSentAt = 0;
let last = { x: 0, y: 0 };

function emitCursorPos(e: PointerEvent, force = false): void {
  const now = performance.now();
  if (!force && now - lastCursorSentAt < LIVE_INTERVAL_MS) return;
  lastCursorSentAt = now;
  const [x, y] = toLogical(e);
  emit('cursor', x, y);
}

function toLogical(e: PointerEvent): [number, number] {
  const rect = base.value!.getBoundingClientRect();
  const x = Math.min(CANVAS_W, Math.max(0, Math.round(((e.clientX - rect.left) / rect.width) * CANVAS_W)));
  const y = Math.min(CANVAS_H, Math.max(0, Math.round(((e.clientY - rect.top) / rect.height) * CANVAS_H)));
  return [x, y];
}

function onDown(e: PointerEvent): void {
  if (!e.isPrimary || current) return;
  (e.target as HTMLElement).setPointerCapture(e.pointerId);
  const [x, y] = toLogical(e);
  current = {
    id: newStrokeId(props.user),
    u: props.user,
    c: props.eraser ? BOARD_BG : props.color,
    w: props.eraser ? Math.max(16, props.width * 4) : props.width,
    p: [x, y],
  };
  last = { x, y };
  lastLiveSentAt = performance.now();
  emitCursorPos(e, true);
}

function onMove(e: PointerEvent): void {
  emitCursorPos(e); // peers see your named pointer even when you're not drawing
  if (!current) return;
  if (current.p.length >= MAX_COORDS) return; // stay under the relay's size cap
  const [x, y] = toLogical(e);
  if (Math.abs(x - last.x) + Math.abs(y - last.y) < 2) return; // subsample jitter
  current.p.push(x, y);
  last = { x, y };
  renderLive();
  // Throttled live update (cumulative `p` — self-healing if a packet is lost).
  // Peers upsert by stroke id; the final onUp stroke commits any remaining tail.
  const now = performance.now();
  if (now - lastLiveSentAt >= LIVE_INTERVAL_MS) {
    lastLiveSentAt = now;
    emit('live', { ...current, p: [...current.p] });
  }
}

function onUp(): void {
  if (!current) return;
  const s = current;
  current = null;
  renderLive(); // clears overlay; the stroke arrives via props on commit
  if (s.p.length >= 2) emit('stroke', s);
}

onBeforeUnmount(() => {
  current = null;
  if (rafId) cancelAnimationFrame(rafId);
});
</script>

<template>
  <div class="board" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp">
    <canvas ref="base" :width="CANVAS_W" :height="CANVAS_H" />
    <canvas ref="overlay" :width="CANVAS_W" :height="CANVAS_H" class="overlay" />
    <div class="cursors" aria-hidden="true">
      <div
        v-for="cur in cursors"
        :key="cur.id"
        class="cursor"
        :style="{ left: `${(cur.x / CANVAS_W) * 100}%`, top: `${(cur.y / CANVAS_H) * 100}%` }"
      >
        <svg class="cursor-arrow" width="18" height="22" viewBox="0 0 16 20">
          <path
            d="M1 1 L1 16 L4.8 12.2 L7.8 18.6 L10.3 17.4 L7.3 11 L14 11 Z"
            :fill="cur.c"
            stroke="#ffffff"
            stroke-width="1.6"
            stroke-linejoin="round"
          />
        </svg>
        <span class="cursor-name" :style="{ backgroundColor: cur.c }">{{ cur.n }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.board {
  position: relative;
  width: 100%;
  /* keep aspect ratio while guaranteeing the board fits above the toolbar and
     below the header instead of overflowing its flex container */
  max-width: min(1100px, calc((100dvh - 170px) * 1.6));
  aspect-ratio: 1600 / 1000;
  border-radius: 12px;
  overflow: hidden;
  box-shadow: 0 10px 40px rgb(0 0 0 / 45%);
  cursor: crosshair;
  touch-action: none;
}
.board canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.overlay {
  pointer-events: none;
}
.cursors {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
}
.cursor {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  align-items: flex-start;
  /* interpolate 30 Hz network positions into smooth 60 fps movement */
  transition: left 60ms linear, top 60ms linear;
}
.cursor-arrow {
  flex-shrink: 0;
  filter: drop-shadow(0 1px 2px rgb(0 0 0 / 35%));
}
.cursor-name {
  margin-top: 14px;
  margin-left: -2px;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  padding: 4px 7px;
  border-radius: 6px;
  white-space: nowrap;
  box-shadow: 0 1px 3px rgb(0 0 0 / 25%);
}
</style>
