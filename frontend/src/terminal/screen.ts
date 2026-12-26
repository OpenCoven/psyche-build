import { ref } from 'vue';
import { renderTerminalRow } from './render.js';

interface Attributes {
  fg?: string | null;
  bg?: string | null;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

// Erased cells have explicit defaults. Printed cells only carry active attributes.
export interface TerminalCell extends Attributes {
  char: string;
}

function blankCell(): TerminalCell {
  return {
    char: ' ', fg: null, bg: null, bold: false, dim: false,
    italic: false, underline: false, strikethrough: false,
  };
}

function findEscapeSequenceEnd(text: string, start: number): number {
  if (start + 1 >= text.length) return start + 1;

  const next = text[start + 1];

  // CSI sequence: ESC[
  if (next === '[') {
    for (let i = start + 2; i < text.length; i++) {
      const c = text[i];
      if ((c >= '@' && c <= '~')) {
        return i + 1;
      }
    }
  }

  // OSC sequence: ESC]
  if (next === ']') {
    for (let i = start + 2; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 7) { // BEL
        return i + 1;
      }
      if (code === 27 && i + 1 < text.length && text[i + 1] === '\\') { // ESC \
        return i + 2;
      }
    }
  }

  // Simple escape
  return start + 2;
}

export function createTerminal() {
  const terminalBuffer = ref<TerminalCell[][]>([]);
  const dimensions = ref({ width: 80, height: 24 });
  const cursorRow = ref(0);
  const cursorCol = ref(0);

  let currentAttrs: Attributes = {};

  function blankRow() {
    return Array(dimensions.value.width).fill(null).map(blankCell);
  }

  function initTerminal() {
    terminalBuffer.value = Array(dimensions.value.height).fill(null).map(blankRow);
  }

  // Parse ANSI codes and update buffer
  function parseAnsiAndUpdate(text: string, allowScrolling = true) {
    let i = 0;

    while (i < text.length) {
      const code = text.charCodeAt(i);

      // Check for escape sequence (ESC = 27)
      if (code === 27) {
        const seqEnd = findEscapeSequenceEnd(text, i);
        if (seqEnd > i) {
          const seq = text.substring(i, seqEnd);
          handleEscapeSequence(seq);
          i = seqEnd;
          continue;
        }
      }

      // Handle backspace
      if (code === 8) {
        if (cursorCol.value > 0) {
          cursorCol.value--;
        }
        i++;
        continue;
      }

      // Regular character
      handleCharacter(text[i], allowScrolling);
      i++;
    }
  }

  function handleEscapeSequence(seq: string) {
    if (seq.length < 2) return;

    if (seq[1] === '[') {
      // CSI sequence
      const params = seq.substring(2, seq.length - 1);
      const command = seq[seq.length - 1];
      handleCSI(params, command);
    }
  }

  function handleCSI(params: string, command: string) {
    const args = params.split(';').map(p => parseInt(p) || 0);

    switch (command) {
      case 'H': // Cursor position
      case 'f':
        cursorRow.value = Math.min(Math.max((args[0] || 1) - 1, 0), dimensions.value.height - 1);
        cursorCol.value = Math.min(Math.max((args[1] || 1) - 1, 0), dimensions.value.width - 1);
        break;

      case 'A': // Cursor up
        cursorRow.value = Math.max(cursorRow.value - (args[0] || 1), 0);
        break;

      case 'B': // Cursor down
        cursorRow.value = Math.min(cursorRow.value + (args[0] || 1), dimensions.value.height - 1);
        break;

      case 'C': // Cursor forward
        cursorCol.value = Math.min(cursorCol.value + (args[0] || 1), dimensions.value.width - 1);
        break;

      case 'D': // Cursor back
        cursorCol.value = Math.max(cursorCol.value - (args[0] || 1), 0);
        break;

      case 'G': // Cursor Horizontal Absolute
        cursorCol.value = Math.min(Math.max((args[0] || 1) - 1, 0), dimensions.value.width - 1);
        break;

      case 'J': // Erase display
        handleEraseDisplay(args[0] || 0);
        break;

      case 'K': // Erase line
        handleEraseLine(args[0] || 0);
        break;

      case 'm': // SGR (colors and attributes)
        handleSGR(args);
        break;
    }
  }

  function handleSGR(args: number[]) {
    if (args.length === 0 || args[0] === 0) {
      currentAttrs = {};
      return;
    }

    let i = 0;
    while (i < args.length) {
      const arg = args[i];

      if (arg === 0) {
        currentAttrs = {};
      } else if (arg === 1) {
        currentAttrs.bold = true;
      } else if (arg === 2) {
        currentAttrs.dim = true;
      } else if (arg === 3) {
        currentAttrs.italic = true;
      } else if (arg === 4) {
        currentAttrs.underline = true;
      } else if (arg === 9) {
        currentAttrs.strikethrough = true;
      } else if (arg === 22) {
        currentAttrs.bold = false;
        currentAttrs.dim = false;
      } else if (arg === 23) {
        currentAttrs.italic = false;
      } else if (arg === 24) {
        currentAttrs.underline = false;
      } else if (arg === 29) {
        currentAttrs.strikethrough = false;
      } else if (arg >= 30 && arg <= 37) {
        // Standard foreground colors
        currentAttrs.fg = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'][arg - 30];
      } else if (arg === 38) {
        // Extended foreground color
        if (i + 1 < args.length) {
          if (args[i + 1] === 5 && i + 2 < args.length) {
            // 256 color: 38;5;n
            currentAttrs.fg = 'c' + args[i + 2];
            i += 2;
          } else if (args[i + 1] === 2 && i + 4 < args.length) {
            // RGB color: 38;2;r;g;b
            currentAttrs.fg = `rgb(${args[i + 2]},${args[i + 3]},${args[i + 4]})`;
            i += 4;
          }
        }
      } else if (arg === 39) {
        currentAttrs.fg = null;
      } else if (arg >= 40 && arg <= 47) {
        // Standard background colors
        currentAttrs.bg = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'][arg - 40];
      } else if (arg === 48) {
        // Extended background color
        if (i + 1 < args.length) {
          if (args[i + 1] === 5 && i + 2 < args.length) {
            // 256 color: 48;5;n
            currentAttrs.bg = 'c' + args[i + 2];
            i += 2;
          } else if (args[i + 1] === 2 && i + 4 < args.length) {
            // RGB color: 48;2;r;g;b
            currentAttrs.bg = `rgb(${args[i + 2]},${args[i + 3]},${args[i + 4]})`;
            i += 4;
          }
        }
      } else if (arg === 49) {
        currentAttrs.bg = null;
      } else if (arg >= 90 && arg <= 97) {
        // Bright foreground colors
        currentAttrs.fg = 'bright-' + ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'][arg - 90];
      } else if (arg >= 100 && arg <= 107) {
        // Bright background colors
        currentAttrs.bg = 'bright-' + ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'][arg - 100];
      }

      i++;
    }
  }

  function advanceRow(allowScrolling: boolean) {
    cursorCol.value = 0;
    cursorRow.value++;
    if (cursorRow.value < dimensions.value.height) return;
    if (allowScrolling) {
      terminalBuffer.value.shift();
      terminalBuffer.value.push(blankRow());
    }
    cursorRow.value = dimensions.value.height - 1;
  }

  function handleCharacter(char: string, allowScrolling: boolean) {
    if (char === '\n') {
      advanceRow(allowScrolling);
      return;
    }

    if (char === '\r') {
      cursorCol.value = 0;
      return;
    }

    if (char === '\t') {
      cursorCol.value = Math.min(Math.floor((cursorCol.value + 8) / 8) * 8, dimensions.value.width - 1);
      return;
    }

    if (cursorCol.value >= dimensions.value.width) advanceRow(allowScrolling);

    if (cursorRow.value < dimensions.value.height && cursorCol.value < dimensions.value.width) {
      terminalBuffer.value[cursorRow.value][cursorCol.value] = {
        char: char,
        ...currentAttrs
      };
      cursorCol.value++;
    }
  }

  function handleEraseDisplay(mode: number) {
    if (mode === 2) {
      initTerminal();
    }
  }

  function handleEraseLine(mode: number) {
    if (mode !== 0 && mode !== 2) return;
    const start = mode === 0 ? cursorCol.value : 0;
    for (let col = start; col < dimensions.value.width; col++) {
      terminalBuffer.value[cursorRow.value][col] = blankCell();
    }
  }

  function processMessage(message: string) {
    const colonIndex = message.indexOf(':');
    if (colonIndex === -1) return;

    const type = message.substring(0, colonIndex);
    const jsonStr = message.substring(colonIndex + 1);

    try {
      const data = JSON.parse(jsonStr);

      switch (type) {
        case 'INIT':
          dimensions.value = { width: data.width, height: data.height };
          initTerminal();

          // Reset cursor to top-left before parsing INIT content
          cursorRow.value = 0;
          cursorCol.value = 0;

          // Parse content - NO scrolling for INIT, just clamp cursor to buffer
          parseAnsiAndUpdate(data.content || '', false);

          // Set cursor to actual tmux cursor position if provided
          if (data.cursorRow !== undefined && data.cursorCol !== undefined) {
            cursorRow.value = data.cursorRow;
            cursorCol.value = data.cursorCol;
          }
          break;

        case 'PATCH':
          const targetCursorRow = data.cursorRow;
          const targetCursorCol = data.cursorCol;

          // Apply changes - NO SCROLLING during patches
          data.changes.forEach((change: { text: string }) => {
            parseAnsiAndUpdate(change.text, false);
          });

          // Set cursor to final position from tmux
          if (targetCursorRow !== undefined && targetCursorCol !== undefined) {
            cursorRow.value = targetCursorRow;
            cursorCol.value = targetCursorCol;
          }
          break;

        case 'RESIZE':
          dimensions.value = { width: data.width, height: data.height };
          initTerminal();
          parseAnsiAndUpdate(data.content || '');
          break;

        case 'HEARTBEAT':
          break;
      }
    } catch (error) {
      // Silently ignore parse errors
    }
  }

  function renderRow(row: TerminalCell[], rowIndex: number) {
    return renderTerminalRow(row, rowIndex, cursorRow.value, cursorCol.value);
  }

  return { dimensions, terminalBuffer, processMessage, renderRow };
}
