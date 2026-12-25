import { Portrait, faces } from './Portrait';
const paths = {
  coffee: 'M3 9h14v6a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z M17 10h1a4 4 0 0 1 0 8h-2M6 3v2m4-3v3m4-2v2',
  panel: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM9 3v18',
  settings:
    'M10 2h4l.7 2.5 2 .9 2.4-1.1 2.1 3.6-1.9 1.8v4.6l1.9 1.8-2.1 3.6-2.4-1.1-2 .9L14 22h-4l-.7-2.5-2-.9-2.4 1.1-2.1-3.6 1.9-1.8V9.7L2.8 7.9l2.1-3.6 2.4 1.1 2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  back: 'M20 12H4m7-7-7 7 7 7',
  close: 'M6 6l12 12M18 6 6 18',
  refresh: 'M20 10a8 8 0 1 0-1 7M20 4v6h-6',
  plus: 'M12 4v16M4 12h16',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3',
  smile: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM8 14q4 5 8 0M9 9h.1M15 9h.1',
  send: 'M22 2 2 10l9 3 3 9zM11 13 22 2',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      width="21"
      height="21"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Avatar({
  id,
  group = false,
  face = 0,
}: {
  id: string;
  group?: boolean;
  face?: number | undefined;
}) {
  if (!group && face > 0 && faces[face])
    return (
      <span className="avatar" data-face={face} aria-hidden="true">
        <Portrait index={face} />
      </span>
    );
  const variant = (id.charCodeAt(0) + id.charCodeAt(1)) % 4;
  const cool = variant % 2 === 1;
  const hair = cool ? '#33292a' : '#562f26';
  return (
    <span className="avatar" aria-hidden="true">
      <svg viewBox="0 0 48 48">
        <path
          fill={
            group
              ? cool
                ? '#a2dddd'
                : '#ffc487'
              : ['#ffd0ab', '#c7d7ff', '#efbed5', '#a1dbcf'][variant]
          }
          d="M0 0h48v48H0z"
        />
        {group ? (
          <>
            <circle cx="31" cy="16" r="9" fill="#fff3c7" />
            <path fill={cool ? '#488a8b' : '#df794d'} d="M0 34L14 12l18 20 16-10v26H0Z" />
            <path fill={cool ? '#1e5152' : '#943f34'} d="M0 30q14 6 25-2t23-1v21H0Z" />
            <path fill={cool ? '#143634' : '#512c30'} d="M0 36q15-8 30 1l18-5v16H0Z" />
          </>
        ) : (
          <>
            <path fill={hair} d="M10 31Q6 5 24 5q16 0 14 26Z" />
            <path
              fill={['#a15139', '#345991', '#80375b', '#426559'][variant]}
              d="M3 48q1-15 21-15t21 15Z"
            />
            <path fill="#f3ae7b" d="M20 26h8v10q-4 5-8 0Z" />
            <ellipse cx="24" cy="21" rx="11" ry="12" fill="#ffca99" />
            <path
              fill={hair}
              d={
                cool
                  ? 'M12 20Q7 6 20 7q8-5 17 2l-3 11-2-5q-8 3-16 0Z'
                  : 'M11 38V19Q12 4 25 6q14 0 12 30l-5-7 1-10q-6-2-9-8-3 7-10 9l2 14Z'
              }
            />
            <path stroke="#513024" strokeWidth="2.3" strokeLinecap="round" d="M19 22v.4m10-.4v.4" />
            <path d="M21 27q3 3 6 0" fill="none" stroke="#984b32" strokeLinecap="round" />
          </>
        )}
      </svg>
    </span>
  );
}
