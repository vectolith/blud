import { NextResponse, type NextRequest } from "next/server";
import { getAuthSession } from "@db/services/auth/session";

export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const legacyEveRoutes = new Map([
    ["/sendblue/webhook", "/eve/v1/sendblue/webhook"],
    ["/internal/scheduled-run/report", "/eve/v1/scheduled-run/report"],
    ["/internal/scheduled-run/respond", "/eve/v1/scheduled-run/respond"],
  ]);
  const legacyRoute = legacyEveRoutes.get(pathname);
  if (legacyRoute) {
    const url = request.nextUrl.clone();
    url.pathname = legacyRoute;
    return NextResponse.rewrite(url);
  }
  if (
    pathname === "/sign-in" ||
    // The contact route verifies its signed URL; Linq downloads without cookies.
    pathname === "/contacts/blud.vcf" ||
    pathname.startsWith("/api/auth/") ||
    pathname === "/api/health" ||
    // tRPC performs its own session and same-origin checks; avoid redirecting
    // a sensitive POST body to the sign-in page when a session expires.
    pathname === "/api/trpc" ||
    pathname.startsWith("/api/trpc/") ||
    // This route performs its own fail-closed service-key authentication.
    pathname === "/api/internal/browser-worker" ||
    // Slack authenticates requests with its signing secret.
    pathname === "/api/slack/events" ||
    pathname === "/eve/v1/health" ||
    pathname === "/eve/v1/sendblue/webhook" ||
    pathname === "/eve/v1/scheduled-run/report" ||
    pathname === "/eve/v1/scheduled-run/respond" ||
    pathname === "/eve/v1/dev/schedules/dynamic"
  ) {
    return NextResponse.next();
  }

  if (await getAuthSession(request.headers)) return NextResponse.next();

  const signInUrl = new URL("/sign-in", request.url);
  signInUrl.searchParams.set(
    "callbackUrl",
    `${request.nextUrl.pathname}${request.nextUrl.search}`
  );
  return NextResponse.redirect(signInUrl);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|fonts|favicon.ico|icon\\.svg$|apple-icon\\.png$|opengraph-image\\.png$).*)",
  ],
};
