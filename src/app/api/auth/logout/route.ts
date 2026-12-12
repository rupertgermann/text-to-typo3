import { type NextRequest, NextResponse } from "next/server";
import { revokeSessionTokens } from "@/lib/auth";
import { getSession } from "@/lib/session";
import { withApiRoute } from "@/lib/api-route";
import { isTokenAuthMode } from "@/lib/env";

export const GET = withApiRoute(async (request: NextRequest) => {
  const appOrigin = new URL(request.url).origin;

  if (isTokenAuthMode()) {
    return NextResponse.redirect(new URL("/", appOrigin));
  }

  const session = await getSession();

  try {
    if (session.sessionId) await revokeSessionTokens(session.sessionId);
  } finally {
    session.destroy();
  }

  return NextResponse.redirect(new URL("/api/auth/login", appOrigin));
});
