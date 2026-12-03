import { useDocketAct, useDocketInbox } from '../../api/docket';
import type { DocketNotice } from '../../api/types';
import { byName } from '../../lib/docket';
import { Button } from '../../ui/Button';
import { LinkList } from '../../ui/chrome';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { Empty, Loading } from '../../ui/page';
import { When } from '../../ui/When';

const ICON: Record<DocketNotice['kind'], string> = {
  mention: 'at',
  reply: 'reply',
  assigned: 'user',
  ask: 'alert',
  invite: 'agents',
};

const WHAT: Record<DocketNotice['kind'], string> = {
  mention: 'mentioned you',
  reply: 'replied',
  assigned: 'assigned you',
  ask: 'waits on you',
  invite: 'asked you in',
};

/** Who did what, short enough for a phone's row: "Sara mentioned you"; the issue or board goes on the line below. */
export const noticeLine = (n: DocketNotice) => `${n.by === 'pipeline' ? 'Docket' : byName(n.by, '')} ${WHAT[n.kind]}`;

/** The viewer's Docket inbox, newest first: a tap opens the issue (or the board) and marks the notice read. */
export function InboxSheet({
  open,
  onClose,
  onIssue,
  onBoard,
}: {
  open: boolean;
  onClose: () => void;
  onIssue: (identifier: string) => void;
  onBoard: (key: string) => void;
}) {
  const inbox = useDocketInbox(open);
  const act = useDocketAct('');
  const items = inbox.data?.items ?? [];
  const go = (n: DocketNotice) => {
    if (!n.read) void act('read-inbox', n.issue ? { issue: n.issue } : {}, { quiet: true });
    if (n.issue) onIssue(n.issue);
    else onBoard(n.board);
  };
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={inbox.data?.unread ? `Inbox, ${inbox.data.unread} new` : 'Inbox'}
    >
      {!inbox.data ? (
        <Loading />
      ) : items.length === 0 ? (
        <Empty title="Nothing new" text="Mentions, replies, assignments and asks show here." icon="bell" />
      ) : (
        <>
          {inbox.data.unread > 0 && (
            <div>
              <Button
                label="Mark all read"
                icon="check"
                variant="quiet"
                small
                onClick={() => act('read-inbox', {}, { quiet: true })}
              />
            </div>
          )}
          <LinkList
            label="Notices"
            rows={items.map((n) => ({
              id: String(n.id),
              to: n.issue ? `/docket/${n.issue}` : `/docket/${n.board}`,
              onPress: () => {
                go(n);
              },
              title: noticeLine(n),
              detail: (
                <>
                  {n.issue || n.board} · <When t={n.at / 1000} />
                  {!n.read && ' · new'}
                </>
              ),
              icon: <Icon name={ICON[n.kind]} size={16} />,
              tile: n.kind === 'ask' ? 'warn' : true,
            }))}
          />
        </>
      )}
    </Sheet>
  );
}
