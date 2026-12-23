<script setup lang="ts">
const props = defineProps<{
  colors: string[];
  color: string;
  width: number;
  eraser: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:color', v: string): void;
  (e: 'update:width', v: number): void;
  (e: 'update:eraser', v: boolean): void;
  (e: 'clear'): void;
}>();

function pick(c: string): void {
  emit('update:eraser', false);
  emit('update:color', c);
}
</script>

<template>
  <div class="toolbar">
    <button
      v-for="c in props.colors"
      :key="c"
      class="swatch"
      :class="{ active: !props.eraser && props.color === c }"
      :style="{ background: c }"
      :aria-label="`color ${c}`"
      @click="pick(c)"
    />
    <button
      class="swatch eraser"
      :class="{ active: props.eraser }"
      aria-label="eraser"
      @click="emit('update:eraser', true)"
    >
      ⌫
    </button>
    <span class="sep" />
    <input
      type="range"
      min="1"
      max="16"
      :value="props.width"
      aria-label="stroke width"
      @input="emit('update:width', Number(($event.target as HTMLInputElement).value))"
    />
    <span class="sep" />
    <button class="clear" @click="emit('clear')">clear board</button>
  </div>
</template>

<style scoped>
.toolbar {
  position: fixed;
  left: 50%;
  bottom: 18px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 999px;
  background: #0f172aee;
  border: 1px solid #334155;
  backdrop-filter: blur(6px);
}
.swatch {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 2px solid #475569;
  cursor: pointer;
}
.swatch.active {
  border-color: #f8fafc;
  box-shadow: 0 0 0 2px #0f172a, 0 0 0 3px #f8fafc;
}
.eraser {
  background: #f8fafc;
  color: #0f172a;
  font-size: 14px;
  line-height: 1;
}
.sep {
  width: 1px;
  height: 22px;
  background: #334155;
}
input[type='range'] {
  width: 110px;
  accent-color: #38bdf8;
}
.clear {
  background: #1e293b;
  color: #fca5a5;
  border: 1px solid #7f1d1d;
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
}
.clear:hover {
  background: #7f1d1d;
  color: #fef2f2;
}
</style>
