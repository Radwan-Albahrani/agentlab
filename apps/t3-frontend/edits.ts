// What the overlay changes in T3's own files. Each edit hangs on one piece of T3's code that must be there exactly once,
// so a T3 release that changes the lines around it doesn't break the build; one that changes the piece itself fails it.
export interface Edit {
  file: string; // under apps/web
  imports?: string; // a line put on top of the file
  puts?: readonly { at: string; before?: string; after?: string }[]; // text put right before or after `at`
}

export const EDITS: readonly Edit[] = [
  {
    file: 'src/components/sidebar/SidebarChrome.tsx',
    imports: 'import { AgentlabSidebarGroup } from "../../agentlab/AgentlabSidebarGroup";',
    puts: [{ at: '<div className={cn(isElectron && "drag-region")}>', before: '<AgentlabSidebarGroup />\n      ' }],
  },
  {
    file: 'src/components/sidebar/mainAppLocation.ts',
    puts: [{ at: 'pathname.startsWith("/projects/") ||', after: ' /^\\/agentlab(\\/|$)/.test(pathname) ||' }],
  },
  {
    file: 'src/components/CommandPalette.tsx',
    imports: 'import { agentlabPaletteActions } from "../agentlab/paletteActions";',
    puts: [
      {
        at: 'actionItems.push({\n    kind: "action",\n    value: "action:usage",',
        before: 'actionItems.push(...agentlabPaletteActions(navigate, ITEM_ICON_CLASS));\n\n  ',
      },
    ],
  },
  {
    file: 'src/components/chat/ThreadDetailsPanel.tsx',
    imports: 'import { AgentlabThreadChip } from "../../agentlab/AgentlabThreadChip";',
    puts: [
      {
        at: '{/* Shown only when no section above has content,',
        before: '{props.isServerThread ? <AgentlabThreadChip threadId={props.threadId} /> : null}\n\n              ',
      },
    ],
  },
  {
    file: 'vite.config.ts',
    imports: 'import { agentlabStartupGroup } from "./vite/agentlabStartup";',
    puts: [
      { at: 'export default defineConfig(', before: 'const agentlabStartup = agentlabStartupGroup();\n\n' },
      { at: '      desktopFrontendPlugin(),', after: '\n      agentlabStartup.plugin,' },
      {
        at: 'input: ["index.html", "epub-preview.html"],\n        output: {',
        after: '\n          codeSplitting: { groups: [agentlabStartup.group] },',
      },
    ],
  },
  {
    // T3's own permission locks the tunnel under "publish" (render.t3Policy names the organization): our words for why
    file: 'src/components/settings/SavedEnvironmentRows.tsx',
    puts: [
      {
        at: 'const tunnelNeedsConfigure = ',
        before:
          'const agentlabRemoteOff = useManagedPolicy(environmentId)?.organization === "agentlab (remote access off)";\n  ',
      },
      {
        at: '(tunnelNeedsConfigure\n                    ? ',
        after: 'agentlabRemoteOff ? "Managed by agentlab: remote access is off." : ',
      },
      {
        at: '(publishNeedsConfigure ? ',
        after: 'agentlabRemoteOff ? "Set this up on the hub\'s Notifications page." : ',
      },
    ],
  },
  {
    file: 'src/routes/_chat.tsx',
    imports: 'import { AgentlabHost } from "../agentlab/AgentlabSurface";',
    puts: [{ at: '<GlobalVoiceInputIndicator ', before: '<AgentlabHost />\n      ' }],
  },
];

/** The file's text with the edit made; throws, naming the piece, when it isn't there exactly once. */
export function edited(text: string, { file, imports, puts = [] }: Edit): string {
  let out = text;
  for (const { at, before = '', after = '' } of puts) {
    const found = out.split(at).length - 1;
    if (found !== 1) throw new Error(`${file}: T3 has this ${found} times, not once: ${at}`);
    out = out.replace(at, () => `${before}${at}${after}`);
  }
  return imports ? `${imports}\n${out}` : out;
}
