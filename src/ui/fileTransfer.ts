import { overlayDoc } from './overlayDoc';

/** Saves `text` through a temporary link (works in the WebView without a native dialog; also from a child window). */
export function downloadText(name: string, text: string, mime = 'application/json'): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = overlayDoc().createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Opens the file picker; `onText` gets the content of the chosen file (nothing happens when the picker is cancelled). */
export function pickTextFile(accept: string, onText: (text: string) => void): void {
  const input = overlayDoc().createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.onchange = () => void input.files?.[0]?.text().then(onText);
  input.click();
}
