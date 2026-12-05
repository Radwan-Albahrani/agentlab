import { useNav } from '../api/queries';
import { buildMenu, CHANNELS } from '../app/menu';
import { Screen } from '../app/Screen';
import { chooseNext } from '../lib/nextHub';
import { LinkList } from '../ui/chrome';
import { Switch } from '../ui/controls';
import { Icon } from '../ui/Icon';
import { EmptyCard, PageHead, Section } from '../ui/page';
import { Setting, Settings } from '../ui/Settings';
import { CompanionAvatar, Count, Pill } from '../ui/status';

/** The Companions section's first page: every companion, under its agent, with what waits on you. */
export function Companions() {
  const query = useNav();
  return (
    <Screen title="Companions" query={query}>
      {(nav) => {
        const agents = nav.agents.filter((a) => a.companions.length > 0);
        return (
          <>
            <PageHead title="Companions" sub="The bots that work for you in your chat apps." />
            {nav.channels && (
              <LinkList
                label="Channels"
                rows={[{ to: CHANNELS, title: 'Channels', icon: <Icon name="chat" size={18} />, tile: true }]}
              />
            )}
            {agents.length === 0 && (
              <EmptyCard title="No companions yet" text="An agent's companion shows here once it is added." />
            )}
            {agents.map((a) => (
              <Section key={a.name} title={`${a.name}'s companions`}>
                <LinkList
                  label={`${a.name}'s companions`}
                  rows={a.companions.map((c) => ({
                    to: `/agents/${a.name}/${c.name}`,
                    title: c.display,
                    icon: <CompanionAvatar profile={a.name} size="sm" />,
                    detail: c.waiting > 0 ? `${c.waiting} need${c.waiting === 1 ? 's' : ''} you` : undefined,
                    end: (
                      <>
                        {!c.live && <Pill tone="bad">Offline</Pill>}
                        {c.waiting > 0 && <Count n={c.waiting} />}
                      </>
                    ),
                  }))}
                />
              </Section>
            ))}
          </>
        );
      }}
    </Screen>
  );
}

/** The System section's first page: the cluster's own pages, as the sidebar lists them. */
export function System() {
  const query = useNav();
  return (
    <Screen title="System" query={query}>
      {(nav) => {
        const pages = buildMenu(nav).system;
        return (
          <>
            <PageHead title="System" sub="The machine the agents run on: services, disks, secrets and settings." />
            <Section title="Try the new hub">
              <Settings>
                <Setting label="Use the new hub" help="A redesigned hub, in this browser only. Turn it off any time." flush="end">
                  <Switch
                    on={false}
                    label="Use the new hub"
                    onToggle={() => {
                      chooseNext(true);
                    }}
                  />
                </Setting>
              </Settings>
            </Section>
            {pages.length === 0 ? (
              <EmptyCard title="Nothing to manage here" text="The cluster's own pages are for its admin." />
            ) : (
              <LinkList
                label="System pages"
                rows={pages.map((p) => ({
                  to: p.to,
                  title: p.label,
                  icon: <Icon name={'icon' in p.mark ? p.mark.icon : 'sliders'} size={18} />,
                  tile: true,
                  detail: p.note,
                  end: p.count ? <Count n={p.count} /> : undefined,
                }))}
              />
            )}
          </>
        );
      }}
    </Screen>
  );
}
