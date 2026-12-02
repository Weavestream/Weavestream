import type { SetupGuideStep } from '@weavestream/shared';

/** Step ids of the HaloPSA setup guide. `diagnose()` names these, so keep them stable. */
export const HALOPSA_SETUP_STEP = {
  application: 'application',
  permissions: 'permissions',
  credentials: 'credentials',
  organizations: 'organizations',
  layouts: 'layouts',
  link: 'link',
} as const;

const S = HALOPSA_SETUP_STEP;

/** Plain text: blank-line paragraphs, `- ` bullets and `**bold**` only. */
export const HALOPSA_SETUP_GUIDE: SetupGuideStep[] = [
  {
    id: S.application,
    title: 'Create an API application in HaloPSA',
    body: [
      'In HaloPSA, open **Configuration > Integrations > HaloPSA API** and press **View Applications**, then **New**.',
      'Name it **Weavestream**, set **Authentication Method** to **Client ID and Secret (Services)** and pick a dedicated API agent to log in as.',
      'Copy the **Client ID** and the **Client Secret**. Halo shows the secret once.',
    ].join('\n\n'),
    links: [{ label: 'HaloPSA API reference', href: 'https://usehalo.com/swagger' }],
  },
  {
    id: S.permissions,
    title: 'Give it read-only Customers access',
    body: [
      'On the application\'s **Permissions** tab, allow **read:customers** only. Weavestream only reads from Halo and never asks for an edit permission.',
      'The API agent needs a role that can view customers, sites and users. Without it Halo answers "forbidden" and the sync shows which data is missing.',
    ].join('\n\n'),
  },
  {
    id: S.credentials,
    title: 'Paste the details into Weavestream',
    body: [
      'On the **Credentials & schedule** tab enter the **Base URL** you sign in to Halo at (for example **yourcompany.halopsa.com**; https is added for you, http is refused), the **Tenant** if your Halo is hosted with one, then the **Client ID** and **Client Secret**. Save.',
      'Press **Test connection**, then **Check setup**. Steps that pass turn green.',
    ].join('\n\n'),
  },
  {
    id: S.organizations,
    title: 'Map each Halo client to a company',
    body: [
      'Open **Organizations**. Press **Suggest matches** to see Halo clients whose name or email domains match a Weavestream company. Accept them in bulk, or map the rest one by one.',
      'A Halo client with no company can be created as a new company from Halo, after you confirm. Weavestream never creates companies on its own.',
      'Optionally turn on **Fill company details from Halo** on a mapping: blank phone, address and website fields are filled from Halo, and fields someone edited by hand are never overwritten.',
    ].join('\n\n'),
  },
  {
    id: S.layouts,
    title: 'Map layouts, then sync',
    body: [
      'Open **Map layouts**. Users go into your **People** layout and match on **Email**, the same as Microsoft 365 and Google Workspace, so one person stays one asset. Sites go into a **Sites** layout and match on **Halo site ID**.',
      'Map **Entra object ID** as well: a person whose email matches but whose object id differs is then reported as a conflict instead of being merged.',
      'Enable **User sites** after Sites and Users sync, to link each person to their site.',
      'Press **Dry run** to preview, then **Run sync now**.',
    ].join('\n\n'),
  },
  {
    id: S.link,
    title: 'Optional: open Weavestream from Halo',
    body: [
      'In Halo, add a custom button or URL field on the client screen that opens **https://<your Weavestream address>/admin/go/halo/client/$CLIENTID** (use the client id variable your Halo version offers).',
      'Weavestream opens the mapped company if the signed-in person may see it, and shows "not found" otherwise. A person who is signed out comes back to the same link after signing in.',
    ].join('\n\n'),
  },
];
