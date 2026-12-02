"use client";

import { createTRPCClient, httpLink, routerType } from "@trpc/client";
import { useRouter } from "next/navigation";
import { useState, type SubmitEvent } from "react";
import { z } from "zod";
import {
  loginIdentifierTypeSchema,
  serializeAddressVaultPayload,
  serializeContactVaultPayload,
  serializeLoginVaultPayload,
  vaultCreateItemSchema,
  type VaultItem,
  type VaultSetupRequest,
} from "@shared/vault/schema";
import { Button } from "@web/components/ui/button";
import { Input } from "@web/components/ui/input";
import { Label } from "@web/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@web/components/ui/select";
import type { AppRouter } from "@web/trpc/router";

const client = createTRPCClient({
  router: routerType<AppRouter>(),
  links: [httpLink({ url: "/api/trpc" })],
});

export function VaultForm({ setup }: { setup?: VaultSetupRequest }) {
  const router = useRouter();
  const [kind, setKind] = useState<"login" | "address" | "contact">(
    setup?.kind === "address" || setup?.kind === "contact"
      ? setup.kind
      : "login"
  );
  const [authentication, setAuthentication] = useState("password");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const value = (name: string) => z.string().parse(data.get(name) ?? "");
    setError(undefined);
    setMessage(undefined);
    let secret: string;
    try {
      if (kind === "login") {
        const method = z
          .enum(["password", "email_otp", "sms_otp"])
          .parse(authentication);
        secret = serializeLoginVaultPayload({
          kind: "login",
          version: 2,
          origin: value("origin"),
          identifier: {
            type: loginIdentifierTypeSchema.parse(value("identifierType")),
            value: value("identifier"),
          },
          authentication:
            method === "password"
              ? { type: method, password: value("password") }
              : { type: method },
        });
      } else if (kind === "address") {
        secret = serializeAddressVaultPayload({
          kind: "address",
          version: 1,
          recipientName: value("recipientName"),
          line1: value("line1"),
          line2: value("line2"),
          city: value("city"),
          region: value("region"),
          postalCode: value("postalCode"),
          countryCode: value("countryCode"),
        });
      } else {
        secret = serializeContactVaultPayload({
          kind: "contact",
          version: 1,
          fullName: value("fullName"),
          email: value("email"),
          phone: value("phone"),
          dateOfBirth: value("dateOfBirth") || undefined,
        });
      }
      const item = vaultCreateItemSchema.parse({
        kind,
        label: value("label"),
        account: "",
        secret,
      });
      setPending(true);
      await client.vault.create.mutate(item);
      form.reset();
      setMessage("Item saved.");
      router.refresh();
    } catch (cause) {
      setError(
        cause instanceof z.ZodError
          ? (cause.issues[0]?.message ?? "Check the entered details.")
          : "Could not confirm the save. Check saved items before trying again."
      );
      router.refresh();
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      method="post"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor="vault-kind">Item type</Label>
        <Select
          onValueChange={(value) => {
            if (
              value === "login" ||
              value === "address" ||
              value === "contact"
            ) {
              setKind(value);
              setMessage(undefined);
              setError(undefined);
            }
          }}
          value={kind}
        >
          <SelectTrigger id="vault-kind">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="login">Login</SelectItem>
            <SelectItem value="address">Address</SelectItem>
            <SelectItem value="contact">Contact</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <VaultField
        defaultValue={setup?.label}
        label="Label"
        name="label"
        required
      />
      <div className="flex flex-col gap-4" key={kind}>
        {kind === "login" ? (
          <>
            <VaultField
              defaultValue={setup?.kind === "login" ? setup.origin : undefined}
              label="Website origin"
              name="origin"
              placeholder="https://example.com"
              required
              type="url"
            />
            <div className="flex flex-col gap-2">
              <Label htmlFor="identifier-type">Identifier type</Label>
              <Select
                defaultValue={
                  setup?.kind === "login" ? setup.identifierType : "email"
                }
                name="identifierType"
              >
                <SelectTrigger id="identifier-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="email">Email</SelectItem>
                  <SelectItem value="phone">Phone</SelectItem>
                  <SelectItem value="username">Username</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <VaultField
              autoComplete="username"
              label="Identifier"
              name="identifier"
              required
            />
            <div className="flex flex-col gap-2">
              <Label htmlFor="authentication">Sign-in method</Label>
              <Select
                onValueChange={(value) => {
                  if (value) setAuthentication(value);
                }}
                value={authentication}
              >
                <SelectTrigger id="authentication">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="password">Password</SelectItem>
                  <SelectItem value="email_otp">Email code</SelectItem>
                  <SelectItem value="sms_otp">SMS code</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {authentication === "password" ? (
              <VaultField
                autoComplete="new-password"
                label="Password"
                name="password"
                required
                type="password"
              />
            ) : null}
          </>
        ) : kind === "address" ? (
          <>
            <VaultField label="Recipient name" name="recipientName" required />
            <VaultField label="Address line 1" name="line1" required />
            <VaultField label="Address line 2" name="line2" />
            <VaultField label="City" name="city" required />
            <VaultField label="Region" name="region" required />
            <VaultField label="Postal code" name="postalCode" required />
            <VaultField
              label="Country code"
              name="countryCode"
              placeholder="US"
              required
            />
          </>
        ) : (
          <>
            <VaultField label="Full name" name="fullName" />
            <VaultField label="Email" name="email" type="email" />
            <VaultField label="Phone" name="phone" type="tel" />
            <VaultField label="Date of birth" name="dateOfBirth" type="date" />
          </>
        )}
      </div>
      {error ? (
        <p className="type-supporting-body text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <output className="type-supporting-body">{message}</output>
      ) : null}
      <Button disabled={pending} type="submit">
        {pending ? "Saving..." : "Save item"}
      </Button>
    </form>
  );
}

function VaultField({
  label,
  name,
  ...props
}: React.ComponentProps<typeof Input> & { label: string; name: string }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} {...props} />
    </div>
  );
}

export function VaultItems({ items }: { items: VaultItem[] }) {
  const router = useRouter();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState<string>();

  async function remove(item: VaultItem) {
    if (pending || !window.confirm(`Delete "${item.label}" from the vault?`))
      return;
    setPending(item.id);
    setError(undefined);
    try {
      const removed = await client.vault.remove.mutate({ id: item.id });
      if (!removed)
        setError("The item was not found. The list has been refreshed.");
      router.refresh();
    } catch {
      setError(
        "Could not confirm deletion. Check the list before trying again."
      );
      router.refresh();
    } finally {
      setPending(undefined);
    }
  }

  return (
    <>
      {error ? (
        <p className="type-supporting-body text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {items.length === 0 ? (
        <p className="type-supporting-body text-muted-foreground">
          No saved items yet.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((item) => (
            <li
              className="flex items-center justify-between gap-4 py-3"
              key={item.id}
            >
              <div>
                <p className="type-label">{item.label}</p>
                <p className="type-caption text-muted-foreground">
                  {item.kind}
                  {item.account ? ` · ${item.account}` : ""}
                  {item.hasSecret ? "" : " · Secret missing"}
                </p>
              </div>
              <Button
                disabled={Boolean(pending)}
                onClick={() => {
                  void remove(item);
                }}
                type="button"
                variant="outline"
              >
                {pending === item.id ? "Deleting..." : "Delete"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
