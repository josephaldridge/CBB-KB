import { NextResponse } from "next/server";
import { readKB, writeKB, isValidKB, checkPasscode, checkPin } from "@/lib/kb";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  try {
    if (!checkPin(req)) {
      return NextResponse.json({ error: "PIN required" }, { status: 401 });
    }
    const data = await readKB();
    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      { error: "Could not read knowledge base", detail: String(err) },
      { status: 500 }
    );
  }
}

export async function PUT(req) {
  try {
    if (!checkPasscode(req)) {
      return NextResponse.json({ error: "Invalid passcode" }, { status: 401 });
    }
    const body = await req.json();
    if (!isValidKB(body)) {
      return NextResponse.json({ error: "Invalid data shape" }, { status: 400 });
    }
    // Every save carries the revision it was loaded from. If someone saved in the
    // meantime, refuse instead of silently overwriting their work with a stale copy.
    const current = await readKB();
    const rev = Number(current.rev) || 0;
    if ((Number(body.rev) || 0) !== rev) {
      return NextResponse.json({ error: "Stale copy", latest: current }, { status: 409 });
    }
    body.rev = rev + 1;
    await writeKB(body);
    return NextResponse.json({ rev: body.rev });
  } catch (err) {
    return NextResponse.json(
      { error: "Could not save knowledge base", detail: String(err) },
      { status: 500 }
    );
  }
}
