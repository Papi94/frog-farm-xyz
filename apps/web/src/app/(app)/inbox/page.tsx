import type { Metadata } from "next";
import { InboxScreen } from "@/screens/InboxScreen";

export const metadata: Metadata = { title: "Agent requests · Frog Farm" };

export default function Page() {
  return <InboxScreen />;
}
