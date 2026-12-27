export function Coffee() {
  return (
    <svg className="coffee" viewBox="0 0 300 180" aria-hidden="true">
      <circle cx="150" cy="94" r="77" fill="currentColor" opacity=".1" />
      <circle cx="208" cy="48" r="19" fill="currentColor" opacity=".46" />
      <path d="M0 128Q60 82 150 132T300 97V180H0" fill="currentColor" opacity=".08" />
      <path d="M0 135Q100 175 190 135T300 130V180H0" fill="currentColor" opacity=".1" />
      <g stroke="currentColor" fill="none" strokeWidth="5" strokeLinecap="round">
        <path d="M98 140h99M189 86h12a15 15 0 0 1 0 30h-17M135 62c-13-15 13-16 0-33m20 33c-13-15 13-16 0-33" />
      </g>
      <path fill="currentColor" d="M98 76h95v17q0 40-48 40H97l13-14q-12-10-12-26Z" />
      <g fill="var(--paper)">
        <circle cx="124" cy="101" r="5" />
        <circle cx="145" cy="101" r="5" />
        <circle cx="166" cy="101" r="5" />
      </g>
    </svg>
  );
}
