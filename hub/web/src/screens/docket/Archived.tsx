import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useDocketArchived, type DocketAct } from '../../api/docket';
import type { DocketBoard } from '../../api/types';
import { space } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { EmptyCard } from '../../ui/page';
import { List, Row } from '../../ui/Row';
import { Mono } from '../../ui/text';
import { When } from '../../ui/When';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0 },
});

/** A board's archived issues, a page of its settings: who archived each and when, and Unarchive to bring one back as
 * it was (one Linear archived comes back from Linear). A viewer sees them only. */
export function Archived({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const list = useDocketArchived(d.board.id);
  const [busy, setBusy] = useState('');
  const canWork = d.board.role !== 'viewer';
  const unarchive = async (id: string) => {
    setBusy(id);
    await act('unarchive-issue', { issue: id });
    await list.refetch();
    setBusy('');
  };
  if (list.isPending) return <EmptyCard icon="clock" title="Reading the archive…" />;
  if (list.isError) return <EmptyCard icon="alert" title="Couldn’t read the archive" text={list.error.message} />;
  if (!list.data.issues.length)
    return <EmptyCard icon="trash" title="Nothing archived" text="Archived issues show here, to bring back." />;
  return (
    <div {...stylex.props(styles.body)}>
      <Card>
        <List>
          {list.data.issues.map((i) => (
            <Row
              key={i.id}
              icon="trash"
              title={
                <>
                  <Mono>{i.identifier}</Mono> {i.title}
                </>
              }
              detail={
                <>
                  {i.linear ? 'Archived in Linear' : `Archived${i.by ? ` by ${i.by}` : ''}`} · <When t={i.at / 1000} />
                </>
              }
              actions={
                canWork && !i.linear ? (
                  <Button
                    label="Unarchive"
                    icon="history"
                    small
                    disabled={busy !== ''}
                    onClick={() => {
                      void unarchive(i.id);
                    }}
                  />
                ) : undefined
              }
            />
          ))}
        </List>
      </Card>
    </div>
  );
}
