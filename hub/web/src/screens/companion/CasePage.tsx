import * as stylex from '@stylexjs/stylex';
import { useCompanion, useCompanionTask } from '../../api/queries';
import { Screen } from '../../app/Screen';
import { chatApp } from '../../lib/companion';
import { colors, media, radius, space } from '../../theme/tokens.stylex';
import { LinkButton } from '../../ui/Button';
import { CaseBody, caseLink } from './Cases';
import { ChatAppContext } from './chatApp';

const styles = stylex.create({
  // the case's ways out, along the foot of the page as it scrolls: above the phone's tab bar
  toolbar: {
    position: 'sticky',
    zIndex: 5,
    bottom: { default: space.lg, [media.nav]: 'calc(env(safe-area-inset-bottom) + 84px)' },
    display: 'flex',
    justifyContent: 'center',
    gap: space.sm,
    flexWrap: 'wrap',
    width: 'fit-content',
    marginInline: 'auto',
    padding: space.sm,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
});

/** A case on its own page (`/agents/<agent>/<companion>/cases/<id>`): the bar title is the case, Back is Cases. */
export function CasePage({ profile, name, id }: { profile: string; name: string; id: string }) {
  const companion = useCompanion(name).data;
  const query = useCompanionTask(name, id);
  const title = query.data ? query.data.title || query.data.requester || 'Case' : 'Case';
  return (
    <Screen title={title} query={query}>
      {(t) => {
        const app = chatApp(companion?.app);
        const link = caseLink(t);
        return (
          <ChatAppContext.Provider value={companion?.app}>
            <CaseBody t={t} me={companion?.display ?? name} look={{ faces: companion?.faces, profile }} />
            {(link || t.t3) && (
              <div {...stylex.props(styles.toolbar)} role="toolbar" aria-label="Case">
                {link && <LinkButton label={`Open in ${app.name}`} icon={app.icon} to={link} small />}
                {t.t3 && <LinkButton label="Open in T3" icon="chat" to={t.t3} small />}
              </div>
            )}
          </ChatAppContext.Provider>
        );
      }}
    </Screen>
  );
}
