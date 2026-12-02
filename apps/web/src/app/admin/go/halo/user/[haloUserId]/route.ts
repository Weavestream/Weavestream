import { openFromHalo } from '../../../../../../lib/halo-go';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ haloUserId: string }> }): Promise<Response> {
  return openFromHalo('user', (await params).haloUserId);
}
