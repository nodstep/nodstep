/**
 * The Nodstep mark: a tick drawn as three connected workflow steps, the last
 * one larger. Drawn in the theme's ink, so it follows light and dark mode.
 * Source artwork: docs/brand/.
 */
export function LogoMark({ size = 24 }: { size?: number }) {
  return (
    <svg className="logo-mark" viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="var(--accent)" />
      <path d="M17 33 28 44 46 23" fill="none" stroke="var(--accent-text)" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="17" cy="33" r="4.5" fill="var(--accent-text)" />
      <circle cx="28" cy="44" r="4.5" fill="var(--accent-text)" />
      <circle cx="46" cy="23" r="6.5" fill="var(--accent-text)" stroke="var(--accent)" strokeWidth="2.5" />
    </svg>
  );
}
