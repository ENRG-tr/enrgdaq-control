import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { checkAuthSession } from '@/lib/auth';
import { getServiceStatuses } from '@/lib/services';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const session = await checkAuthSession(await headers());
  if (!session.isAdmin) {
    return NextResponse.json(
      { error: 'Forbidden: Admin access required' },
      { status: 403 },
    );
  }
  try {
    return NextResponse.json(await getServiceStatuses());
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Failed to list services';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
