import type { Metadata } from "next";
import { FarmMapScreen } from "@/screens/FarmMapScreen";

export const metadata: Metadata = { title: "Farm map · Frog Farm" };

export default function Page() {
  return <FarmMapScreen />;
}
