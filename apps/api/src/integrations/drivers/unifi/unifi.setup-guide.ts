import type { SetupGuideStep } from '@weavestream/shared';

/** Step ids of the UniFi setup guide. `diagnose()` names these, so keep them stable. */
export const UNIFI_SETUP_STEP = {
  apiKey: 'api-key',
  credentials: 'credentials',
  hosts: 'hosts',
  fields: 'fields',
  sync: 'sync',
} as const;

export const UNIFI_DEFAULT_BASE_URL = 'https://api.ui.com';

const S = UNIFI_SETUP_STEP;

/** Plain text: blank-line paragraphs, `- ` bullets and `**bold**` only. */
export const UNIFI_SETUP_GUIDE: SetupGuideStep[] = [
  {
    id: S.apiKey,
    title: 'Create a Site Manager API key in UniFi',
    body: [
      'Sign in to UniFi Site Manager at **unifi.ui.com** with the UI account that is **Owner** or **Super Admin** of your consoles. Open **Settings > API Keys** and press **Create New API Key**.',
      'The key belongs to the account that created it, and sees what that account sees. Site Manager lists devices only for consoles where that account is Owner or Super Admin.',
      'Site Manager API keys are read-only. Weavestream only reads from UniFi.',
      'Copy the key. UniFi shows it only once. If you lose it, create a new key.',
    ].join('\n\n'),
    links: [
      { label: 'UniFi Site Manager API keys', href: 'https://unifi.ui.com/settings/api-keys' },
      { label: 'Site Manager API getting started', href: 'https://developer.ui.com/site-manager/v1.0.0/gettingstarted' },
    ],
  },
  {
    id: S.credentials,
    title: 'Paste the key into Weavestream',
    body: [
      'On this integration\'s **Credentials & schedule** tab, paste the key into **API Key** and save. Leave **API Base URL** at its default.',
      'Press **Test connection**, then **Check setup**. Steps that pass turn green.',
    ].join('\n\n'),
    copyValues: [{ label: 'API Base URL (default)', value: UNIFI_DEFAULT_BASE_URL }],
  },
  {
    id: S.hosts,
    title: 'Map each UniFi site to a company',
    body: [
      'Open **Organizations**. Each UniFi site that the key can see is listed, named after its console and the site. Map each site to its Weavestream company, so a console that serves several customers can be split between them.',
      'Devices and clients are read for the mapped site only. Clients are read through the console itself, so:',
      '- The console must be online when the sync runs.\n- UniFi can refuse client reads when the key\'s account is not the owner of the console.\n- A site that cannot be matched to its console fails the run instead of syncing nothing.',
      '**Moving from a whole-console mapping:** a console and its sites cannot be mapped together. Remove the whole-console mapping first, then map the sites. Devices are created again under the new site mapping, so archive the assets of the old mapping once the first site sync has finished.',
    ].join('\n\n'),
    links: [
      { label: 'Site Manager API: List Devices', href: 'https://developer.ui.com/site-manager/v1.0.0/listdevices' },
      { label: 'UniFi Network API: Connector', href: 'https://developer.ui.com/network/v10.6.106/connectorget' },
    ],
  },
  {
    id: S.fields,
    title: 'Map device and client fields',
    body: [
      'Open **Devices fields**. Pick the asset layout, the match key (**mac** is suggested), and which UniFi fields fill which layout fields.',
      '**Devices** maps every UniFi device. Four kind resources map one kind each: **Switches**, **Access points**, **Gateways**, and **Other devices** (devices the kind rules do not recognise). Each can use its own asset layout, so switches, access points and gateways can go to different asset types.',
      '**Map Devices or the kind resources, never both.** Mapping Devices together with a kind resource writes the same device twice, so map one or the other. Weavestream now refuses to turn both on.',
      '**Moving from Devices to the kind resources:** turn Devices off, then turn the kind resources on and sync. A kind resource takes over the assets Devices already created when the MAC address matches and the asset layout is the same, instead of creating copies. If you point a kind resource at a different layout, it creates new assets. A MAC that matches more than one asset is skipped, not guessed.',
      'Open **Clients fields** and do the same for connected clients. The match key **name** is suggested, because UniFi\'s client list does not include the MAC address.',
      '**Clients are off by default and optional.** New UniFi integrations do not read them, and setup never needs them. To read clients, tick the enable box on **Clients fields**. On the organization mapping you can then skip guest-network clients, keep only wired or only wireless clients, or keep only named clients. Filters by fixed-IP address or by minimum time connected are not offered, because UniFi\'s client list does not report them reliably.',
      'The **UniFi** section on each asset is read-only text: state, firmware, ports and radios. For large sites the sync is slow: UniFi limits requests to 100 a minute per console and each device takes two requests, so a site with several hundred devices can take several minutes per run (up to about 20 minutes at 600 devices). Above 600 devices per site, details are skipped for the rest, which show **Details not loaded this run**.',
    ].join('\n\n'),
  },
  {
    id: S.sync,
    title: 'Dry run, then sync',
    body: [
      'New integrations start paused. On **Credentials & schedule**, set **Status** to active and press **Save changes**.',
      'Press **Dry run** and review the result in **Run history**. Then press **Run sync now**.',
    ].join('\n\n'),
  },
];
