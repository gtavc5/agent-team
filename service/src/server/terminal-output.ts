// node-pty decodes split UTF-8. Keep replay cuts at VT ground state too: a tail
// starting inside an OSC/DCS could print its payload as shell output.
const LIMIT = 100_000;
type State = "text" | "escape" | "intermediate" | "csi" | "osc" | "string";

function advance(state: State, char: string): State {
  if (char === "\x1b") return "escape";
  if (char === "\x18" || char === "\x1a" || char === "\x9c") return "text";
  if (state === "osc" && char === "\x07") return "text";
  if (state === "osc" || state === "string") return state;
  if (char === "\x9b" || (state === "escape" && char === "[")) return "csi";
  if (char === "\x9d" || (state === "escape" && char === "]")) return "osc";
  if ("\x90\x98\x9e\x9f".includes(char) || (state === "escape" && "PX^_".includes(char)))
    return "string";
  if (state === "csi") return char >= "@" && char <= "~" ? "text" : state;
  if (state === "escape" || state === "intermediate") {
    if (char >= " " && char <= "/") return "intermediate";
    if (char < "0" || char > "~") return state;
  }
  return "text";
}

export class TerminalOutput {
  private state: State = "text";
  private pending = "";
  private dropping = false;
  private chunks: string[] = [];
  private length = 0;

  replay(): string {
    return this.chunks.join("");
  }

  append(data: string): string {
    let start = 0;
    let end = 0;
    let output = "";
    // Deliver only complete sequences so a query split across attach is either
    // live (one answer) or entirely in the suppressed replay (no answers).
    for (const char of data) {
      end += char.length;
      const wasText = this.state === "text";
      this.state = advance(this.state, char);
      if (this.state !== "text") continue;
      if (this.dropping) {
        this.dropping = false;
        start = end;
        continue;
      }
      if (
        wasText &&
        end - start < 4096 &&
        end < data.length &&
        data[end] !== "\x1b" &&
        !(data.charCodeAt(end) >= 0x80 && data.charCodeAt(end) <= 0x9f)
      )
        continue;
      const part = this.pending + data.slice(start, end);
      this.pending = "";
      start = end;
      if (part.length > LIMIT) continue;
      output += part;
      const last = this.chunks.length - 1;
      if (last >= 0 && this.chunks[last].length + part.length <= 4096) this.chunks[last] += part;
      else this.chunks.push(part);
      this.length += part.length;
      while (this.length > LIMIT) this.length -= this.chunks.shift()!.length;
    }
    if (!this.dropping) this.pending += data.slice(start);
    if (this.pending.length > LIMIT) {
      this.dropping = true;
      this.pending = "";
    }
    return output;
  }
}
