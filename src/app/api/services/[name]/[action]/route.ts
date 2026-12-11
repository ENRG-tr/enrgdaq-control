import { NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { checkAuthSession } from '@/lib/auth';
import {
  findManagedService,
  isServiceAction,
  runServiceAction,
} from '@/lib/services';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ name: string; action: string }> },
) {
  const session = await checkAuthSession(await headers());
  if (!session.isAdmin) {
    return NextResponse.json(
      { error: 'Forbidden: Admin access required' },
      { status: 403 },
    );
  }

  const { name, action } = await params;
  if (!(await findManagedService(name))) {
    return NextResponse.json({ error: 'Unknown service' }, { status: 404 });
  }
  if (!isServiceAction(action)) {
    return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
  }

  try {
    const status = await runServiceAction(name, action);
    console.log(
      `[services] ${session.userInfo?.email ?? 'unknown'} ran ${action} on ${name}`,
    );
    return NextResponse.json(status);
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : 'Service action failed';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
