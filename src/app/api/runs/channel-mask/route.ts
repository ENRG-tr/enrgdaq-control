import { NextResponse } from 'next/server';
import { RunController } from '@/lib/runs';

// GET channel selection info for a run type (not under /api/run-types, which is admin-only)
export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const runTypeId = parseInt(searchParams.get('runTypeId') || '');
    if (isNaN(runTypeId)) {
      return NextResponse.json(
        { error: 'Missing or invalid runTypeId' },
        { status: 400 },
      );
    }
    return NextResponse.json(await RunController.getChannelMaskInfo(runTypeId));
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
