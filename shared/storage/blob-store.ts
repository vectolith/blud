import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { z } from "zod";
import { env } from "@shared/environment";

const metadataSchema = z.object({ contentType: z.string() });

/**
 * Blud's own private object store.
 *
 * Replaces the Vercel Blob client with a filesystem-backed store that keeps the
 * same call shapes the app already relies on: put(pathname, body, options),
 * get(pathname, options) and del(pathname). Objects live under BLUD_BLOB_DIR
 * (default: <cwd>/.blud-blobs) and never leave the host that runs Blud.
 */

export interface BlobPutOptions {
  readonly abortSignal?: AbortSignal;
  readonly access?: "private" | "public";
  readonly addRandomSuffix?: boolean;
  readonly allowOverwrite?: boolean;
  readonly cacheControlMaxAge?: number;
  readonly contentType?: string;
  readonly maximumSizeInBytes?: number;
}

export interface BlobGetOptions {
  readonly abortSignal?: AbortSignal;
  readonly access?: "private" | "public";
  readonly ifNoneMatch?: string;
  readonly useCache?: boolean;
}

export interface BlobMetadata {
  readonly contentType: string;
  readonly etag: string;
  readonly size: number;
}

export interface BlobPutResult extends BlobMetadata {
  readonly pathname: string;
  readonly url: string;
}

export type BlobGetResult =
  | { readonly blob: BlobMetadata; readonly statusCode: 304 }
  | {
      readonly blob: BlobMetadata;
      readonly statusCode: 200;
      readonly stream: ReadableStream<Uint8Array>;
    };

const defaultBlobDirectory = ".blud-blobs";

export function blobStoreConfigured(): boolean {
  return true;
}

export function blobStoreRoot(): string {
  return env.BLUD_BLOB_DIR ?? join(process.cwd(), defaultBlobDirectory);
}

function resolveObjectPath(pathname: string): string {
  const cleaned = pathname.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleaned) throw new Error("A blob pathname is required.");
  const root = normalize(blobStoreRoot());
  const target = normalize(join(root, cleaned));
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error("The blob pathname escapes the blob root.");
  }
  return target;
}

function etagFor(bytes: Uint8Array): string {
  return '"' + createHash("sha256").update(bytes).digest("hex") + '"';
}

function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === "string" ? new TextEncoder().encode(body) : body;
}

export async function put(
  pathname: string,
  body: string | Uint8Array,
  options: BlobPutOptions = {}
): Promise<BlobPutResult> {
  const bytes = toBytes(body);
  if (
    options.maximumSizeInBytes !== undefined &&
    bytes.byteLength > options.maximumSizeInBytes
  ) {
    throw new Error("The blob exceeds the configured maximum size.");
  }
  options.abortSignal?.throwIfAborted();

  const suffix = options.addRandomSuffix
    ? "-" + randomBytes(4).toString("hex")
    : "";
  const finalPathname = suffix ? pathname + suffix : pathname;
  const target = resolveObjectPath(finalPathname);

  await mkdir(dirname(target), { recursive: true });
  if (options.allowOverwrite === false) {
    try {
      await open(target, "wx").then((handle) => handle.close());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("The blob already exists and overwrite is disabled.");
      }
      throw error;
    }
  }
  options.abortSignal?.throwIfAborted();
  await writeFile(target, bytes);
  await writeFile(
    target + metadataSuffix,
    JSON.stringify({
      contentType: options.contentType ?? "application/octet-stream",
    })
  );

  return {
    contentType: options.contentType ?? "application/octet-stream",
    etag: etagFor(bytes),
    pathname: finalPathname,
    size: bytes.byteLength,
    url: finalPathname,
  };
}

export async function get(
  pathname: string,
  options: BlobGetOptions = {}
): Promise<BlobGetResult | null> {
  const target = resolveObjectPath(pathname);
  let size: number;
  try {
    const info = await stat(target);
    if (!info.isFile()) return null;
    size = info.size;
  } catch {
    return null;
  }

  options.abortSignal?.throwIfAborted();
  const bytes = await readFile(target);
  const etag = etagFor(bytes);
  if (options.ifNoneMatch && options.ifNoneMatch === etag) {
    return {
      blob: { contentType: await storedContentType(target, pathname), etag, size },
      statusCode: 304,
    };
  }

  return {
    blob: {
      contentType: await storedContentType(target, pathname),
      etag,
      size,
    },
    statusCode: 200,
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    }),
  };
}

export async function del(pathname: string): Promise<void> {
  await rm(resolveObjectPath(pathname), { force: true });
}

const metadataSuffix = ".meta.json";

async function storedContentType(
  target: string,
  pathname: string
): Promise<string> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(target + metadataSuffix, "utf8")
    );
    const parsed = metadataSchema.safeParse(raw);
    if (parsed.success) return parsed.data.contentType;
  } catch {
    // No sidecar metadata: fall back to the extension.
  }
  return contentTypeFor(pathname);
}

const extensionTypes: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp",
};

function contentTypeFor(pathname: string): string {
  const dot = pathname.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return (
    extensionTypes[pathname.slice(dot).toLowerCase()] ??
    "application/octet-stream"
  );
}
