const MAX_HEIGHT = 120;
const SKIP_MEASURE_NEWLINES = 6;
const SKIP_MEASURE_CHARS = 4096;

export function fitComposer(input: HTMLTextAreaElement) {
  const { value } = input;
  let newlines = 0;
  if (value.length <= SKIP_MEASURE_CHARS) {
    for (let i = -1; newlines < SKIP_MEASURE_NEWLINES && (i = value.indexOf("\n", i + 1)) >= 0;) {
      newlines++;
    }
  }
  if (value.length > SKIP_MEASURE_CHARS || newlines >= SKIP_MEASURE_NEWLINES) {
    input.style.height = `${MAX_HEIGHT}px`;
    return;
  }
  // Let the current CSS minimum define the single-line height.
  const previous = input.style.height;
  input.style.height = "auto";
  const height = input.scrollHeight;
  input.style.height = height ? `${Math.min(height, MAX_HEIGHT)}px` : previous;
}
