import type { Metadata } from "next";
import { PairAgentScreen } from "@/screens/PairAgentScreen";

export const metadata: Metadata = { title: "Pair your agent · Frog Farm" };

export default function Page() {
  return <PairAgentScreen />;
}
