import type { Metadata } from "next";
import { AgentTemplatesScreen } from "@/screens/AgentTemplatesScreen";

export const metadata: Metadata = { title: "Agent templates · Frog Farm" };

export default function Page() {
  return <AgentTemplatesScreen />;
}
