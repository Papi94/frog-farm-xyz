import type { Metadata } from "next";
import { ActivityScreen } from "@/screens/ActivityScreen";

export const metadata: Metadata = { title: "Activity · Frog Farm" };

export default function Page() {
  return <ActivityScreen />;
}
