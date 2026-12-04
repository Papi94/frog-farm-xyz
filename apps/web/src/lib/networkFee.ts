import { formatUnits, type Address, type Hex, type PublicClient } from "viem";

export interface NativeCurrencySpec {
  symbol: string;
  decimals: number;
}

export interface EstimatedNetworkFee {
  gas: bigint;
  gasPrice: bigint;
  feeWei: bigint;
  label: string;
}

type FeeEstimateClient = Pick<PublicClient, "estimateGas" | "getGasPrice">;

/**
 * Formats an estimated native network fee cleanly across both high-precision ETH fees
 * (e.g. 0.000021 ETH on Base Sepolia) and HBAR fees (e.g. 0.466 HBAR on Hedera testnet).
 */
export function formatEstimatedFee(feeWei: bigint, currency: NativeCurrencySpec): string {
  if (feeWei <= 0n) return `0 ${currency.symbol}`;
  const raw = formatUnits(feeWei, currency.decimals);
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return `< 0.000001 ${currency.symbol}`;
  if (num < 0.000001) return `< 0.000001 ${currency.symbol}`;
  if (num < 0.01) {
    // Keep up to 6 decimals so small L2 fees like 0.000021 ETH stay visible.
    const fixed = num.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
    return `${fixed} ${currency.symbol}`;
  }
  const fixed = num.toFixed(num < 1 ? 4 : 3).replace(/0+$/, "").replace(/\.$/, "");
  return `${fixed} ${currency.symbol}`;
}

/**
 * Best-effort network fee estimate via eth_estimateGas + eth_gasPrice.
 * Returns undefined on any RPC error so fee estimation never blocks simulation or signing.
 */
export async function estimateNetworkFee(
  client: FeeEstimateClient,
  request: { account: Address; to: Address; data: Hex; value?: bigint },
  currency: NativeCurrencySpec,
): Promise<EstimatedNetworkFee | undefined> {
  try {
    const [gas, gasPrice] = await Promise.all([
      client.estimateGas({
        account: request.account,
        to: request.to,
        data: request.data,
        value: request.value || undefined,
      }),
      client.getGasPrice(),
    ]);
    const feeWei = gas * gasPrice;
    return {
      gas,
      gasPrice,
      feeWei,
      label: formatEstimatedFee(feeWei, currency),
    };
  } catch {
    return undefined;
  }
}
