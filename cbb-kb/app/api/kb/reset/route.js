import { NextResponse } from "next/server";
import { getSeed, readKB, writeKB, checkPasscode } from "@/lib/kb";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req) {
  try {
    if (!checkPasscode(req)) {
      return NextResponse.json({ error: "Invalid passcode" }, { status: 401 });
    }
    const fresh = getSeed();
    const current = await readKB();
    fresh.rev = (Number(current.rev) || 0) + 1; // stale tabs can't overwrite the reset
    await writeKB(fresh);
    return NextResponse.json(fresh);
  } catch (err) {
    return NextResponse.json(
      { error: "Could not reset knowledge base", detail: String(err) },
      { status: 500 }
    );
  }
}
