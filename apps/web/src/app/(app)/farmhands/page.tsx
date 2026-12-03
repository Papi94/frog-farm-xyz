import type { Metadata } from "next";
import { FarmhandsScreen } from "@/screens/FarmhandsScreen";

export const metadata: Metadata = { title: "Farmhands · Frog Farm" };

export default function Page() {
  return <FarmhandsScreen />;
}
