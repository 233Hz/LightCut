import { useId } from 'react';

/**
 * Record-sleeve illustration: a square paper jacket with cropped display
 * letters, a vermilion paper fan, a slightly off-register printer's cross and
 * a half-visible vinyl disc. Decorative only — never carries interface copy.
 */
export function SleeveArt({ className }: { className?: string }) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const dotsId = `sleeve-dots-${uid}`;
  const clipId = `sleeve-clip-${uid}`;

  return (
    <svg
      className={className ? `sleeve-art ${className}` : 'sleeve-art'}
      viewBox="0 0 256 180"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <pattern id={dotsId} width="6" height="6" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1.3" fill="var(--sleeve-ink)" />
        </pattern>
        <clipPath id={clipId}>
          <rect x="22" y="18" width="144" height="144" />
        </clipPath>
      </defs>

      {/* Half-visible vinyl disc */}
      <g>
        <circle cx="174" cy="90" r="70" fill="var(--sleeve-ink)" />
        {[60, 52, 44, 36, 28].map((r) => (
          <circle
            key={r}
            cx="174"
            cy="90"
            r={r}
            fill="none"
            stroke="var(--sleeve-stock)"
            strokeOpacity="0.32"
            strokeWidth="1.2"
          />
        ))}
        <circle cx="174" cy="90" r="22" fill="var(--sleeve-spot)" stroke="var(--sleeve-ink)" strokeWidth="2" />
        <circle cx="174" cy="90" r="12.5" fill="none" stroke="var(--sleeve-ink)" strokeOpacity="0.3" strokeWidth="1.2" />
        <circle cx="174" cy="90" r="4.5" fill="var(--sleeve-ink)" />
        <path d="M174 70v6M174 104v6M154 90h6M188 90h6" stroke="var(--sleeve-ink)" strokeWidth="2" />
      </g>

      {/* Jacket offset shadow */}
      <rect x="28" y="26" width="144" height="144" fill="var(--sleeve-ink)" opacity="0.22" />

      {/* Jacket face */}
      <rect x="22" y="18" width="144" height="144" fill="var(--sleeve-stock)" stroke="var(--sleeve-ink)" strokeWidth="3" />

      <g clipPath={`url(#${clipId})`}>
        {/* Halftone patch, kept inside the plate and away from body copy */}
        <rect x="30" y="24" width="44" height="34" fill={`url(#${dotsId})`} opacity="0.4" />

        {/* Blunt-cut vermilion paper fan */}
        <path
          d="M166 162V94a68 68 0 0 0-68 68Z"
          fill="var(--sleeve-spot)"
          stroke="var(--sleeve-ink)"
          strokeWidth="2.4"
          strokeLinejoin="round"
        />
        <path d="M119 115l10-5-5 12Z" fill="var(--sleeve-stock)" />
        <path d="M102 146l11-7-5 14Z" fill="var(--sleeve-stock)" />

        {/* Oversized display letters sliced by the trim line */}
        <text
          x="7"
          y="116"
          fill="var(--sleeve-ink)"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="900"
          fontSize="118"
          letterSpacing="-6"
        >
          LC
        </text>

        {/* Two short paper scratches on the spot plate */}
        <path d="M129 147l11-11M137 152l9-9" stroke="var(--sleeve-stock)" strokeWidth="2" strokeLinecap="square" />

        {/* Slightly off-register printer's cross */}
        <g transform="translate(147 44)">
          <g transform="translate(2.5 2.5)" fill="var(--sleeve-spot)">
            <rect x="-8" y="-1.5" width="16" height="3" />
            <rect x="-1.5" y="-8" width="3" height="16" />
          </g>
          <g fill="var(--sleeve-ink)">
            <rect x="-8" y="-1.5" width="16" height="3" />
            <rect x="-1.5" y="-8" width="3" height="16" />
          </g>
        </g>
      </g>
    </svg>
  );
}
