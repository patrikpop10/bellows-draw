<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import DrawCanvas from './components/DrawCanvas.vue';
import Toolbar from './components/Toolbar.vue';
import { newUserId, type PeerCursor, type Stroke } from './lib/strokes.js';
import { BoardSync, type SyncStatus } from './lib/sync.js';

// ---- session from the URL = the shareable part ---------------------------
// Bare `/` lands on the shared `default` board so a second tab/browser opened
// without a query string sees the same canvas; `?session=<id>` picks a board.
const SESSION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const params = new URLSearchParams(location.search);
const sessionParam = params.get('session') ?? '';
const session = SESSION_RE.test(sessionParam) ? sessionParam : 'default';
history.replaceState(null, '', `?session=${session}`);

const user = localStorage.getItem('bd-user') ?? (() => {
  const u = newUserId();
  localStorage.setItem('bd-user', u);
  return u;
})();

// ---- board state ----------------------------------------------------------
const strokes = ref<Stroke[]>([]);
const presence = ref(0);

// Pointer identity + display name. Pointer id is per-tab (not localStorage)
// so two tabs in one browser still show two distinct named pointers.
const clientId = newUserId() + newUserId();
const POINTER_COLORS = ['#e11d48', '#2563eb', '#16a34a', '#9333ea', '#d97706', '#0891b2', '#db2777', '#4f46e5'];
let hash = 0;
for (const ch of clientId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
const pointerColor = POINTER_COLORS[hash % POINTER_COLORS.length]!;
const fallbackName = () => `User-${clientId.slice(0, 4)}`;
const cleanName = (v: string) => v.trim().slice(0, 24);
const userName = ref(cleanName(localStorage.getItem('bd-name') ?? '') || fallbackName());

type LiveCursor = PeerCursor & { seen: number };
const peerCursors = ref<Record<string, LiveCursor>>({});
const cursorList = computed(() => Object.values(peerCursors.value));
let cursorPruneTimer: ReturnType<typeof setInterval> | null = null;
const status = ref<SyncStatus>('connecting');
const brokerUp = ref(false);
const lastError = ref('');

// WS 'open' alone isn't enough: strokes only cross boards when the broker link is up.
const displayStatus = computed(() =>
  status.value !== 'open' ? status.value : brokerUp.value ? 'open' : 'reconnecting broker',
);
const dotClass = computed(() =>
  displayStatus.value === 'open'
    ? 'open'
    : displayStatus.value === 'closed'
      ? 'closed'
      : 'connecting',
);

// Own stroke ids: the broker echoes our publishes back through the relay —
// dedupe by id so our local preview is never doubled by our own echo.
const ownIds = new Set<string>();

// Live progress updates reuse a stroke id: replace in place so a stroke grows
// where it started instead of jumping to the end or appearing as copies.
function upsertStroke(list: Stroke[], s: Stroke): Stroke[] {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.id === s.id) {
      const next = list.slice();
      next[i] = s;
      return next;
    }
  }
  return [...list, s];
}

const sync = new BoardSync(session, {
  onSnapshot: (list) => {
    strokes.value = list;
    peerCursors.value = {};
  },
  onStroke: (s) => {
    if (ownIds.has(s.id)) return;
    strokes.value = upsertStroke(strokes.value, s);
  },
  onClear: () => {
    strokes.value = [];
  },
  onPresence: (n) => {
    presence.value = n;
  },
  onBroker: (up) => {
    brokerUp.value = up;
  },
  onCursor: (c) => {
    if (c.id === clientId) return; // your own pointer is drawn by your browser
    peerCursors.value = { ...peerCursors.value, [c.id]: { ...c, seen: Date.now() } };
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

// In-progress local stroke: drawn at pointer rate on the local overlay canvas,
// streamed to peers so they see it live (own echo ignored via ownIds).
function onLiveStroke(s: Stroke): void {
  ownIds.add(s.id);
  sync.sendStroke(s);
}

// Pointer released: commit optimistically locally + final update to peers.
function onLocalStroke(s: Stroke): void {
  ownIds.add(s.id);
  strokes.value = upsertStroke(strokes.value, s);
  sync.sendStroke(s);
}

function onClear(): void {
  strokes.value = []; // local immediately; peers get it via the round trip
  sync.sendClear();
}

// ---- named live pointers ---------------------------------------------------
let lastPointer: [number, number] | null = null;

function sendLocalCursor(): void {
  if (!lastPointer) return;
  sync.sendCursor({
    id: clientId,
    n: cleanName(userName.value) || fallbackName(),
    x: lastPointer[0],
    y: lastPointer[1],
    c: pointerColor,
  });
}

function onCursorMove(x: number, y: number): void {
  lastPointer = [x, y];
  sendLocalCursor();
}

watch(userName, (v) => {
  const n = cleanName(v);
  if (n) localStorage.setItem('bd-name', n);
  sendLocalCursor(); // update your tag on peers right away as you rename
});

async function copyLink(): Promise<void> {
  await navigator.clipboard.writeText(location.href);
  lastError.value = 'invite link copied';
  setTimeout(() => (lastError.value = ''), 2000);
}

onMounted(() => {
  sync.connect();
  // Pointers not refreshed in the last 5s (idle, closed tab, left board) fade out
  cursorPruneTimer = setInterval(() => {
    const now = Date.now();
    const entries = Object.entries(peerCursors.value).filter(([, c]) => now - c.seen < 5000);
    if (entries.length !== Object.keys(peerCursors.value).length) {
      peerCursors.value = Object.fromEntries(entries);
    }
  }, 1000);
});
onUnmounted(() => {
  sync.close();
  if (cursorPruneTimer) clearInterval(cursorPruneTimer);
});
</script>

<template>
  <div class="app">
    <header>
      <span class="logo">◍ bellows-draw</span>
      <button class="session-chip" title="Copy invite link" @click="copyLink">
        session: <b>{{ session }}</b> ⧉
      </button>
      <input
        v-model="userName"
        class="name-input"
        type="text"
        maxlength="24"
        placeholder="your name"
        aria-label="your name"
        title="Name shown on your pointer"
      />
      <span class="meta">
        <span class="dot" :class="dotClass" /> {{ displayStatus }}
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
        :cursors="cursorList"
        @live="onLiveStroke"
        @stroke="onLocalStroke"
        @cursor="onCursorMove"
      />
    </main>

    <Toolbar
      v-model:color="color"
      v-model:width="width"
      v-model:eraser="eraser"
      :colors="COLORS"
      @clear="onClear"
    />

    <div v-if="lastError || (status === 'open' && !brokerUp)" class="toast">
      {{ lastError || 'broker offline — sharing paused, reconnecting automatically…' }}
    </div>
  </div>
</template>
