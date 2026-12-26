import { useState } from 'react';
import { BUILD_SHARE_WORDS, BUILD_SHARES, type BuildShare } from '@agentlab/core/build-rules';
import { choose, GlyphTile, Group, Icon, PageSheet, press, Row, Wraps } from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

/** Who may find whose finished builds (`shared-build` in the agents): one setting, applied without restarts. */
export function SharedBuilds({ share, disabled }: { share: BuildShare; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const act = useAct();
  const pick = async (value: BuildShare) => {
    if (value !== share) {
      const done = await act('/api/manage/builds', { share: value });
      if (!done) return;
    }
    setOpen(false);
  };
  return (
    <>
      <Group
        header="Shared builds"
        footer="A finished build one agent hands in, another can use instead of building it."
      >
        <Row
          icon={<GlyphTile icon="archive" />}
          title="Who shares"
          detail={<Wraps>{BUILD_SHARE_WORDS[share].title}</Wraps>}
          chevron
          disabled={disabled}
          render={press(() => {
            setOpen(true);
          })}
        />
      </Group>
      <PageSheet open={open} onOpenChange={setOpen} title="Shared builds">
        <Group>
          {BUILD_SHARES.map((c) => (
            <Row
              key={c}
              title={<Wraps>{BUILD_SHARE_WORDS[c].title}</Wraps>}
              detail={<Wraps>{BUILD_SHARE_WORDS[c].detail}</Wraps>}
              trailing={c === share ? <Icon name="check" /> : undefined}
              render={choose(c === share, () => void pick(c))}
            />
          ))}
        </Group>
      </PageSheet>
    </>
  );
}
