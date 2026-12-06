// Optional in-browser burner wallet for demos/recording: open the app with ?burner=1.
import { Keypair, Transaction, VersionedTransaction } from "@solana/web3.js";
export function getBurner() {
  if (typeof window === "undefined" || !new URLSearchParams(location.search).has("burner")) return null;
  let raw = localStorage.getItem("swing-burner");
  if (!raw) { raw = JSON.stringify(Array.from(Keypair.generate().secretKey)); localStorage.setItem("swing-burner", raw); }
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]); else tx.partialSign(kp);
    return tx;
  };
  return { publicKey: kp.publicKey, signTransaction: async (t: any) => sign(t), signAllTransactions: async (ts: any[]) => ts.map(sign) };
}
