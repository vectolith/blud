import { notFound } from "next/navigation";
import { z } from "zod";
import { Chat } from "./chat";

export default async function ChatPage({ searchParams }: PageProps<"/chat">) {
  const params = await searchParams;
  const sessionId = z
    .string()
    .min(1)
    .max(512)
    .optional()
    .safeParse(params.session);
  if (!sessionId.success) notFound();
  return <Chat key={sessionId.data ?? "new"} sessionId={sessionId.data} />;
}
