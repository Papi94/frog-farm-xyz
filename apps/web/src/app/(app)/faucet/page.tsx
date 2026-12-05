import type { Metadata } from "next";
import { FaucetScreen } from "@/screens/FaucetScreen";

export const metadata: Metadata = { title: "Test funds · Frog Farm" };

export default function Page() {
  return <FaucetScreen />;
}
