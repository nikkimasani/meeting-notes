/** Decorative lines only. The player uses the actual audio waveform. */
export function Soundscape() {
  return (
    <svg className="soundscape" aria-hidden="true" viewBox="0 0 600 180" preserveAspectRatio="none">
      <defs>
        <linearGradient id="ribbon">
          <stop stopColor="#919aff" stopOpacity="0" />
          <stop offset=".38" stopColor="#817bff" />
          <stop offset=".7" stopColor="#77e8ff" />
          <stop offset="1" stopColor="#dbbaff" />
        </linearGradient>
      </defs>
      <g stroke="url(#ribbon)" strokeWidth="1.15" fill="none">
        {Array.from({ length: 36 }, (_, i) => (
          <path
            key={i}
            opacity={0.35 + i / 85}
            d={`M0 ${92 + i} C120 ${-36 + i * 4} 180 ${240 - i * 3} 300 ${100 - i * 1.5} S455 ${-55 + i * 8} 630 ${119 - i * 3}`}
          />
        ))}
      </g>
    </svg>
  );
}
