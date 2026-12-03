import type { Metadata } from "next";
import { DeployScreen } from "@/screens/DeployScreen";

export const metadata: Metadata = { title: "Create a vault · Frog Farm" };

export default function Page() {
  return <DeployScreen />;
}
