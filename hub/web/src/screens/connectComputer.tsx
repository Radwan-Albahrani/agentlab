import { useState } from 'react';
import {
  installCommand,
  LEVELS,
  LOCAL_SYSTEMS,
  SYSTEM_NAMES,
  TERMINAL_WARNING,
  WAYS as LOCAL_WAYS,
  type LocalLevel as Level,
  type LocalSystem as Os,
} from '@agentlab/core/local-rules';
import {
  choose,
  CopyBlock,
  Disclosure,
  GlyphTile,
  Group,
  PageSheet,
  press,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  Stack,
} from '../ds';
import { copyText } from './act';

// How a person lets their agent use their own computer: an MCP server there, behind a token, reached over whatever
// way they have (a tunnel, their own domain, a private network), then added here as a connector with that token.
// One command does it all (agentlab-local, apps/local); the steps it takes stay below to do by hand.

const SERVERS: Record<Level, Record<Os, string>> = {
  files: {
    mac: 'npx -y @modelcontextprotocol/server-filesystem --confine-roots $HOME/projects',
    windows: String.raw`npx -y @modelcontextprotocol/server-filesystem --confine-roots $HOME\projects`,
    linux: 'npx -y @modelcontextprotocol/server-filesystem --confine-roots $HOME/projects',
  },
  terminal: {
    mac: 'npx -y @wonderwhy-er/desktop-commander@latest --no-onboarding',
    windows: 'npx -y @wonderwhy-er/desktop-commander@latest --no-onboarding',
    linux: 'npx -y @wonderwhy-er/desktop-commander@latest --no-onboarding',
  },
};

const NODE: Record<Os, string> = {
  mac: 'brew install node',
  windows: 'winget install OpenJS.NodeJS.LTS',
  linux: '# Node.js 24 or newer, from nodejs.org/download or your package manager\nnode --version',
};

/** The command that starts the server behind a fresh token and prints the token, for one level and one system. */
export function startCommand(level: Level, os: Os): string {
  const server = SERVERS[level][os];
  if (os === 'windows') {
    return [
      '$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)',
      "$env:SUPERGATEWAY_API_KEY = -join ($b | ForEach-Object { $_.ToString('x2') })",
      '"Token: $env:SUPERGATEWAY_API_KEY"',
      'npx -y supergateway --port 8000 --host 127.0.0.1 --outputTransport streamableHttp --stateful `',
      `  --stdio "${server}"`,
    ].join('\n');
  }
  return [
    'export SUPERGATEWAY_API_KEY=$(openssl rand -hex 32)',
    'echo "Token: $SUPERGATEWAY_API_KEY"',
    'npx -y supergateway --port 8000 --host 127.0.0.1 --outputTransport streamableHttp --stateful \\',
    `  --stdio "${server}"`,
  ].join('\n');
}

interface Way {
  key: string;
  title: string;
  detail: string; // what it costs, and whether the address stays
  steps: string; // what to do before and around the commands
  commands: string | Record<Os, string>;
  address: string; // the connector address it gives
  close: string; // how to take the address down again
}

const TAILSCALE: Way = {
  key: 'tailscale',
  ...LOCAL_WAYS.tailscale,
  steps: 'Install Tailscale from tailscale.com/download and sign in. The first run asks you to allow Funnel in the browser.',
  commands: 'tailscale funnel --bg 8000',
  address: 'https://<computer>.<tailnet>.ts.net/mcp',
  close: 'tailscale funnel reset',
};

export const WAYS: Way[] = [
  TAILSCALE,
  {
    key: 'ngrok',
    ...LOCAL_WAYS.ngrok,
    steps: 'Install ngrok from ngrok.com/download and copy your authtoken from its dashboard. It serves on your free dev domain.',
    commands: 'ngrok config add-authtoken <your authtoken>\nngrok http 8000',
    address: 'https://<your dev domain>/mcp',
    close: 'Ctrl+C in ngrok’s window',
  },
  {
    key: 'cloudflare',
    ...LOCAL_WAYS.cloudflare,
    steps:
      'Install cloudflared. In Cloudflare’s dashboard, create a tunnel and give it a public hostname on your domain that points to http://localhost:8000, then run the command it shows. Quick tunnels (trycloudflare.com) don’t work: they drop streaming and change address every run.',
    commands: 'cloudflared tunnel run --token <the tunnel’s token>',
    address: 'https://<hostname you picked>/mcp',
    close: 'Ctrl+C in its window',
  },
  {
    key: 'proxy',
    title: 'Your own domain or proxy',
    detail: 'Your server · a fixed address',
    steps:
      'Point an HTTPS site at localhost:8000. Pass the Authorization header through and don’t buffer responses (nginx: proxy_buffering off). With Caddy:',
    commands: 'mcp.example.com {\n  reverse_proxy localhost:8000\n}',
    address: 'https://mcp.example.com/mcp',
    close: 'Remove the site',
  },
  {
    key: 'network',
    ...LOCAL_WAYS.network,
    steps:
      'When the agent’s server can reach your computer (the same LAN, a VPN, a tailnet), leave out --host 127.0.0.1 so the server listens on your network, and use your computer’s private address. Plain http works only for private addresses, and isn’t encrypted on the network. A fixed address (a DHCP reservation) keeps it the same.',
    commands: {
      mac: '# your computer’s private address\nipconfig getifaddr en0',
      windows: '# your computer’s private address: its IPv4 Address\nipconfig',
      linux: '# your computer’s private address: the first one\nhostname -I',
    },
    address: 'http://192.168.1.20:8000/mcp',
    close: 'Ctrl+C stops it',
  },
];

function guessOs(): Os {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  if (agent.includes('Windows')) return 'windows';
  if (agent.includes('Linux') && !agent.includes('Android')) return 'linux';
  return 'mac';
}

// The agent's sign-ins page, where agentlab-local's link opens the add form already filled in.
export const hubLink = (agent: string): string =>
  typeof window === 'undefined' ? '' : `${window.location.origin}/agents/${encodeURIComponent(agent)}/accounts`;

/** The sheet: the one command for this computer, the add form it fills in, and the same steps by hand. */
export function ConnectComputer({ agent, onAdd }: { agent: string; onAdd: () => void }) {
  const [open, setOpen] = useState(false);
  const [os, setOs] = useState<Os>(guessOs);
  const copy = (text: string) => void copyText(text, 'Command copied');
  return (
    <>
      <Row
        icon={<GlyphTile icon="terminal" />}
        title="Connect your computer"
        detail="Let the agent use its files"
        chevron
        render={press(() => {
          setOpen(true);
        })}
      />
      <PageSheet open={open} onOpenChange={setOpen} title="Connect your computer">
        <Stack>
          <SegmentedControl
            stretch
            aria-label="Your computer"
            value={os}
            onValueChange={(v) => {
              setOs(v === 'windows' || v === 'linux' ? v : 'mac');
            }}
          >
            {LOCAL_SYSTEMS.map((o) => (
              <SegmentedControlItem key={o} value={o}>
                {SYSTEM_NAMES[o]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          <CopyBlock
            header={os === 'windows' ? 'Run this in PowerShell' : 'Run this in a terminal'}
            footer="It asks what to share and how the agent reaches your computer, then keeps it running in the background. At the end it opens the form below with the address and token filled in."
            text={installCommand(os, hubLink(agent))}
            onCopy={copy}
          />
          <Group>
            <Row
              icon={<GlyphTile icon="plus" />}
              title="Add your computer…"
              variant="action"
              render={press(() => {
                setOpen(false);
                onAdd();
              })}
            />
          </Group>
          <Disclosure summary="Set it up by hand">
            <ByHand
              os={os}
              onAdd={() => {
                setOpen(false);
                onAdd();
              }}
            />
          </Disclosure>
        </Stack>
      </PageSheet>
    </>
  );
}

/** The guide: run a server on your computer, make it reachable, add it here, and how to stop it. */
function ByHand({ os, onAdd }: { os: Os; onAdd: () => void }) {
  const [level, setLevel] = useState<Level>('files');
  const copy = (text: string) => void copyText(text, 'Commands copied');
  const [chosen, setChosen] = useState<Way>(TAILSCALE);
  return (
    <Stack>
      <Group
        header="1 · Run the server on your computer"
        footer="Files only is the safer choice. It prints a token to paste here; closing its window cuts access."
      >
        <Row
          icon={<GlyphTile icon="folder" />}
          title={LEVELS.files.title}
          detail={LEVELS.files.detail}
          render={choose(level === 'files', () => {
            setLevel('files');
          })}
          trailing={level === 'files' ? <GlyphTile icon="check" tone="accent" /> : undefined}
        />
        <Row
          icon={<GlyphTile icon="terminal" />}
          title={LEVELS.terminal.title}
          detail={LEVELS.terminal.detail}
          render={choose(level === 'terminal', () => {
            setLevel('terminal');
          })}
          trailing={level === 'terminal' ? <GlyphTile icon="check" tone="accent" /> : undefined}
        />
      </Group>
      {level === 'terminal' && (
        <Group
          footer={`${TERMINAL_WARNING.more} It sends usage stats unless you set “telemetryEnabled”: false in .claude-server-commander/config.json in your home folder.`}
        >
          <Row icon={<GlyphTile icon="alert" tone="warn" />} title={TERMINAL_WARNING.title} detail={TERMINAL_WARNING.detail} />
        </Group>
      )}
      <CopyBlock header="Node.js 24 or newer, once" text={NODE[os]} onCopy={copy} />
      <CopyBlock
        header={os === 'windows' ? 'Start it, in PowerShell' : 'Start it'}
        footer={
          level === 'files'
            ? 'Change projects to the folder to share; more folders go after it, separated by spaces. Each start makes a new token.'
            : 'Each start makes a new token.'
        }
        text={startCommand(level, os)}
        onCopy={copy}
      />
      <Group
        header="2 · Make it reachable from the agent"
        footer="Any of these works; pick what you have. Each answers on the port the server listens on, 8000."
      >
        {WAYS.map((w) => (
          <Row
            key={w.key}
            title={w.title}
            detail={w.detail}
            render={choose(w === chosen, () => {
              setChosen(w);
            })}
            trailing={w === chosen ? <GlyphTile icon="check" tone="accent" /> : undefined}
          />
        ))}
      </Group>
      <CopyBlock
        header={chosen.title}
        footer={chosen.steps}
        text={typeof chosen.commands === 'string' ? chosen.commands : chosen.commands[os]}
        onCopy={copy}
      />
      <Group header="3 · Add it here" footer={`A short name, the address (${chosen.address}) and the token the server printed.`}>
        <Row icon={<GlyphTile icon="plus" />} title="Add your computer…" variant="action" render={press(onAdd)} />
      </Group>
      <Group header="Stop it">
        <Row icon={<GlyphTile icon="pause" />} title="Stop the server" detail="Ctrl+C in its window" />
        <Row icon={<GlyphTile icon="globe" />} title="Close the address" detail={chosen.close} />
        <Row icon={<GlyphTile icon="trash" />} title="Forget the token here" detail="Disconnect, in its menu" />
      </Group>
    </Stack>
  );
}
