<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BOARD_BG, CANVAS_H, CANVAS_W, drawStroke, newStrokeId, type Stroke,
} from '../lib/strokes.js';

const props = defineProps<{
  strokes: Stroke[];
  user: string;
  color: string;
  width: number;
  eraser: boolean;
}>();

const emit = defineEmits<{ (e: 'stroke', s: Stroke): void }>();

// Two stacked canvases: `base` holds committed strokes (full redraw on change),
// `overlay` holds only the in-progress stroke — pointermove stays cheap.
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

function renderLive(): void {
  const ctx = ctxOf(overlay.value);
  if (!ctx) return;
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  if (current) drawStroke(ctx, current);
}

watch(() => props.strokes.length, renderAll, { flush: 'post' });
onMounted(renderAll);

// ---- pointer handling ------------------------------------------------------
let last = { x: 0, y: 0 };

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
}

function onMove(e: PointerEvent): void {
  if (!current) return;
  const [x, y] = toLogical(e);
  if (Math.abs(x - last.x) + Math.abs(y - last.y) < 2) return; // subsample jitter
  current.p.push(x, y);
  last = { x, y };
  renderLive();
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
});
</script>

<template>
  <div class="board" @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp">
    <canvas ref="base" :width="CANVAS_W" :height="CANVAS_H" />
    <canvas ref="overlay" :width="CANVAS_W" :height="CANVAS_H" class="overlay" />
  </div>
</template>

<style scoped>
.board {
  position: relative;
  width: 100%;
  max-width: 1100px;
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
</style>
