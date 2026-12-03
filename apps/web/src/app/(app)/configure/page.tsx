import type { Metadata } from "next";
import { ConfigureScreen } from "@/screens/ConfigureScreen";

export const metadata: Metadata = { title: "Working instructions · Frog Farm" };

export default function Page() {
  return <ConfigureScreen />;
}
