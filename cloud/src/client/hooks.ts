import { useState } from "preact/hooks";
import { errorMessage } from "./api";

// A button's async action: busy while it runs, its failure shown beneath.
export function useAction(fn: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async () => {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}
