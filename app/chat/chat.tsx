"use client";

import { activeTurn, openInteractions } from "eve/events";
import { useEveAgent, type EveMessagePart } from "eve/react";
import Link from "next/link";
import { useState, type SubmitEvent } from "react";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";
import {
  reactionTextFor,
  reactToMessageOutputSchema,
} from "@shared/chat/reaction";
import { MessageResponse } from "@web/components/ai-elements/message";
import { Button, buttonVariants } from "@web/components/ui/button";
import { Textarea } from "@web/components/ui/textarea";

function Delivery({ part }: { readonly part: EveMessagePart }) {
  if (part.type !== "tool" || part.state !== "completed") return null;
  if (part.name === "react_to_message") {
    const reaction = reactToMessageOutputSchema.safeParse(part.output);
    if (!reaction.success) {
      return <p role="alert">Could not display the delivered reaction.</p>;
    }
    return reaction.data.operation === "add" ? (
      <p aria-label={`Reaction: ${reaction.data.type}`}>
        {reactionTextFor(reaction.data.type)}
      </p>
    ) : null;
  }
  if (part.name !== "send_message" && part.name !== "share_contact")
    return null;
  if (part.name === "share_contact" && part.output == null) return null;
  const result = sendMessageOutputSchema.safeParse(part.output);
  if (!result.success) {
    return <p role="alert">Could not display the delivered message.</p>;
  }
  const message = result.data;
  if (message.kind === "link") {
    return (
      <a
        className="break-all underline"
        href={message.url}
        rel="noreferrer"
        target="_blank"
      >
        {message.url}
      </a>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {message.text ? <MessageResponse>{message.text}</MessageResponse> : null}
      {message.attachments?.map((attachment) => (
        <a
          className="break-all underline"
          href={attachment.url}
          key={attachment.url}
          rel="noreferrer"
          target="_blank"
        >
          {attachment.name ?? attachment.url}
        </a>
      ))}
    </div>
  );
}

function safeInteractionUrl(value: string | undefined) {
  if (!value) return undefined;
  const base = "https://blud.invalid";
  if (!URL.canParse(value, base)) return undefined;
  const url = new URL(value, base);
  if (url.origin === base) return `${url.pathname}${url.search}${url.hash}`;
  return url.protocol === "https:" ? url.href : undefined;
}

export function Chat({ sessionId }: { readonly sessionId?: string }) {
  const [draft, setDraft] = useState("");
  const [answer, setAnswer] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const agent = useEveAgent({
    initialSession: sessionId ? { sessionId, streamIndex: 0 } : undefined,
    resume: Boolean(sessionId),
    onSessionChange(session) {
      if (session?.sessionId) {
        const url = `/chat?session=${encodeURIComponent(session.sessionId)}`;
        if (window.location.pathname + window.location.search !== url) {
          window.history.replaceState(window.history.state, "", url);
        }
      }
    },
  });
  const pending = openInteractions(agent.view).filter(
    (interaction) => interaction.answer === undefined
  );
  const isResuming = agent.status === "resuming";

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || isResuming) return;
    setError(undefined);
    setDraft("");
    try {
      await agent.send(text);
    } catch (cause) {
      setDraft(text);
      setError(
        cause instanceof Error ? cause.message : "Could not send message."
      );
    }
  }

  async function respond(
    interactionId: string,
    value: { optionId: string } | { text: string }
  ) {
    setError(undefined);
    try {
      await agent.respond([{ interactionId, ...value }]);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not submit your answer."
      );
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-6 px-4 py-6">
      <header className="flex items-center justify-between gap-4">
        <Link className={buttonVariants({ variant: "ghost" })} href="/">
          Workspace
        </Link>
        <h1 className="type-label">Conversation</h1>
        <Link className={buttonVariants({ variant: "outline" })} href="/chat">
          New
        </Link>
      </header>
      <section
        aria-label="Conversation"
        aria-live="polite"
        className="flex flex-1 flex-col gap-4"
      >
        {agent.messages.length === 0 ? (
          <p className="type-supporting-body text-muted-foreground">
            Send a message to start a conversation.
          </p>
        ) : null}
        {agent.messages.map((message) => (
          <article className="type-supporting-body" key={message.id}>
            {message.role === "user" ? (
              <div className="ml-auto w-fit max-w-[90%] rounded-lg bg-secondary px-4 py-3">
                {message.parts.map((part, index) =>
                  part.type === "text" ? (
                    <p className="whitespace-pre-wrap" key={part.id ?? index}>
                      {part.text}
                    </p>
                  ) : null
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {message.parts.map((part, index) => (
                  <Delivery
                    key={part.type === "tool" ? part.callId : index}
                    part={part}
                  />
                ))}
              </div>
            )}
          </article>
        ))}
        {agent.status === "busy" ? (
          <p className="type-caption text-muted-foreground">Working...</p>
        ) : null}
      </section>
      {pending.map(({ interactionId, request }) => (
        <fieldset
          className="flex flex-col gap-3 rounded-lg border border-border p-4"
          disabled={isResuming}
          key={interactionId}
        >
          <legend className="type-label">
            {request.title ??
              (request.kind === "approval"
                ? "Approval required"
                : request.kind === "sign-in"
                  ? "Sign-in required"
                  : "Response required")}
          </legend>
          <p className="type-supporting-body">
            {request.signIn?.instructions ?? request.prompt}
          </p>
          {request.kind === "sign-in" ? (
            <>
              {request.signIn?.userCode ? (
                <code>{request.signIn.userCode}</code>
              ) : null}
              {safeInteractionUrl(request.signIn?.url) ? (
                <a
                  className="type-label underline"
                  href={safeInteractionUrl(request.signIn?.url)}
                  rel="noreferrer"
                  target="_blank"
                >
                  Continue sign-in
                </a>
              ) : (
                <p role="alert">A secure sign-in link is unavailable.</p>
              )}
            </>
          ) : (
            <>
              {request.options?.map((option) => (
                <Button
                  key={option.id}
                  onClick={() => {
                    void respond(interactionId, { optionId: option.id });
                  }}
                  type="button"
                  variant="outline"
                >
                  {option.label}
                  {option.description ? ` — ${option.description}` : null}
                </Button>
              ))}
              {safeInteractionUrl(request.link?.url) ? (
                <a
                  className="type-label underline"
                  href={safeInteractionUrl(request.link?.url)}
                  rel="noreferrer"
                  target="_blank"
                >
                  {request.link?.label ?? "Open link"}
                </a>
              ) : null}
              {!request.options?.length || request.allowFreeform ? (
                <div className="flex gap-2">
                  <Textarea
                    aria-label="Your answer"
                    onChange={(event) => {
                      setAnswer({
                        ...answer,
                        [interactionId]: event.target.value,
                      });
                    }}
                    value={answer[interactionId] ?? ""}
                  />
                  <Button
                    disabled={!answer[interactionId]?.trim()}
                    onClick={() => {
                      void respond(interactionId, {
                        text: answer[interactionId]?.trim() ?? "",
                      });
                    }}
                    type="button"
                  >
                    Answer
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </fieldset>
      ))}
      {error || agent.error ? (
        <p className="type-supporting-body text-destructive" role="alert">
          {error ?? agent.error?.message}
        </p>
      ) : null}
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <Textarea
          aria-label="Message"
          disabled={isResuming}
          onChange={(event) => {
            setDraft(event.target.value);
          }}
          placeholder="Message BLUD"
          value={draft}
        />
        <div className="flex justify-end gap-2">
          {activeTurn(agent.view) && !isResuming ? (
            <Button
              onClick={() => {
                void agent.cancel().catch((cause: unknown) => {
                  setError(
                    cause instanceof Error ? cause.message : "Could not cancel."
                  );
                });
              }}
              type="button"
              variant="outline"
            >
              Stop
            </Button>
          ) : null}
          <Button disabled={isResuming || !draft.trim()} type="submit">
            Send
          </Button>
        </div>
      </form>
    </main>
  );
}
