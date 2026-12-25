import { Avatar } from './Icon';
type Props = { lang: 'ru' | 'en' };
export function MessageTime({ value, lang }: Props & { value: number | undefined }) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const locale = lang === 'ru' ? 'ru-RU' : 'en-GB';
  return (
    <time
      dateTime={date.toISOString()}
      title={
        (lang === 'ru' ? 'По часам отправителя · ' : 'Sender clock · ') +
        date.toLocaleString(locale)
      }
    >
      {date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
    </time>
  );
}
type SummaryPost = {
  unread?: boolean;
  deleted?: boolean;
  text: string;
  composedAt?: number | undefined;
};
export function ChatSummary({
  title,
  id,
  face,
  group,
  posts,
  lang,
  fallback,
  typing,
  detail,
  draft,
}: Props & {
  title: string;
  id?: string;
  face?: number | undefined;
  group?: boolean;
  posts: SummaryPost[] | undefined;
  fallback?: string | undefined;
  typing?: boolean;
  detail?: string;
  draft?: string | undefined;
}) {
  const count = posts?.filter((p) => p.unread && !p.deleted).length ?? 0;
  const last = posts?.at(-1);
  const ru = lang === 'ru';
  const preview = last?.deleted
    ? ru
      ? 'Удалено'
      : 'Deleted'
    : last?.text || fallback || (ru ? 'Пока нет сообщений' : 'No messages yet');
  return (
    <>
      <Avatar face={face} id={id ?? title} group={!!group} />
      <span className="threadSummary">
        <bdi>{title}</bdi>
        <small dir="auto">
          {typing ? (
            <em>{ru ? 'Печатает…' : 'Typing…'}</em>
          ) : draft?.trim() ? (
            <>
              <em>{ru ? 'Черновик' : 'Draft'}</em> · <bdi>{draft}</bdi>
            </>
          ) : (
            preview
          )}
        </small>
      </span>
      <span className="threadMeta">
        <MessageTime value={last?.composedAt} lang={lang} />
        {count > 0 ? (
          <span
            className="unread"
            aria-label={(ru ? 'Непрочитанных сообщений ' : 'Unread messages ') + count}
          >
            {count}
          </span>
        ) : (
          detail && <small>{detail}</small>
        )}
      </span>
    </>
  );
}
export function revealDetails({ currentTarget }: { currentTarget: HTMLDetailsElement }) {
  if (currentTarget.open) currentTarget.scrollIntoView?.({ block: 'nearest' });
}
export function Receipts({
  lang,
  total,
  delivered,
  read,
}: Props & { total: number; delivered: string[]; read: string[] }) {
  const ru = lang === 'ru';
  const sent = ru ? 'Отправлено' : 'Sent';
  const delivery = (ru ? 'Доставлено' : 'Delivered') + ' ' + delivered.length + '/' + total;
  const seen = (ru ? 'Прочитано' : 'Read') + ' ' + read.length + '/' + total;
  const label = [sent, delivery, seen].join(' · ');
  return (
    <details onToggle={revealDetails} className="receipts" data-read={!!read.length}>
      <summary aria-label={label} title={label}>
        <span aria-hidden="true">
          {read.length || delivered.length ? '✓✓' : '✓'}
          {total > 1 &&
            delivered.length > 0 &&
            ' ' + (read.length || delivered.length) + '/' + total}
        </span>
      </summary>
      <small>{sent}</small>
      <small>
        {delivery} · {delivered.join(', ') || '—'}
      </small>
      <small>
        {seen} · {read.join(', ') || '—'}
      </small>
      <small>
        {ru ? 'Отметка о чтении может быть отключена.' : 'Read receipts may be turned off.'}
      </small>
    </details>
  );
}
