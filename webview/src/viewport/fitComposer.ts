export function fitComposer(input: HTMLTextAreaElement) {
  input.style.height = "36px";
  input.style.height = Math.min(input.scrollHeight, 120) + "px";
}
