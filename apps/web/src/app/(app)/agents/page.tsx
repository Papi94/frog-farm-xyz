import type { Metadata } from "next";
import { AgentsHubScreen } from "@/screens/AgentsHubScreen";

export const metadata: Metadata = { title: "Agents · Frog Farm" };

export default function Page() {
  return <AgentsHubScreen />;
}
