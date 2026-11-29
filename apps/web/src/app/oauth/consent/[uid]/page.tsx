import { notFound, redirect } from 'next/navigation';
import { AuthShell } from '../../../../components/shell/auth-shell';
import { getMe } from '../../../../lib/server-api/auth';
import { CONSENT_UID } from '@weavestream/shared';
import { ConsentClient } from './consent-client';

/**
 * Consent for a remote MCP connection (an AI app). The OAuth
 * authorization server sends the browser here. It needs a normal Weavestream
 * session; without one, the user signs in (with MFA) and comes back.
 */
export default async function ConsentPage({ params }: { params: Promise<{ uid: string }> }) {
  const { uid } = await params;
  if (!CONSENT_UID.test(uid)) notFound();
  const here = `/oauth/consent/${uid}`;
  // `here` also rides through a pending MFA step, so the connection is not lost.
  const me = await getMe(here);
  if (!me) redirect(`/login?next=${encodeURIComponent(here)}`);
  return (
    <AuthShell title="Connect an AI app">
      <ConsentClient uid={uid} />
    </AuthShell>
  );
}
