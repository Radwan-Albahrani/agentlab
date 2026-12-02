import { useState } from 'react';
import { useRoutingTry } from '../../../api/queries';
import type { ChatAppId, Companion, NoticeKind, Routing, Work } from '../../../api/types';
import { CHAT_APPS } from '../../../lib/companion';
import { NOTICE_KINDS, WORK, projectLabel, reason, whereText, type Choice } from '../../../lib/routing';
import { Card, CardBody } from '../../../ui/Card';
import { Section } from '../../../ui/page';
import { List, Row } from '../../../ui/Row';
import { Text } from '../../../ui/text';
import { PickToken, Sentence, TextToken } from '../../../ui/Token';

type Asker = 'owner' | 'person' | 'access';

const ASKERS: Choice<Asker>[] = [
  { value: 'person', label: 'someone else', about: 'A colleague, or anyone who is not you' },
  { value: 'owner', label: 'you', about: 'You asked for it yourself' },
  { value: 'access', label: 'someone with access', about: 'A person you gave access' },
];

/** An example piece of work built from tokens, and where each kind of notice about it would go right now and why:
 * the hub's dry run, asked again as the example changes. */
export function TryIt({ d, r }: { d: Companion; r: Routing }) {
  const [work, setWork] = useState<Work>('task');
  const [by, setBy] = useState<Asker>('person');
  const [origin, setOrigin] = useState<ChatAppId | ''>(r.home);
  const [words, setWords] = useState('');
  const [project, setProject] = useState('');
  const tried = useRoutingTry(d.name, {
    origin,
    work,
    by: by === 'owner' ? 'owner' : 'person',
    access: by !== 'person',
    project,
    text: words,
    kind: 'approval',
  });
  const origins: Choice<ChatAppId | ''>[] = [
    ...r.apps.map((a) => ({ value: a, label: `in ${CHAT_APPS[a].name}`, about: `It came in on ${CHAT_APPS[a].name}` })),
    { value: '', label: 'from the hub', about: 'You sent it from the hub' },
  ];
  return (
    <Section title="Try it" icon="eye" named sub="Shape an example: where each notice about it would go right now, and why.">
      <Card>
        <CardBody>
          <Sentence>
            <PickToken question="What kind of work" value={work} options={WORK} onChange={setWork} /> from{' '}
            <PickToken question="Who asked" value={by} options={ASKERS} onChange={setBy} />{' '}
            <PickToken question="Where it came in" value={origin} options={origins} onChange={setOrigin} />{' '}
            <TextToken
              question="Words in the request"
              about="What the request says, for rules that look for words."
              value={words}
              shown={words ? `saying “${words}”` : 'saying anything'}
              placeholder="Please pay the invoice"
              onChange={setWords}
            />{' '}
            <TextToken
              question="Project folder"
              about="The folder its chat works in, for rules about a folder."
              value={project}
              shown={projectLabel(project)}
              placeholder="/workspace/app"
              onChange={setProject}
            />
          </Sentence>
          <List>
            {(Object.keys(NOTICE_KINDS) as NoticeKind[]).map((kind) => {
              const w = tried.data?.notices[kind];
              return (
                <Row
                  key={kind}
                  flat
                  title={
                    <>
                      {NOTICE_KINDS[kind].label} go to <Text weight="semibold">{w ? whereText(w) : '…'}</Text>
                    </>
                  }
                  meta={w && tried.data ? reason(w, tried.data.first.notify, r.rules, kind) : undefined}
                />
              );
            })}
          </List>
          {tried.isError && <Text tone="warn">Couldn’t check it right now.</Text>}
        </CardBody>
      </Card>
    </Section>
  );
}
