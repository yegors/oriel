/** Inline SVG icons (24x24, stroke = currentColor). Static, trusted strings. */
const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  back: svg('<path d="M16 4 7 12l9 8z"/>'),
  home: svg('<circle cx="12" cy="12" r="7"/>'),
  recents: svg('<rect x="5.5" y="5.5" width="13" height="13" rx="2"/>'),
  notifications: svg('<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>'),
  keyboard: svg('<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6.5 10h.01M10 10h.01M14 10h.01M17.5 10h.01M7.5 14h9"/>'),
  volumeDown: svg('<path d="M3.5 9.5h4l5-4v13l-5-4h-4z"/><path d="M16 12h5"/>'),
  volumeUp: svg('<path d="M3.5 9.5h4l5-4v13l-5-4h-4z"/><path d="M16 12h5M18.5 9.5v5"/>'),
  // Two offset waveforms = audio/video sync.
  sync: svg('<path d="M3 8h3l2-3 3 6 2-3h8"/><path d="M3 16h8l2-3 3 6 2-3h3"/>'),
  disconnect: svg('<path d="M12 3v8"/><path d="M6.3 6.8a8 8 0 1 0 11.4 0"/>'),
} as const;
