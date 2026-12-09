import { NextResponse } from "next/server";
import { getOnboardingProgress, runAudited } from "@/lib/server/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: Request) {
  const result = await runAudited("get_onboarding_progress", req.headers.get("authorization"), {}, {}, getOnboardingProgress);
  return NextResponse.json(result.json, { status: result.status });
}
