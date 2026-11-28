// Short-lived download log shown in the HUD (top left). Entries fade out after a few seconds.
const LIFETIME = 6000;
const MAX_ENTRIES = 8;

export function logEvent(text, kind = 'info') {
  const box = document.getElementById('log');
  if (!box) return;
  const line = document.createElement('div');
  line.className = `log-${kind}`;
  line.textContent = text;
  box.appendChild(line);
  while (box.children.length > MAX_ENTRIES) box.firstChild.remove();
  setTimeout(() => line.classList.add('fade'), LIFETIME);
  setTimeout(() => line.remove(), LIFETIME + 800);
}

export const hostOf = (url) => { try { return new URL(url, location.href).host; } catch (e) { return url; } };
