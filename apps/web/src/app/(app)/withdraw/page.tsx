import type { Metadata } from "next";
import { WithdrawScreen } from "@/screens/WithdrawScreen";

export const metadata: Metadata = { title: "Withdraw · Frog Farm" };

export default function Page() {
  return <WithdrawScreen />;
}
