import { useEffect, useMemo, useState } from "react";
import { getAliasesForAccount } from "@/services/db/sendAsAliases";
import { useAccountStore } from "@/stores/accountStore";

/**
 * Every address of the user's: the mail accounts, and the addresses they
 * send as. A message sent from one of them is not a message received.
 * `loaded` is false until the second ones have been read.
 */
export function useOwnAddresses(): { addresses: string[]; loaded: boolean } {
  const accounts = useAccountStore((s) => s.accounts);
  const [aliases, setAliases] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.all(accounts.map((a) => getAliasesForAccount(a.id).catch(() => []))).then((lists) => {
      if (!cancelled) setAliases(lists.flat().map((alias) => alias.email));
    });
    return () => {
      cancelled = true;
    };
  }, [accounts]);
  const addresses = useMemo(() => [...accounts.map((a) => a.email), ...(aliases ?? [])], [accounts, aliases]);
  return { addresses, loaded: aliases !== null };
}
