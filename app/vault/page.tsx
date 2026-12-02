import Link from "next/link";
import { readVaultItems } from "@db/services/vault";
import { parseVaultSetupSearchParams } from "@shared/vault/schema";
import { requireRequestScope } from "@web/auth/request-scope";
import { buttonVariants } from "@web/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@web/components/ui/card";
import { VaultForm, VaultItems } from "./vault";

export default async function VaultPage({ searchParams }: PageProps<"/vault">) {
  const [query, scope] = await Promise.all([
    searchParams,
    requireRequestScope(),
  ]);
  const items = await readVaultItems(scope);
  const setup = parseVaultSetupSearchParams(query);
  const invalidSetup = query.setup !== undefined && !setup.success;
  const unavailable =
    query.import !== undefined ||
    (setup.success && setup.data.kind === "payment");

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-6 px-4 py-8">
      <header className="flex items-center justify-between gap-4">
        <h1 className="type-heading">Vault</h1>
        <Link className={buttonVariants({ variant: "outline" })} href="/">
          Workspace
        </Link>
      </header>
      <p className="type-supporting-body text-muted-foreground">
        Enter secrets here, not in chat. Saved values are encrypted on the
        server and are not displayed again.
      </p>
      {invalidSetup ? (
        <p className="type-supporting-body text-destructive" role="alert">
          This setup link is invalid. Open the vault from your workspace
          instead.
        </p>
      ) : unavailable ? (
        <p className="type-supporting-body text-destructive" role="alert">
          Card entry and CSV import are not available yet. Do not send card
          details or password exports in chat.
        </p>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Add an item</CardTitle>
            <CardDescription>
              Select a type and enter the details to save.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <VaultForm setup={setup.success ? setup.data : undefined} />
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Saved items</CardTitle>
        </CardHeader>
        <CardContent>
          <VaultItems items={items} />
        </CardContent>
      </Card>
    </main>
  );
}
