import Link from "next/link";
import { listChats } from "@db/services/chats";
import { requireRequestScope } from "@web/auth/request-scope";
import { buttonVariants } from "@web/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@web/components/ui/card";
import { Logo } from "@web/components/ui/logo";
import { SignOutButton } from "./sign-out-button";

export default async function WorkspacePage() {
  const chats = await listChats(await requireRequestScope());

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-8 px-4 py-8">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 type-label">
          <Logo />
          BLUD
        </div>
        <SignOutButton />
      </header>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="type-heading">Your workspace</h1>
          <p className="type-supporting-body text-muted-foreground">
            Continue a conversation or start a new one.
          </p>
        </div>
        <div className="flex gap-2">
          <Link
            className={buttonVariants({ variant: "outline" })}
            href="/vault"
          >
            Vault
          </Link>
          <Link className={buttonVariants()} href="/chat">
            New conversation
          </Link>
        </div>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Conversations</CardTitle>
        </CardHeader>
        <CardContent>
          {chats.length === 0 ? (
            <p className="type-supporting-body text-muted-foreground">
              No conversations yet.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {chats.map((chat) => (
                <li key={chat.sessionId}>
                  <Link
                    className="block rounded-lg px-2 py-3 type-label hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                    href={`/chat?session=${encodeURIComponent(chat.sessionId)}`}
                  >
                    {chat.title}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
