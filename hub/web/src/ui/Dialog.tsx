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
import { useEffect, type ReactNode } from 'react';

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

// The kit's ConfirmDialog (v0.2.0) can't yet mark its confirm button for the agent bridge, so it is marked here once
// the dialog shows: a step on it then needs a person. Goes when the kit takes `confirmProps` (v0.2.1).
function useMarkConfirm(text: string | null) {
  useEffect(() => {
    if (text === null) return;
    let frame = 0;
    const mark = () => {
      const buttons = document.querySelectorAll<HTMLElement>('[role="alertdialog"] button');
      const confirm = buttons[buttons.length - 1];
      if (confirm) confirm.dataset.agentConfirm = text;
      else frame = requestAnimationFrame(mark);
    };
    mark();
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [text]);
}

/** Asks before an action: focus starts on Cancel, and only a person can confirm. */
export function ConfirmDialog({ text, onAnswer }: { text: string | null; onAnswer: (ok: boolean) => void }) {
  useMarkConfirm(text);
  return <KitConfirm open={text !== null} title="Are you sure?" text={text} onAnswer={onAnswer} />;
}

/** A glass sheet from the bottom edge (focus trap, Esc, outside press, swipe down), titled by `label`. */
export function Sheet({
  open,
  onOpenChange,
  label,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  children: ReactNode;
}) {
  return (
    // a form: open at full height, so its buttons are in reach
    <KitSheet open={open} onOpenChange={onOpenChange} snapPoints={[1]}>
      <SheetContent>
        <SheetTitle>{label}</SheetTitle>
        {children}
      </SheetContent>
    </KitSheet>
  );
}

export const DialogActions = KitActions;
