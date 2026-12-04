import type { Metadata } from "next";
import { FarmMapScreen } from "@/screens/FarmMapScreen";

export const metadata: Metadata = { title: "Your vaults · Frog Farm" };

export default function Page() {
  return <FarmMapScreen />;
}
