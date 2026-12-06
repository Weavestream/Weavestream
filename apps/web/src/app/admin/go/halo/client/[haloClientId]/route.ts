import { openFromHalo } from '../../../../../../lib/halo-go';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, { params }: { params: Promise<{ haloClientId: string }> }): Promise<Response> {
  return openFromHalo('client', (await params).haloClientId);
}
