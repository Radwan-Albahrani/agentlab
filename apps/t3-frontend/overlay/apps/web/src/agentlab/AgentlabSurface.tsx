import { scopeThreadRef } from '@t3tools/client-runtime/environment';
import { EnvironmentId, ThreadId } from '@t3tools/contracts';
import { useNavigate } from '@tanstack/react-router';
import { PlugZapIcon } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { Button } from '~/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty';
import { SidebarInset } from '~/components/ui/sidebar';
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from '~/components/WorkspaceBreadcrumb';
import { WorkspacePageHeader } from '~/components/WorkspacePageHeader';
import { isElectron } from '~/env';
import { useRenderedAppearance } from '~/hooks/useTheme';
import { workspaceAreaProps } from '~/lib/workspaceFocus';
import { useEnvironments, usePrimaryEnvironmentId } from '~/state/environments';
import { buildThreadRouteParams } from '~/threadRoutes';

import {
  PLACES,
  embedUrl,
  frameWaitMs,
  goMessage,
  hubPathFromRoute,
  parseHubMessage,
  pickEnvironment,
  placeOfPath,
  routeFromHubPath,
  themeMessage,
  type ParentMessage,
} from './bridge.logic';
import { setHubSignal, useAgentlabState } from './runtime';

function Unreachable({ children, retry }: { children: string; retry: (() => void) | null }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-background p-6">
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PlugZapIcon />
          </EmptyMedia>
          <EmptyTitle>Agentlab hub not reachable</EmptyTitle>
          <EmptyDescription>{children}</EmptyDescription>
        </EmptyHeader>
        {retry ? (
          <Button variant="outline" size="sm" onClick={retry}>
            Try again
          </Button>
        ) : null}
      </Empty>
    </div>
  );
}

/** The hub's own page, in a frame that fills the content area, kept in step with T3's route, theme and threads. */
export function AgentlabSurface({ splat, q }: { splat: string | undefined; q: string | undefined }) {
  const state = useAgentlabState();
  const hub = state.config?.hub;
  // read when a wait starts: a hub the polls reach gets longer to show its page
  const hubAnswers = useRef(state.reachable);
  hubAnswers.current = state.reachable;
  const appearance = useRenderedAppearance();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const frame = useRef<HTMLIFrameElement>(null);
  const hubPath = hubPathFromRoute(splat, q);
  // the path the frame shows: a route change that is not the frame's own is sent to it
  const shown = useRef(hubPath);
  const firstPath = useRef(hubPath);
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // the hub's name for the page it showed when it said it: a name never outlives its page
  const [title, setTitle] = useState<{ path: string; text: string } | null>(null);

  const send = (message: ParentMessage) => {
    if (hub) frame.current?.contentWindow?.postMessage(message, hub);
  };

  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (!hub || event.source !== frame.current?.contentWindow) return;
    const message = parseHubMessage(event.data, event.origin, hub);
    if (message === null) return;
    switch (message.type) {
      case 'ready':
        setReady(true);
        setSlow(false);
        setHubSignal({ reachable: true });
        send(themeMessage(appearance));
        if (shown.current !== hubPath) {
          shown.current = hubPath;
          send(goMessage(hubPath));
        }
        break;
      case 'navigate': {
        shown.current = message.path;
        if (message.path === hubPath) break;
        const next = routeFromHubPath(message.path);
        void navigate({
          to: '/agentlab/$',
          params: { _splat: next.splat },
          search: next.q === undefined ? {} : { q: next.q },
        });
        break;
      }
      case 'open-thread': {
        const environmentId = pickEnvironment(environments, message, primaryEnvironmentId);
        if (environmentId === null) break;
        const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(message.threadId));
        void navigate({ to: '/$environmentId/$threadId', params: buildThreadRouteParams(ref) });
        break;
      }
      case 'title':
        setTitle({ path: shown.current, text: message.title });
        break;
      case 'badge':
        setHubSignal({ needs: message.count, reachable: true });
        break;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window message listener for the hub's frame
  useEffect(() => {
    const listener = (event: MessageEvent) => onMessage(event);
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, []);

  // the route moved without the frame (sidebar, palette, Back, Forward): the frame follows
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the frame where the route went
  useEffect(() => {
    if (!ready || shown.current === hubPath) return;
    shown.current = hubPath;
    send(goMessage(hubPath));
  }, [hubPath, ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows T3's theme into the frame
  useEffect(() => {
    if (ready) send(themeMessage(appearance));
  }, [appearance, ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the frame's first word
  useEffect(() => {
    if (!hub) return;
    setReady(false);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), frameWaitMs(hubAnswers.current));
    return () => clearTimeout(timer);
  }, [hub, attempt]);

  const place = PLACES.find((p) => p.key === placeOfPath(hubPath));
  const heading = (title?.path === hubPath ? title.text : undefined) ?? place?.label ?? 'Agentlab';
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the window title follows the page
  useEffect(() => {
    const before = document.title;
    document.title = `${heading} · Agentlab`;
    return () => {
      document.title = before;
    };
  }, [heading]);

  const missing = state.config === null;
  return (
    <SidebarInset {...workspaceAreaProps('agentlab', 1)} className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel="Agentlab breadcrumb" className="flex-1">
            <WorkspaceBreadcrumbItem>
              <WorkspaceBreadcrumbText>Agentlab</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator>
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{heading}</h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="relative flex min-h-0 flex-1">
          {hub ? (
            <iframe
              key={attempt}
              ref={frame}
              title="Agentlab"
              src={embedUrl(hub, firstPath.current)}
              className="size-full border-0 bg-background"
              allow="clipboard-read; clipboard-write"
            />
          ) : null}
          {missing ? (
            <Unreachable retry={null}>
              This T3 frontend was not given an Agentlab hub (/agentlab.json is missing).
            </Unreachable>
          ) : state.config === undefined ? (
            <div
              className="absolute inset-0 z-10 flex items-center justify-center bg-background text-sm text-muted-foreground"
              role="status"
            >
              Connecting to Agentlab…
            </div>
          ) : slow && !ready ? (
            <Unreachable
              retry={() => {
                firstPath.current = hubPath;
                shown.current = hubPath;
                setAttempt((n) => n + 1);
              }}
            >
              The hub did not answer. Check that it is running and that this device can reach it.
            </Unreachable>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
