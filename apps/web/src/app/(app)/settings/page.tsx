import type { Metadata } from "next";
import { SettingsScreen } from "@/screens/SettingsScreen";

export const metadata: Metadata = { title: "Settings · Frog Farm" };

export default function Page() {
  return <SettingsScreen />;
}
