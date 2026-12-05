import { useAgents } from '../api/queries';
import type { Agents as Data } from '../api/types';
import { AgentCard } from '../app/AgentCard';
import { HOST_AGENT_ABOUT, HOST_GROUP } from '../app/menu';
import { Screen } from '../app/Screen';
import { useCanSee } from '../app/useCanSee';
import { LinkButton } from '../ui/Button';
import { gbFromMB, pct } from '../lib/format';
import { Grid2 } from '../ui/layout';
import { Appear } from '../ui/motion';
import { EmptyCard, PageHead, Section } from '../ui/page';
import { Ring } from '../ui/Ring';

export function Agents() {
  const query = useAgents();
  return (
    <Screen title="Agents" query={query}>
      {(d) => <AgentsView d={d} />}
    </Screen>
  );
}

function AgentsView({ d }: { d: Data }) {
  const host = d.agents.filter((a) => a.host);
  const people = d.agents.filter((a) => !a.host);
  return (
    <>
      <PageHead icon="agents" title="Agents" sub="Sign-ins, connectors and the ways into every agent." />
      {host.length > 0 && (
        <Section title={HOST_GROUP} icon="server" sub={`${HOST_AGENT_ABOUT} Only admins see it.`}>
          {host.map((a) => (
            <AgentCard key={a.name} a={a} />
          ))}
        </Section>
      )}
      {host.length > 0 ? (
        <Section title="Container agents" icon="container" sub="One container per person.">
          <People d={d} people={people} />
        </Section>
      ) : (
        <People d={d} people={people} />
      )}
    </>
  );
}

function People({ d, people }: { d: Data; people: Data['agents'] }) {
  const canSee = useCanSee();
  if (!people.length)
    return (
      <EmptyCard
        title="No container agents yet"
        text="Each person gets an agent of their own, in its own container."
        icon="container"
        action={canSee('/manage') && <LinkButton label="Add an agent" icon="plus" small to="/manage" />}
      />
    );
  return (
    <>
      {d.memory && (
        <Ring
          label="Shared agent memory"
          pct={pct(d.memory.usedMB, d.memory.poolMB)}
          value={`${gbFromMB(d.memory.usedMB)} GB`}
          sub={`of ${gbFromMB(d.memory.poolMB, 0)} GB for every agent together`}
        />
      )}
      <Grid2>
        {people.map((a, i) => (
          <Appear key={a.name} i={i}>
            <AgentCard a={a} />
          </Appear>
        ))}
      </Grid2>
    </>
  );
}
