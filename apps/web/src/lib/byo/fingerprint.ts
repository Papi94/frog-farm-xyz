import { encodePacked, keccak256, hexToBytes, type Address } from "viem";
import wordlist from "../../../../../schemas/byo/wordlist.json";

export function fingerprintOf(chainId: number, vault: Address, operator: Address, reporter: Address) {
  const packed = encodePacked(["uint256", "address", "address", "address"], [BigInt(chainId), vault, operator, reporter]);
  const hash = keccak256(packed);
  const indexes = Array.from(hexToBytes(hash).subarray(0, 4));
  const words = indexes.map((index) => wordlist.words[index]);
  const operatorSuffix = operator.slice(-6).toLowerCase();
  return { packed, hash, indexes, words, operatorSuffix, display: words.join(" ") + " · " + operatorSuffix };
}
