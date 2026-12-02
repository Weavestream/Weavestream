import { redirect } from 'next/navigation';
import {
  MFA_CHALLENGE_REQUIRED_CODE,
  MFA_ENROLLMENT_REQUIRED_CODE,
  integrationResolveResultSchema,
  nextQuery,
  safeNextPath,
} from '@weavestream/shared';
import { serverApiFetch } from './server-api/core';
import { getMe } from './server-api/auth';
import { canAccessAdminShell } from './roles';

const NO_STORE = { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' };

/** One answer for an invalid id, an unknown id and a record the user may not read. */
function notFoundResponse(): Response {
  return new Response('Not found.', { status: 404, headers: NO_STORE });
}

function problemCode(problem: unknown): string | null {
  return problem && typeof problem === 'object' && 'code' in problem && typeof problem.code === 'string' ? problem.code : null;
}

/**
 * "Open in Weavestream" from a Halo screen: asks the API (which checks the
 * signed-in user may read it) for the company or person behind a Halo id
 * and goes there. Signed-out users log in first and come back; a session
 * that still owes its MFA step finishes that. Nothing else goes to /login, so
 * a signed-in user can never bounce between the two.
 */
export async function openFromHalo(kind: 'client' | 'user', externalId: string): Promise<Response> {
  const self = safeNextPath(`/admin/go/halo/${kind}/${externalId}`);
  if (!self) return notFoundResponse();
  const res = await serverApiFetch<unknown>(
    `/integrations/resolve?driver=halopsa&kind=${kind}&externalId=${externalId}`,
  );
  if (res.status === 401) redirect(`/login${nextQuery(self)}`);
  const code = res.status === 403 ? problemCode(res.problem) : null;
  if (code === MFA_CHALLENGE_REQUIRED_CODE) redirect(`/mfa/challenge${nextQuery(self)}`);
  if (code === MFA_ENROLLMENT_REQUIRED_CODE) redirect(`/mfa/setup${nextQuery(self)}`);
  if (res.networkError || res.status === 429 || res.status >= 500) {
    return new Response('Weavestream is busy. Try again in a moment.', { status: 503, headers: NO_STORE });
  }
  const target = res.ok ? integrationResolveResultSchema.safeParse(res.data) : null;
  if (!target?.success) return notFoundResponse();
  const { companyId, companySlug, assetId } = target.data;
  // The admin shell sends a user without it to the home page: such a user
  // (a contractor, a client user, an operator with memberships only) opens
  // the same record in the portal.
  const base = canAccessAdminShell(await getMe()) ? `/admin/companies/${companyId}` : `/portal/${companySlug}`;
  redirect(assetId ? `${base}/assets/${assetId}` : base);
}
