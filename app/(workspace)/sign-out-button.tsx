"use client";

import { useState } from "react";
import { authClient } from "@web/auth/client";
import { Button } from "@web/components/ui/button";

export function SignOutButton() {
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);

  async function signOut() {
    setPending(true);
    setError(undefined);
    try {
      const result = await authClient.signOut();
      if (result.error) {
        setError(result.error.message ?? "Could not sign out.");
        return;
      }
      window.location.assign("/sign-in");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sign out.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <Button
        disabled={pending}
        onClick={() => {
          void signOut();
        }}
        type="button"
        variant="outline"
      >
        Sign out
      </Button>
      {error ? (
        <p className="type-caption text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
