import React, { useId } from 'react';

interface TripCanvasIconProps {
  className?: string;
  title?: string;
}

export const TripCanvasIcon: React.FC<TripCanvasIconProps> = ({
  className = 'w-6 h-6',
  title,
}) => {
  const uid = useId();
  const id = (name: string) => `${uid}-${name}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      {title ? <title>{title}</title> : null}
      <defs>
        <linearGradient id={id('bg')} x1="6" y1="0" x2="58" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="48%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#312E81" />
        </linearGradient>
        <radialGradient
          id={id('glow')}
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(14 8) rotate(45) scale(50)"
        >
          <stop offset="0%" stopColor="#93C5FD" stopOpacity="0.48" />
          <stop offset="100%" stopColor="#2563EB" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id('rim')} x1="32" y1="0" x2="32" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
          <stop offset="55%" stopColor="#FFFFFF" stopOpacity="0.10" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.04" />
        </linearGradient>
        <linearGradient
          id={id('route')}
          x1="19"
          y1="47"
          x2="43.5"
          y2="39"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="58%" stopColor="#BAE6FD" />
          <stop offset="100%" stopColor="#FFFFFF" />
        </linearGradient>
        <linearGradient
          id={id('pin')}
          x1="43.5"
          y1="9.5"
          x2="43.5"
          y2="38"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#EEF2FF" />
        </linearGradient>
        <linearGradient
          id={id('pin-dot')}
          x1="43.5"
          y1="16.5"
          x2="43.5"
          y2="25.5"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#1D4ED8" />
          <stop offset="100%" stopColor="#3B82F6" />
        </linearGradient>
        <filter
          id={id('pin-shadow')}
          x="26"
          y="6"
          width="35"
          height="40"
          filterUnits="userSpaceOnUse"
          colorInterpolationFilters="sRGB"
        >
          <feDropShadow
            dx="0"
            dy="2.2"
            stdDeviation="2.1"
            floodColor="#1E1B4B"
            floodOpacity="0.36"
          />
        </filter>
        <filter
          id={id('node-shadow')}
          x="10"
          y="37"
          width="20"
          height="20"
          filterUnits="userSpaceOnUse"
          colorInterpolationFilters="sRGB"
        >
          <feDropShadow
            dx="0"
            dy="1.6"
            stdDeviation="1.6"
            floodColor="#1E1B4B"
            floodOpacity="0.32"
          />
        </filter>
        <clipPath id={id('canvas-clip')}>
          <rect x="9.65" y="10.65" width="44.7" height="42.7" rx="6.35" />
        </clipPath>
      </defs>

      <rect x="0" y="0" width="64" height="64" rx="16" fill={`url(#${id('bg')})`} />
      <rect x="0" y="0" width="64" height="64" rx="16" fill={`url(#${id('glow')})`} />
      <rect
        x="0.75"
        y="0.75"
        width="62.5"
        height="62.5"
        rx="15.25"
        stroke={`url(#${id('rim')})`}
        strokeWidth="1.5"
      />

      <g clipPath={`url(#${id('canvas-clip')})`}>
        <rect
          x="9.65"
          y="10.65"
          width="44.7"
          height="42.7"
          rx="6.35"
          fill="#FFFFFF"
          fillOpacity="0.10"
        />
        <path
          d="M 30 46 Q 42 43 56 49"
          stroke="#FFFFFF"
          strokeOpacity="0.10"
          strokeWidth="1.4"
          fill="none"
        />
        <path
          d="M 30 33 Q 40 31 56 26"
          stroke="#FFFFFF"
          strokeOpacity="0.08"
          strokeWidth="1.2"
          fill="none"
        />
        <line
          x1="29.5"
          y1="11.3"
          x2="29.5"
          y2="52.7"
          stroke="#FFFFFF"
          strokeOpacity="0.22"
          strokeWidth="1.3"
        />
      </g>
      <rect
        x="9.65"
        y="10.65"
        width="44.7"
        height="42.7"
        rx="6.35"
        stroke="#FFFFFF"
        strokeOpacity="0.22"
        strokeWidth="1.3"
      />

      <rect x="13" y="14.5" width="13" height="8" rx="2.4" fill="#FFFFFF" fillOpacity="0.42" />
      <rect x="13" y="25" width="13" height="10.5" rx="2.4" fill="#FFFFFF" fillOpacity="0.26" />

      <ellipse cx="43.5" cy="40.6" rx="5.2" ry="1.8" fill="#1E1B4B" fillOpacity="0.24" />

      <path
        d="M 19.5 46.5 C 29 46.5, 31.5 39.2, 43.5 39.2"
        stroke={`url(#${id('route')})`}
        strokeWidth="4.4"
        strokeLinecap="round"
      />

      <g filter={`url(#${id('node-shadow')})`}>
        <circle cx="19.5" cy="46.5" r="4.9" fill="#FFFFFF" />
        <circle cx="19.5" cy="46.5" r="2.2" fill="#0284C7" />
      </g>

      <g filter={`url(#${id('pin-shadow')})`}>
        <path
          d="M 43.5 9.8 C 37.3 9.8 32.3 14.8 32.3 21.0 C 32.3 28.3 40.5 35.6 42.6 37.4 C 43.1 37.8 43.9 37.8 44.4 37.4 C 46.5 35.6 54.7 28.3 54.7 21.0 C 54.7 14.8 49.7 9.8 43.5 9.8 Z"
          fill={`url(#${id('pin')})`}
        />
        <circle cx="43.5" cy="20.8" r="4.2" fill={`url(#${id('pin-dot')})`} />
      </g>
    </svg>
  );
};
