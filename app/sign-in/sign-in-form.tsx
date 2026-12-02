"use client";

import { useState, type SubmitEvent } from "react";
import { authClient } from "@web/auth/client";
import { Button } from "@web/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@web/components/ui/card";
import { Input } from "@web/components/ui/input";
import { Label } from "@web/components/ui/label";
import { Logo } from "@web/components/ui/logo";

export function SignInForm() {
  const [phoneNumber, setPhoneNumber] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(undefined);
    try {
      if (!sent) {
        const result = await authClient.phoneNumber.sendOtp({
          phoneNumber: phoneNumber.trim(),
        });
        if (result.error) {
          setError(result.error.message ?? "Could not send a sign-in code.");
          return;
        }
        setSent(true);
      } else {
        const result = await authClient.phoneNumber.verify({
          phoneNumber: phoneNumber.trim(),
          code: code.trim(),
        });
        if (result.error) {
          setError(result.error.message ?? "Could not verify the code.");
          return;
        }
        const callback = new URLSearchParams(window.location.search).get(
          "callbackUrl"
        );
        const destination =
          callback && URL.canParse(callback, window.location.origin)
            ? new URL(callback, window.location.origin)
            : new URL("/", window.location.origin);
        window.location.assign(
          destination.origin === window.location.origin
            ? `${destination.pathname}${destination.search}${destination.hash}`
            : "/"
        );
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Sign-in failed. Try again."
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="mb-4 flex items-center gap-2 type-label">
            <Logo />
            BLUD
          </div>
          <CardTitle className="type-heading">Sign in</CardTitle>
          <CardDescription>
            {sent
              ? `Enter the code sent to ${phoneNumber}.`
              : "Enter your phone number to receive a sign-in code."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              void submit(event);
            }}
          >
            {sent ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="code">Verification code</Label>
                <Input
                  autoComplete="one-time-code"
                  id="code"
                  inputMode="numeric"
                  onChange={(event) => {
                    setCode(event.target.value);
                  }}
                  required
                  value={code}
                />
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Label htmlFor="phone">Phone number</Label>
                <Input
                  autoComplete="tel"
                  id="phone"
                  onChange={(event) => {
                    setPhoneNumber(event.target.value);
                  }}
                  placeholder="+15551234567"
                  required
                  type="tel"
                  value={phoneNumber}
                />
                <p className="type-caption text-muted-foreground">
                  Include the country code, beginning with +.
                </p>
              </div>
            )}
            {error ? (
              <p className="type-supporting-body text-destructive" role="alert">
                {error}
              </p>
            ) : null}
            <Button disabled={pending} type="submit">
              {pending ? "Please wait..." : sent ? "Verify code" : "Send code"}
            </Button>
            {sent ? (
              <Button
                disabled={pending}
                onClick={() => {
                  setSent(false);
                  setCode("");
                  setError(undefined);
                }}
                type="button"
                variant="ghost"
              >
                Change phone number
              </Button>
            ) : null}
          </form>
        </CardContent>
      </Card>
    </main>
  );
}
