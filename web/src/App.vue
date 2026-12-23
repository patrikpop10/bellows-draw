<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import DrawCanvas from './components/DrawCanvas.vue';
import Toolbar from './components/Toolbar.vue';
import { newSessionId, newUserId, type Stroke } from './lib/strokes.js';
import { BoardSync, type SyncStatus } from './lib/sync.js';

// ---- session from the URL = the shareable part ---------------------------
const SESSION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const params = new URLSearchParams(location.search);
const sessionParam = params.get('session') ?? '';
const session = SESSION_RE.test(sessionParam) ? sessionParam : newSessionId();
history.replaceState(null, '', `?session=${session}`);

const user = localStorage.getItem('bd-user') ?? (() => {
  const u = newUserId();
  localStorage.setItem('bd-user', u);
  return u;
})();

// ---- board state ----------------------------------------------------------
const strokes = ref<Stroke[]>([]);
const presence = ref(0);
const status = ref<SyncStatus>('connecting');
const lastError = ref('');

// Own stroke ids: the broker echoes our publishes back through the relay —
// dedupe by id so the local pointer-up push isn't doubled.
const ownIds = new Set<string>();

const sync = new BoardSync(session, {
  onSnapshot: (list) => {
    strokes.value = list;
  },
  onStroke: (s) => {
    if (ownIds.has(s.id)) return;
    strokes.value = [...strokes.value, s];
  },
  onClear: () => {
    strokes.value = [];
  },
  onPresence: (n) => {
    presence.value = n;
  },
  onStatus: (st) => {
    status.value = st;
  },
  onError: (msg) => {
    lastError.value = msg;
    setTimeout(() => (lastError.value = ''), 4000);
  },
});

// ---- toolbar state ---------------------------------------------------------
const COLORS = ['#1e293b', '#e11d48', '#2563eb', '#16a34a', '#f59e0b', '#8b5cf6'];
const color = ref(COLORS[1]!);
const width = ref(4);
const eraser = ref(false);

function onLocalStroke(s: Stroke): void {
  ownIds.add(s.id);
  strokes.value = [...strokes.value, s];
  sync.sendStroke(s);
}

function onClear(): void {
  strokes.value = []; // local immediately; peers get it via the round trip
  sync.sendClear();
}

async function copyLink(): Promise<void> {
  await navigator.clipboard.writeText(location.href);
  lastError.value = 'invite link copied';
  setTimeout(() => (lastError.value = ''), 2000);
}

onMounted(() => sync.connect());
onUnmounted(() => sync.close());
</script>

<template>
  <div class="app">
    <header>
      <span class="logo">◍ bellows-draw</span>
      <button class="session-chip" title="Copy invite link" @click="copyLink">
        session: <b>{{ session }}</b> ⧉
      </button>
      <span class="meta">
        <span class="dot" :class="status" /> {{ status }}
        · {{ presence }} online
      </span>
    </header>

    <main>
      <DrawCanvas
        :strokes="strokes"
        :user="user"
        :color="color"
        :width="width"
        :eraser="eraser"
        @stroke="onLocalStroke"
      />
    </main>

    <Toolbar
      v-model:color="color"
      v-model:width="width"
      v-model:eraser="eraser"
      :colors="COLORS"
      @clear="onClear"
    />

    <div v-if="lastError" class="toast">{{ lastError }}</div>
  </div>
</template>
