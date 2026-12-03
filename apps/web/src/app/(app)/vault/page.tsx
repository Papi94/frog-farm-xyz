import type { Metadata } from "next";
import { VaultScreen } from "@/screens/VaultScreen";

export const metadata: Metadata = { title: "Vault detail · Frog Farm" };

export default function Page() {
  return <VaultScreen />;
}
