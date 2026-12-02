import type { Action } from '../api/types';
import { Button, LinkButton, type ButtonLook, type Variant } from './Button';
import { useAct } from '../api/useAct';
import { useFeedback, type Confirm } from '../lib/feedback';

export function ActButton({
  url,
  body,
  confirm,
  ...look
}: ButtonLook & { url: string; body?: Record<string, unknown>; confirm?: Confirm | null }) {
  const act = useAct();
  return <Button {...look} onClick={() => act(url, body, { confirm })} />;
}

export function Actions({ actions }: { actions: Action[] }) {
  return (
    <>
      {actions.map((a, i) => {
        const variant: Variant = a.primary ? 'primary' : a.type === 'link' && a.icon === 'arrow' ? 'quiet' : 'default';
        return a.type === 'link' ? (
          <LinkButton key={i} label={a.label} icon={a.icon} variant={variant} small to={a.href || '/'} />
        ) : (
          <ActButton
            key={i}
            label={a.label}
            icon={a.icon}
            variant={variant}
            small
            url={a.url || ''}
            body={a.body}
            confirm={a.confirm ? { text: a.confirm, action: a.label } : null}
          />
        );
      })}
    </>
  );
}

export function CopyButton({ text, label = 'Copy', small = true }: { text: string; label?: string; small?: boolean }) {
  const { toast } = useFeedback();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied');
    } catch {
      toast('Copy failed: select the text instead', true);
    }
  };
  return <Button label={label} icon="copy" small={small} onClick={copy} />;
}
