import { serverApiFetch } from '../../../lib/server-api/core';
import { AuthShell } from '../../../components/shell/auth-shell';
import SetupForm from './setup-form';

type InviteLookup =
  | { valid: false }
  | { valid: true; email: string; name: string; expiresAt: string };

// Goes through `serverApiFetch`, like every other server-rendered page, so
// the API sees the visitor's address (the single sanitized X-Forwarded-For
// entry `proxy.ts` resolved) and the per-IP rate limit counts each visitor
// on their own. A bare fetch carried no address, so every visitor shared the
// web container's bucket.
async function lookup(token: string): Promise<InviteLookup | null> {
  const res = await serverApiFetch<InviteLookup>(
    `/auth/invite/${encodeURIComponent(token)}`,
  );
  if (res.networkError) return null;
  if (!res.ok || !res.data) return { valid: false };
  return res.data;
}

export default async function SetupPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const result = await lookup(token);

  if (!result || result.valid === false) {
    return (
      <AuthShell
        title="Setup link expired"
        subtitle="This invite is no longer valid. Ask your administrator to send a new one."
      >
        <div style={{ textAlign: 'center' }}>
          <a
            href="/login"
            style={{
              fontSize: 13,
              color: 'var(--accent)',
              fontFamily: 'var(--font-mono)',
            }}
          >
            back to sign in →
          </a>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Welcome to Weavestream"
      subtitle={
        <>
          Set a password for <strong style={{ color: 'var(--text)' }}>{result.email}</strong>.
          You'll enable two-factor auth on the next step.
        </>
      }
    >
      <SetupForm token={token} name={result.name} />
    </AuthShell>
  );
}
