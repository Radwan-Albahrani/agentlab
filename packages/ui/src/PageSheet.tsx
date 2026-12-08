import * as stylex from '@stylexjs/stylex';
import { Button, Sheet, SheetContent, SheetTitle } from 'liquid-glass-ui-sdk';
import { font, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { useWide } from './hooks/useMedia';
import { DeskDialog } from './DeskDialog';

// A page that comes up over the screen to show more of one thing: a run's items, a log, a person. Title and Done at
// the top, groups under it. Solid, like every sheet; a dialog on a desktop.

const styles = stylex.create({
  sheet: { display: 'grid', gap: 26, alignContent: 'start', minWidth: 0 },
  head: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', gap: space.md },
  title: {
    fontFamily: font.sans,
    fontSize: type.headline,
    fontWeight: 600,
    // up to two lines, so a long title still says what it is about
    display: '-webkit-box',
    WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    textAlign: 'start', // a second line starts under the first, not centred
  },
});

export function PageSheet({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
}) {
  const wide = useWide();
  if (wide)
    return (
      <DeskDialog open={open} onOpenChange={onOpenChange} title={title} width="lg">
        {children}
      </DeskDialog>
    );
  return (
    <Sheet open={open} onOpenChange={onOpenChange} snapPoints={[1]}>
      <SheetContent material="solid" data-perf="sheet">
        <div {...stylex.props(styles.sheet)}>
          <div {...stylex.props(styles.head)}>
            <SheetTitle {...stylex.props(styles.title)}>{title}</SheetTitle>
            <Button
              variant="plain"
              data-perf="close-sheet"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              Done
            </Button>
          </div>
          {children}
        </div>
      </SheetContent>
    </Sheet>
  );
}
