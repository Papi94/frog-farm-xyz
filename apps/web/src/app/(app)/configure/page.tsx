import type { Metadata } from "next";
import { ConfigureScreen } from "@/screens/ConfigureScreen";

export const metadata: Metadata = { title: "How Weathervane works · Frog Farm" };

export default function Page() {
  return <ConfigureScreen />;
}
