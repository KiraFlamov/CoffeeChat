export const faces = [
  ['Стандартный', 'Default'],
  ['Кот Мокко', 'Mocha cat'],
  ['Капучино', 'Cappuccino'],
  ['Лягушка Матча', 'Matcha frog'],
  ['Призрак', 'Ghost'],
  ['Робот', 'Robot'],
  ['Панда', 'Panda'],
  ['Лис', 'Fox'],
] as const;

const ink = '#30283c';
const drawings = [
  null,
  <g key="cat" fill={ink}>
    <path d="M7 29 9 8l11 8q4-1 8 0L39 8l2 21q0 12-17 12T7 29" />
    <path fill="#f3a5a9" d="m11 18 1-6 5 5m14 0 5-5 1 6" />
    <path stroke="#fff1bc" d="m5 30 9 1m-9 4 9-2m20-2 9-1m-9 3 9 2" />
  </g>,
  <g key="cup">
    <path fill="none" stroke="#fff9ee" strokeWidth="4" d="M34 22Q46 20 42 29q-2 4-9 4" />
    <path fill="#fff9ee" d="M7 18Q22 9 37 18v10a15 13 0 0 1-30 0Z" />
    <ellipse cx="22" cy="18" rx="13" ry="4" fill="#995538" />
    <path fill="#ffdfae" d="M22 20q-11-4 0-3 10-1 0 3" />
    <path stroke="#fff9ee" strokeWidth="2" fill="none" d="M19 11q2-2 0-4t0-4m7 9q2-2 0-4t0-4" />
  </g>,
  <g key="frog" fill="#58996a">
    <circle cx="14" cy="17" r="9" />
    <circle cx="34" cy="17" r="9" />
    <ellipse cx="24" cy="28" rx="20" ry="14" />
    <ellipse cx="24" cy="34" rx="14" ry="8" fill="#e1edaf" />
    {[14, 34].map((x) => (
      <circle key={x} cx={x} cy="17" r="6" fill="white" />
    ))}
  </g>,
  <g key="ghost">
    <path fill="#fff6ef" d="M8 39V24a16 16 0 0 1 32 0v15l-8-4-8 5-8-5Z" />
    <path fill="#ffdb83" d="m36 4 2 5 5 2-5 2-2 5-2-5-5-2 5-2Z" />
  </g>,
  <g key="bot">
    <path stroke={ink} strokeWidth="2" d="M24 7v9" />
    <circle cx="24" cy="7" r="3" fill="#f05642" />
    <rect x="4" y="21" width="40" height="11" rx="4" fill="#4262a6" />
    <rect x="7" y="13" width="34" height="27" rx="8" fill="#edf6ff" />
    <rect x="10" y="17" width="28" height="19" rx="6" fill={ink} />
  </g>,
  <g key="panda" fill={ink}>
    {[12, 36].map((x) => (
      <circle key={x} cx={x} cy="13" r="8" />
    ))}
    <ellipse fill="#fffcf3" cx="24" cy="26" rx="18" ry="15" />
    {[16, 32].map((x) => (
      <ellipse key={x} cx={x} cy="25" rx="5" ry="6" />
    ))}
  </g>,
  <g key="fox">
    <path fill="#dd6231" d="M4 29 9 6l12 9h6L39 6l5 23-20 14Z" />
    <path fill="#fff2d6" d="M4 29q12-4 20 5 8-9 20-5L24 43Z" />
    <ellipse cx="24" cy="34" rx="3" ry="2" fill={ink} />
  </g>,
];

export function Portrait({ index }: { index: number }) {
  const bg = ['', '#f4ac71', '#acd9d6', '#ffe39a', '#aaa1ee', '#97c7fc', '#edb8d5', '#bddacd'][
    index
  ];
  const face = drawings[index];
  const color = index === 5 ? '#85ffdb' : index === 1 || index === 6 ? '#ffe89b' : ink;
  return (
    <svg viewBox="0 0 48 48">
      <path fill={bg} d="M0 0h48v48H0Z" />
      {face}
      <g
        transform={index === 2 ? 'translate(-2 3)' : undefined}
        stroke={color}
        fill="none"
        strokeLinecap="round"
      >
        <path strokeWidth="3.5" d={index === 3 ? 'M14 16v2m20-2v2' : 'M16 24v1m16-1v1'} />
        {index !== 7 && (
          <path strokeWidth="1.8" d={index === 3 ? 'M18 25q6 5 12 0' : 'M21 30q3 3 6 0'} />
        )}
      </g>
    </svg>
  );
}
