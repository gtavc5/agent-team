export const voiceVendors = [
  { value: "deepseek", label: "DeepSeek" },
  { value: "gemini", label: "Gemini" },
  { value: "qwen", label: "Qwen" },
] as const;
export type VoiceVendor = (typeof voiceVendors)[number]["value"];

const preference = "yaat-voice-vendor";
const keyName = (vendor: VoiceVendor) => `yaat-voice-key-${vendor}`;

export function voiceVendor(): VoiceVendor {
  const saved = localStorage.getItem(preference);
  return voiceVendors.find(({ value }) => value === saved)?.value ?? "deepseek";
}

export function selectVoiceVendor(vendor: VoiceVendor) {
  localStorage.setItem(preference, vendor);
}

export function readVoiceKey(vendor: VoiceVendor) {
  return vendor === "deepseek" ? "" : (localStorage.getItem(keyName(vendor)) ?? "");
}

export function saveVoiceKey(vendor: Exclude<VoiceVendor, "deepseek">, value: string) {
  const key = value.trim();
  if (key) localStorage.setItem(keyName(vendor), key);
  else localStorage.removeItem(keyName(vendor));
}
