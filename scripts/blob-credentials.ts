export function assertBlobStoreCredentials(credentials: {
  readonly storeId: string;
  readonly token: string;
}) {
  const token = /^vercel_blob_rw_([^_]+)_(.+)$/u.exec(credentials.token);
  const storeId = credentials.storeId.replace(/^store_/u, "");
  if (!storeId || !token?.[1] || token[1] !== storeId) {
    throw new Error("Blob migration token does not match the specified store.");
  }
}
