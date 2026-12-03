import type { Metadata } from "next";
import { StatesScreen } from "@/screens/StatesScreen";

export const metadata: Metadata = { title: "Interface states · Frog Farm" };

export default function Page() {
  return <StatesScreen />;
}
