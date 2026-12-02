import { createHash } from "node:crypto";
import { z } from "zod";
import { getAuthSession } from "@db/services/auth/session";
import { readReadyBrowserImageArtifact } from "@db/services/browser-images";
import { accessScopeForUser } from "@shared/identity/access-scope";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: RouteContext<"/artifacts/[artifactId]">
) {
  const session = await getAuthSession(request.headers);
  const parsedId = z.uuid().safeParse((await context.params).artifactId);
  if (!session || !parsedId.success) return notFound();

  const scope = accessScopeForUser(`better-auth:${session.user.id}`);
  const opened = await openArtifact(scope, parsedId.data);
  if (!opened) return notFound();

  const headers = privateImageHeaders();
  const etag = `"${opened.contentHash}"`;
  headers.set("etag", etag);
  if (matchesEtag(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { headers, status: 304 });
  }

  headers.set("content-length", String(opened.byteSize));
  headers.set("content-type", opened.mediaType);
  headers.set("content-disposition", contentDisposition(opened.filename));
  return new Response(new Uint8Array(opened.content), { headers, status: 200 });
}

async function openArtifact(
  scope: ReturnType<typeof accessScopeForUser>,
  artifactId: string
) {
  const artifact = await readReadyBrowserImageArtifact(scope, artifactId);
  const byteSize = artifact?.byteSize;
  const filename = artifact?.filename;
  const mediaType = artifact?.mediaType;
  if (
    !artifact ||
    !byteSize ||
    !filename ||
    !mediaType ||
    !artifact.contentHash
  )
    return undefined;
  if (!artifact.content) {
    throw new Error("Browser image content has not been migrated.");
  }
  if (
    artifact.content.byteLength !== byteSize ||
    createHash("sha256").update(artifact.content).digest("hex") !==
      artifact.contentHash
  )
    throw new Error("Browser image content failed integrity verification.");
  return {
    ...artifact,
    byteSize,
    filename,
    mediaType,
    content: artifact.content,
    contentHash: artifact.contentHash,
  };
}

function matchesEtag(value: string | null, etag: string) {
  return (
    value?.split(",").some((part) => {
      const candidate = part.trim();
      return candidate === "*" || candidate.replace(/^W\//u, "") === etag;
    }) ?? false
  );
}

function notFound() {
  return new Response("Not found", {
    headers: privateImageHeaders(),
    status: 404,
  });
}

function privateImageHeaders() {
  return new Headers({
    "cache-control": "private, max-age=3600",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
}

function contentDisposition(filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]/gu, "_").replace(/["\\]/gu, "_");
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
