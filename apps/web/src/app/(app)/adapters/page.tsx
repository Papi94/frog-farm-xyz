import type { Metadata } from "next";
import { AdaptersScreen } from "@/screens/AdaptersScreen";

export const metadata: Metadata = { title: "Adapters · Frog Farm" };

export default function Page() {
  return <AdaptersScreen />;
}
