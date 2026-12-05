import { lazy, Suspense, type ComponentType } from 'react';
import { Route, Routes } from 'react-router';
import { AgentLayout } from './app/AgentLayout';
import { Shell } from './app/Shell';
import { NotFound } from './app/Screen';
import { Loading } from './ui/page';

/** The page `name` exports, loaded the first time it is opened; the page skeleton meanwhile (inside its layout). */
function page<K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) {
  const Page = lazy<ComponentType>(() => load().then((m) => ({ default: m[name] })));
  return function Lazy() {
    return (
      <Suspense fallback={<Loading />}>
        <Page />
      </Suspense>
    );
  };
}

const Overview = page(() => import('./screens/Overview'), 'Overview');
const Status = page(() => import('./screens/Status'), 'Status');
const Activity = page(() => import('./screens/Activity'), 'Activity');
const Agents = page(() => import('./screens/Agents'), 'Agents');
const Agent = page(() => import('./screens/Agent'), 'Agent');
const Accounts = page(() => import('./screens/accounts'), 'Accounts');
const Onboarding = page(() => import('./screens/accounts/Onboarding'), 'Onboarding');
const Docket = page(() => import('./screens/docket'), 'Docket');
const Companion = page(() => import('./screens/companion'), 'Companion');
const Companions = page(() => import('./screens/Sections'), 'Companions');
const Channels = page(() => import('./screens/channels'), 'Channels');
const ChannelPage = page(() => import('./screens/channels'), 'ChannelPage');
const System = page(() => import('./screens/Sections'), 'System');
const Manage = page(() => import('./screens/manage'), 'Manage');
const Services = page(() => import('./screens/Services'), 'Services');
const Configs = page(() => import('./screens/Configs'), 'Configs');
const ConfigEdit = page(() => import('./screens/Configs'), 'ConfigEdit');
const Storage = page(() => import('./screens/Storage'), 'Storage');
const Cleanup = page(() => import('./screens/Cleanup'), 'Cleanup');
const Jobs = page(() => import('./screens/Jobs'), 'Jobs');
const Secrets = page(() => import('./screens/secrets'), 'Secrets');
const Notifications = page(() => import('./screens/Notifications'), 'Notifications');
const Display = page(() => import('./screens/Display'), 'Display');

export function App() {
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Overview />} />
        <Route path="/status" element={<Status />} />
        <Route path="/activity" element={<Activity />} />
        <Route path="/agents" element={<Agents />} />
        <Route element={<AgentLayout />}>
          <Route path="/agents/:name" element={<Agent />} />
          <Route path="/agents/:name/accounts" element={<Accounts />} />
          <Route path="/agents/:name/onboarding" element={<Onboarding />} />
          <Route path="/agents/:profile/:name" element={<Companion />} />
          <Route path="/agents/:profile/:name/*" element={<Companion />} />
        </Route>
        <Route path="/docket/*" element={<Docket />} />
        <Route path="/companions" element={<Companions />} />
        <Route path="/channels" element={<Channels />} />
        <Route path="/channels/:id" element={<ChannelPage />} />
        <Route path="/system" element={<System />} />
        <Route path="/manage" element={<Manage />} />
        <Route path="/services" element={<Services />} />
        <Route path="/config" element={<Configs />} />
        <Route path="/config/*" element={<ConfigEdit />} />
        <Route path="/storage" element={<Storage />} />
        <Route path="/cleanup" element={<Cleanup />} />
        <Route path="/jobs" element={<Jobs />} />
        <Route path="/secrets" element={<Secrets />} />
        <Route path="/notifications" element={<Notifications />} />
        <Route path="/display" element={<Display />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Shell>
  );
}
