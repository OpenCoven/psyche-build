<template>
  <div class="terminal-page">
    <header>
      <a href="/" class="back-button">← psyche</a>
      <h1>{{ paneTitle }}</h1>
      <div class="session-info">
        <span>{{ dimensions.width }}×{{ dimensions.height }}</span>
        <span class="status-indicator" :style="{ color: connected ? 'var(--success)' : 'var(--danger-soft)' }">●</span>
      </div>
    </header>

    <!-- Keyboard toolbar (always visible for easier terminal control) -->
    <div class="mobile-toolbar">
      <button @click="toggleCtrl" :class="{ active: ctrlActive }" class="toolbar-key">Ctrl</button>
      <button @click="toggleAlt" :class="{ active: altActive }" class="toolbar-key">Alt</button>
      <button @click="toggleShift" :class="{ active: shiftActive }" class="toolbar-key">Shift</button>
      <button @click="sendKey('Escape')" class="toolbar-key">Esc</button>
      <button @click="sendKey('Tab')" class="toolbar-key">Tab</button>
      <button @click="sendKey('Enter')" class="toolbar-key">Enter</button>
      <button @click="sendKey('ArrowUp')" class="toolbar-key">↑</button>
      <button @click="sendKey('ArrowDown')" class="toolbar-key">↓</button>
      <button @click="sendKey('ArrowLeft')" class="toolbar-key">←</button>
      <button @click="sendKey('ArrowRight')" class="toolbar-key">→</button>
    </div>

    <!-- Hidden input for mobile keyboard -->
    <input
      v-if="isMobile"
      ref="mobileInputRef"
      type="text"
      class="mobile-input"
      v-model="mobileInputValue"
      @input="handleMobileInput"
      @keydown="handleMobileKeydown"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
    />

    <div class="terminal-content" @click="handleTerminalClick">
      <div class="terminal-output" :style="terminalContainerStyle">
        <div
          v-for="(row, rowIndex) in terminalBuffer"
          :key="rowIndex"
          class="terminal-row"
          :data-row="rowIndex"
          v-html="renderRow(row, rowIndex)"
        ></div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { mobileEdit } from '../terminal/input';
import { createTerminal } from '../terminal/screen';
import { readTerminalStream } from '../terminal/stream';

interface PaneSummary {
  id: string;
  slug: string;
}

// Get pane ID from URL
const paneId = window.location.pathname.split('/').pop() || '';

// State
const { terminalBuffer, dimensions, processMessage, renderRow } = createTerminal();
const connected = ref(false);
const paneTitle = ref('Loading...');
const isMobile = ref(false);
const ctrlActive = ref(false);
const altActive = ref(false);
const shiftActive = ref(false);
const mobileInputValue = ref('');
const mobileInputRef = ref<HTMLInputElement | null>(null);
const actualPaneId = ref('');

// Connect to stream
function connectToStream() {
  const streamPaneId = actualPaneId.value || paneId;
  const url = `/api/stream/${streamPaneId}`;

  fetch(url)
    .then(response => {
      if (!response.ok) throw new Error('Failed to connect');
      if (!response.body) throw new Error('No response body');

      const reader = response.body.getReader();
      connected.value = true;
      readTerminalStream(reader, processMessage).catch(() => {
        connected.value = false;
      });
    })
    .catch(() => {
      connected.value = false;
    });
}

// Computed
const terminalContainerStyle = computed(() => ({
  width: `${dimensions.value.width}ch`,
  maxWidth: '100vw',
  fontSize: `clamp(11px, calc(100vw / ${dimensions.value.width} / 0.6), 20px)`
}));

function toggleCtrl() {
  ctrlActive.value = !ctrlActive.value;
  if (ctrlActive.value && altActive.value) {
    altActive.value = false;
  }
}

function toggleAlt() {
  altActive.value = !altActive.value;
  if (altActive.value && ctrlActive.value) {
    ctrlActive.value = false;
  }
}

function toggleShift() {
  shiftActive.value = !shiftActive.value;
}

async function sendKey(key: string) {
  const keystrokeData = {
    key: key,
    ctrlKey: ctrlActive.value,
    altKey: altActive.value,
    shiftKey: shiftActive.value,
    metaKey: false
  };

  // Reset modifiers after sending
  ctrlActive.value = false;
  altActive.value = false;
  shiftActive.value = false;

  try {
    await fetch(`/api/keys/${actualPaneId.value}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(keystrokeData)
    });
  } catch (error) {
    // Silently ignore
  }
}

function focusMobileInput() {
  if (isMobile.value && mobileInputRef.value) {
    mobileInputRef.value.focus();
  }
}

function handleTerminalClick(event: MouseEvent) {
  const target = event.target instanceof Element ? event.target : null;
  const link = target?.closest('a.terminal-link') as HTMLAnchorElement | null;

  if (!link) {
    focusMobileInput();
    return;
  }

  event.preventDefault();
  event.stopPropagation();

  if (event.metaKey || event.ctrlKey) {
    window.open(link.href, '_blank', 'noopener,noreferrer');
    return;
  }

  focusMobileInput();
}

async function handleMobileInput(event: Event) {
  const target = event.target as HTMLInputElement;
  const edit = mobileEdit(mobileInputValue.value, target.value);
  if (edit?.kind === 'paste') {
    try {
      await fetch(`/api/keys/${actualPaneId.value}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: edit.text })
      });
    } catch {
      // A failed paste must still clear the local input.
    }
  } else if (edit?.kind === 'key') {
    for (let i = 0; i < edit.count; i++) sendKey(edit.key);
  }

  // Clear the input to allow continuous typing
  nextTick(() => {
    mobileInputValue.value = '';
  });
}

function handleMobileKeydown(event: KeyboardEvent) {
  // Handle special keys
  if (event.key === 'Enter') {
    event.preventDefault();
    sendKey('Enter');
  } else if (event.key === 'Backspace' && mobileInputValue.value === '') {
    event.preventDefault();
    sendKey('Backspace');
  }
}

// Keyboard input handling - send keystrokes to backend
function handleGlobalKeydown(event: KeyboardEvent) {
  // Don't capture keyboard if user is in browser UI (not focused on terminal)
  const activeElement = document.activeElement;
  if (activeElement && (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA')) {
    return; // Let normal input handling work
  }

  // Ignore modifier keys by themselves - they should only affect other keys
  const modifierKeys = ['Shift', 'Control', 'Alt', 'Meta'];
  if (modifierKeys.includes(event.key)) {
    return;
  }

  // Prevent default for most keys to avoid browser shortcuts
  if (!event.metaKey && !event.ctrlKey || event.key === 'c' || event.key === 'd') {
    event.preventDefault();
  }

  // Build the keystroke data
  const keystrokeData = {
    key: event.key,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    metaKey: event.metaKey
  };

  fetch(`/api/keys/${actualPaneId.value}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(keystrokeData)
  }).catch(error => {
    // Silently ignore keystroke errors
  });
}

// Lifecycle
onMounted(() => {
  // Detect mobile device
  isMobile.value = 'ontouchstart' in window || navigator.maxTouchPoints > 0 || window.innerWidth < 768;

  // Load pane info and start streaming
  fetch('/api/panes')
    .then(r => r.json())
    .then((data: { panes: PaneSummary[] }) => {
      // Try to find pane by ID first, then by slug (for backwards compat)
      let pane = data.panes.find(p => p.id === paneId);
      if (!pane) {
        pane = data.panes.find(p => p.slug === paneId);
      }
      if (pane) {
        paneTitle.value = pane.slug;
        actualPaneId.value = pane.id;
      }
      connectToStream();
    })
    .catch(err => {
      connectToStream();
    });

  // Add global keyboard listener
  document.addEventListener('keydown', handleGlobalKeydown);
});
</script>

<style src="../styles.css"></style>
