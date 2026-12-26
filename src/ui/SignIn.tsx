import { useState } from "react";
import { Loader2, LogIn } from "lucide-react";
import { auth, useSignedIn } from "../lib/auth";
import { Sheet, toast } from "./kit";

function SignInSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await auth.signIn(email, password);
      setPassword("");
      toast("Signed in");
      onClose();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet open={open} onClose={() => !busy && onClose()} title="Sign in to Recapp">
      <p className="sheet-note">Transcription, notes and chat need your account. Your meetings stay on this device.</p>
      <form
        className="sheet-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field">
          <span>Email</span>
          <input type="email" name="email" autoComplete="username" autoCapitalize="none" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" name="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p className="signin-error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-ink btn-block btn-xl" disabled={busy || !email.trim() || !password}>
          {busy ? <Loader2 className="spin" /> : <LogIn />} Sign in
        </button>
      </form>
    </Sheet>
  );
}

export function SignInButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn btn-ink btn-sm" onClick={() => setOpen(true)}>
        Sign in
      </button>
      <SignInSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

/** Shown only while signed out. */
export function SignInBanner({ children }: { children: React.ReactNode }) {
  if (useSignedIn()) return null;
  return (
    <div className="banner banner-warn signin-banner">
      <span>{children}</span>
      <SignInButton />
    </div>
  );
}
