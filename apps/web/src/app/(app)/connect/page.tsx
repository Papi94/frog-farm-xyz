import type { Metadata } from "next";
import { ConnectScreen } from "@/screens/ConnectScreen";

export const metadata: Metadata = { title: "Connect · Frog Farm" };

export default function Page() {
  return <ConnectScreen />;
}
