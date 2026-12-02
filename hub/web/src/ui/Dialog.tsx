import {
  ConfirmDialog as KitConfirm,
  Dialog as Root,
  DialogActions as KitActions,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Sheet as KitSheet,
  SheetContent,
  SheetTitle,
} from 'liquid-glass-ui-sdk';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Confirm } from '../lib/feedback';

const WIDE = { width: 'min(1000px, calc(100vw - 32px))' };

/** A centred glass dialog; `wide` for a document (a review) rather than a form. */
export function Dialog({
  open,
  onClose,
  title,
  text,
  wide,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  text?: ReactNode;
  wide?: boolean;
  children?: ReactNode;
}) {
  return (
    <Root
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent style={wide ? WIDE : undefined}>
        <DialogTitle>{title}</DialogTitle>
        {text && <DialogDescription>{text}</DialogDescription>}
        {children}
      </DialogContent>
    </Root>
  );
}

/** "Restart Scout? Running tasks …" as the title "Restart Scout?" and the rest as its text. */
function question(text: string, action: string): [string, string] {
  const end = text.indexOf('? ');
  if (end >= 0) return [text.slice(0, end + 1), text.slice(end + 2)];
  return text.endsWith('?') ? [text, ''] : [`${action}?`, text];
}

/** Asks before an action, titled by its question and confirmed by its own word (red when it removes or ends
 * something): focus starts on Cancel, and only a person can confirm. */
export function ConfirmDialog({ ask, onAnswer }: { ask: Confirm | null; onAnswer: (ok: boolean) => void }) {
  // the last question stays on the dialog while it closes
  const [shown, setShown] = useState(ask);
  if (ask && ask !== shown) setShown(ask);
  const [title, text] = shown ? question(shown.text, shown.action) : ['', ''];
  // marked for the agent bridge: a step on it needs a person
  const mark = shown ? ({ 'data-agent-confirm': shown.text } as ComponentProps<typeof KitConfirm>['confirmProps']) : undefined;
  return (
    <KitConfirm
      open={ask !== null}
      title={title}
      text={text || undefined}
      confirmLabel={shown?.action}
      destructive={shown?.danger}
      confirmProps={mark}
      onAnswer={onAnswer}
    />
  );
}

// a side panel: the whole height, beside the page rather than over its middle
const SIDE = { width: 'min(480px, calc(100vw - 32px))', height: 'calc(100dvh - 16px)', margin: 8 };

/** A glass sheet from the bottom edge (focus trap, Esc, outside press, swipe down), titled by `label`; `side` makes it
 * a panel from the right edge instead (a desktop's detail beside its list). */
export function Sheet({
  open,
  onOpenChange,
  label,
  side,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  side?: boolean;
  children: ReactNode;
}) {
  return (
    // a form: open at full height, so its buttons are in reach
    <KitSheet open={open} onOpenChange={onOpenChange} snapPoints={[1]} side={side ? 'right' : undefined}>
      <SheetContent style={side ? SIDE : undefined}>
        <SheetTitle>{label}</SheetTitle>
        {children}
      </SheetContent>
    </KitSheet>
  );
}

export const DialogActions = KitActions;
